import { isDeepStrictEqual } from "node:util";
import type { ToolCall } from "@earendil-works/pi-ai";
import type { MessagePart } from "@vesper/db";
import { questionCalls } from "./teaching.ts";
import type { ToolResult } from "./types.ts";

// 只把确定没有写入的查询放入并行组。scope_report / next_probe 可能刷新路线。
const reads = new Set([
  "bank_search",
  "bank_get",
  "find_points",
  "exam_focus",
  "coverage",
  "notes_search",
  "notes_read",
  "next_question",
]);

// 等待控件出现后，不再开第二张卡，也不能切阶段或替换当前计划。
// plan_update 仍走原来的单元校验，不能借此跳过未答的题。
const waitingTools = new Set([
  ...questionCalls,
  "ask_confirm",
  "propose_study",
  "show_scope",
  "log_paper",
  "settle",
]);
const invalidating = new Set(["set_phase", "plan_init"]);
const afterWait = new Set([
  ...reads,
  "scope_report",
  "next_probe",
  "draw_figure",
  "scope_mark",
  "grade_answer",
  "log_mistake",
  "record_question",
  "map_routes",
  "plan_update",
  "mark_taught",
]);

export async function runBatch(
  calls: ToolCall[],
  run: (call: ToolCall) => Promise<ToolResult>,
  record: (call: ToolCall, result: ToolResult) => void,
) {
  const results: ToolResult[] = [];
  let waiting = false;
  for (let i = 0; i < calls.length; ) {
    const call = calls[i++];
    if (!call) continue;
    if (waiting && !afterWait.has(call.name)) {
      const reason = waitingTools.has(call.name)
        ? "不能再出控件"
        : invalidating.has(call.name)
          ? "不能切阶段或重建计划"
          : "暂不能执行这项操作";
      const result = {
        isError: true,
        output: `【不允许】本回合已有等待操作的控件，${reason}。先等学生回应，再继续。`,
      };
      record(call, result);
      results.push(result);
    } else if (reads.has(call.name)) {
      const start = i - 1;
      while (reads.has(calls[i]?.name ?? "")) i++;
      const group = calls.slice(start, i);
      const batch = await Promise.all(group.map(run));
      for (const [index, item] of group.entries()) {
        const result = batch[index];
        if (result) record(item, result);
      }
      results.push(...batch);
    } else {
      const result = await run(call);
      record(call, result);
      results.push(result);
      waiting ||= !!result.terminal;
    }
  }
  return results;
}

type Entry = { name: string; input: unknown; output: string };
type Failure = Entry & { count: number };
const duplicate = "【参数错误】相同参数已被拒绝";
const same = (e: Entry, c: ToolCall) =>
  e.name === c.name && isDeepStrictEqual(e.input, c.arguments);

/** 同一个学生回合内，换请求 id、重排参数、断线恢复都不再写一遍。 */
export class ToolTurn {
  private writes: (Entry & { terminal: boolean })[] = [];
  private previous: Failure[] = [];
  private failures: Failure[] = [];
  private explained = false;

  constructor(
    history: { id: string; role: string; parts: MessagePart[] }[],
    openMessages: Set<string>,
  ) {
    const calls = new Map<string, Extract<MessagePart, { type: "tool_call" }>>();
    let waiting = false;
    for (const row of history) {
      if (row.role === "assistant") {
        this.beginReply(row.parts);
        calls.clear();
        waiting = openMessages.has(row.id);
        for (const p of row.parts) if (p.type === "tool_call") calls.set(p.id, p);
      }
      for (const p of row.parts) {
        if (p.type !== "tool_result") continue;
        const c = calls.get(p.id);
        if (c)
          this.record(
            c.name,
            c.input,
            String(p.output),
            !!p.isError,
            waiting && waitingTools.has(c.name),
          );
      }
    }
  }

  // 同一条回复内的所有失败只对照上一条回复。其他工具成功不抹去这条回复的失败。
  beginReply(parts: MessagePart[]) {
    this.previous = this.failures;
    this.failures = [];
    this.explained = parts.some((p) => p.type === "text" && p.text.trim());
  }

  before(c: ToolCall, phase?: string | null): ToolResult | undefined {
    const saved = this.writes.find((e) => same(e, c));
    if (saved && (c.name !== "set_phase" || c.arguments.phase === phase))
      return { output: saved.output, terminal: saved.terminal };
    // 教学证据有变化时允许原样重发出题或推进单元的调用。
    if (
      this.explained &&
      (questionCalls.has(c.name) ||
        ["next_question", "plan_update", "mark_taught"].includes(c.name))
    )
      return;
    if (this.previous.some((e) => same(e, c))) {
      return {
        isError: true,
        output: `${duplicate}。请按上次反馈修正，或改用当前允许的其他操作。`,
      };
    }
  }

  record(name: string, input: unknown, output: string, failed: boolean, terminal = false) {
    if (!failed) {
      if (
        !reads.has(name) &&
        !["scope_report", "next_probe", "draw_figure", "log_paper"].includes(name)
      )
        this.writes.push({ name, input, output, terminal });
      return;
    }
    if (output.startsWith("【先讲解】")) return;
    const last = this.previous.find(
      (e) =>
        e.name === name &&
        (output.startsWith(duplicate) ? isDeepStrictEqual(e.input, input) : e.output === output),
    );
    // 拦下重复参数时沿用最初的错误，恢复时也能关联到同一原因。
    this.failures.push({
      name,
      input,
      output: last?.output ?? output,
      count: (last?.count ?? 0) + 1,
    });
  }

  get stalled() {
    return this.failures.some((e) => e.count >= 3);
  }
}
