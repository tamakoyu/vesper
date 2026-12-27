import { isDeepStrictEqual } from "node:util";
import type { ToolCall } from "@earendil-works/pi-ai";
import type { StudyMode } from "@vesper/core";
import type { MessagePart } from "@vesper/db";
import { repeatStepNotice } from "./step-repeat.ts";
import { questionCalls } from "./teaching.ts";
import type { ExerciseOffer, ToolResult } from "./types.ts";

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
type Failure = Entry & { count: number; stale?: boolean };
const duplicate = "【参数错误】相同参数已被拒绝";
const same = (e: Entry, c: ToolCall) =>
  e.name === c.name && isDeepStrictEqual(e.input, c.arguments);

const selectable = new Set(["bank_search", "bank_get", "next_question", "next_probe"]);
const reusable = new Set(["notes_read", "notes_search", "bank_search", "exam_focus"]);
const reservedReply = "【不允许】本题已选过一次或正在并行选题。若未拿到题面，下一批可重试。";
const maxCompared = 4;
const repeatedRead = "已读过，沿用上面的结果";
const repeatedSearch = "本回合已查过相同参数，沿用上面的结果";
export const proceed = "直接按现有材料讲解，不再查询。没有笔记依据就不要说笔记有记载。";

/** 工具展示、执行和断线恢复都要区分核对原题和选练习题。 */
export function choosingQuestion(name: string, phase: string | null, mode?: StudyMode) {
  return (
    selectable.has(name) &&
    (name.startsWith("next_") ||
      phase === "practice" ||
      phase === "diagnose" ||
      (phase === "teach" && mode !== "explain") ||
      mode === "challenge" ||
      mode === "practice")
  );
}

function hasQuestion(name: string, output: string) {
  if (!selectable.has(name) || name === "bank_search") return false;
  try {
    const data = JSON.parse(output);
    return !!(
      data?.stem?.trim() ||
      data?.改编素材?.length ||
      data?.候选题?.some((q: { 题干?: string }) => q.题干?.trim()) ||
      data?.单步诊断?.some((d: { 题面?: unknown }) => d.题面)
    );
  } catch {
    return false;
  }
}

/** 同一个学生回合内，换请求 id、重排参数、断线恢复都不再写一遍。 */
export class ToolTurn {
  private writes: (Entry & { terminal: boolean })[] = [];
  private previous: Failure[] = [];
  private failures: Failure[] = [];
  private explained = false;

  private seen: Entry[] = [];
  private pending: (Entry & { result: Promise<ToolResult> })[] = [];
  private reserved = false;
  private candidates = new Set<string>();
  /** 这条回复里一起核对的候选题，合起来算一次选题。 */
  private compared = new Set<string>();
  /** 这条回复在并排核对，其余选题调用一律不放行。 */
  private comparing = false;
  private idleReads = 0;
  selected = false;
  exercise?: ExerciseOffer;
  readonly stepGuard = { warned: false };

  get hasCandidates() {
    return this.candidates.size > 0;
  }

  get continueLesson() {
    return this.idleReads >= 3;
  }
  get remindLesson() {
    return this.idleReads >= 2;
  }
  skipRead(name: string, choosing: boolean) {
    if (this.continueLesson && reusable.has(name)) return true;
    return choosing && (this.selected || (this.hasCandidates && name !== "bank_get"));
  }

  // 同批先预留。只有返回可用题面才真正占用，恢复时也由 record 根据同一返回值判断。
  async query(c: ToolCall, choosing: boolean, run: () => Promise<ToolResult>): Promise<ToolResult> {
    if (reusable.has(c.name)) {
      const earlier = this.pending.find((e) => same(e, c));
      if (earlier) {
        const result = await earlier.result;
        return result.isError ? result : this.repeat(c.name);
      }
      if (this.seen.some((e) => same(e, c))) return this.repeat(c.name);
    }
    // 搜到候选后并排看几道再挑，和 next_question 一次给几道候选是一回事，不能只放行第一道。
    const comparing =
      choosing && c.name === "bank_get" && this.compared.delete(String(c.arguments.id));
    const reserve = choosing && !comparing && selectable.has(c.name);
    if (reserve) {
      if (this.reserved || this.comparing) return { isError: true, output: reservedReply };
      if (this.selected)
        return {
          isError: true,
          output:
            "【不允许】本题已选过一次。核对现有题面后直接 open_question，不适合直接发时优先改编。测底收到收尾时停止。",
        };
      if (
        this.candidates.size &&
        !(c.name === "bank_get" && this.candidates.has(String(c.arguments.id)))
      )
        return {
          isError: true,
          output:
            "【不允许】刚才 bank_search 已给出候选。用 bank_get 取其中一道，不合适时先考虑改编。",
        };
      this.reserved = true;
    }
    try {
      const result = run();
      if (reusable.has(c.name))
        this.pending.push({ name: c.name, input: c.arguments, output: "", result });
      const done = await result;
      if ((reserve || comparing) && !done.isError)
        this.choose(
          c.name,
          typeof done.output === "string" ? done.output : JSON.stringify(done.output),
        );
      return done;
    } finally {
      if (reserve) this.reserved = false;
      this.pending = this.pending.filter((e) => !same(e, c));
    }
  }

  /** 选题阶段拿到候选或题面才占用机会，讲原题时的核对不算。 */
  private choose(name: string, output: string) {
    if (hasQuestion(name, output)) this.selected = true;
    if (name === "bank_search" && !output.startsWith("【没有结果】"))
      this.candidates = new Set(
        output
          .split("\n")
          .flatMap((line) => (line.includes(" · ") ? [line.split(" · ")[0] ?? ""] : [])),
      );
  }

  private repeat(name: string) {
    return { output: name === "bank_search" ? repeatedSearch : repeatedRead };
  }

  constructor(
    history: { id: string; role: string; parts: MessagePart[]; phase?: string | null }[],
    openMessages: Set<string>,
    mode?: StudyMode,
  ) {
    const calls = new Map<string, Extract<MessagePart, { type: "tool_call" }>>();
    let waiting = false;
    let phase: string | null = null;
    for (const row of history) {
      if (row.role === "assistant") {
        phase = row.phase ?? null;
        this.beginReply(row.parts);
        calls.clear();
        waiting = openMessages.has(row.id);
        for (const p of row.parts) if (p.type === "tool_call") calls.set(p.id, p);
      }
      for (const p of row.parts) {
        if (p.type !== "tool_result") continue;
        const c = calls.get(p.id);
        if (c && !p.isError) {
          if (c.name === "set_phase")
            phase = String((c.input as { phase?: string })?.phase ?? row.phase ?? "");
          if (choosingQuestion(c.name, phase, mode)) this.choose(c.name, String(p.output));
        }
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
    const ids = this.selected
      ? []
      : parts.flatMap((p) =>
          p.type === "tool_call" && p.name === "bank_get"
            ? [String((p.input as { id?: unknown } | null)?.id)]
            : [],
        );
    this.compared = new Set(
      [...new Set(ids)].filter((id) => this.candidates.has(id)).slice(0, maxCompared),
    );
    this.comparing = this.compared.size > 0;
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
    if (this.previous.some((e) => !e.stale && same(e, c))) {
      return {
        isError: true,
        output: `${duplicate}。请按上次反馈修正，或改用当前允许的其他操作。`,
      };
    }
  }

  record(name: string, input: unknown, output: string, failed: boolean, terminal = false) {
    if (!failed) {
      // 判分、推进单元或切阶段后条件变了，之前被拒的调用可以原样重试，连续失败次数照算。
      if (["grade_answer", "plan_update", "set_phase"].includes(name))
        for (const e of [...this.previous, ...this.failures]) e.stale = true;
      if (
        name === "next_question" ||
        (name === "ask_question" && !terminal && output.startsWith("{"))
      ) {
        try {
          const offer = JSON.parse(output);
          if (offer?.选题单元 && Array.isArray(offer.候选题)) {
            this.exercise = offer;
          }
          if (offer?.未发题) {
            this.selected = true;
            return;
          }
        } catch {
          // 旧回执可以是纯文字。
        }
      }
      if (reusable.has(name)) {
        const repeat = output === repeatedRead || output === repeatedSearch || output === proceed;
        const miss = output.startsWith("【没有结果】");
        this.idleReads = miss || repeat ? this.idleReads + 1 : 0;
        if (!repeat) this.seen.push({ name, input, output });
      } else this.idleReads = 0;
      if (
        !reads.has(name) &&
        !["scope_report", "next_probe", "draw_figure", "log_paper"].includes(name)
      )
        this.writes.push({ name, input, output, terminal });
      return;
    }
    this.idleReads = 0;
    // 换题建议只给一次，原样再发也不进入重复参数拦截。断线后由历史工具结果恢复。
    if (name === "ask_question" && output === repeatStepNotice) {
      this.stepGuard.warned = true;
      return;
    }
    if (output === reservedReply || output.startsWith("【先讲解】")) return;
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

  /** 这条回复里该工具连续失败到第几次，主动退回的不算。 */
  failureCount(name: string) {
    return Math.max(0, ...this.failures.filter((e) => e.name === name).map((e) => e.count));
  }

  get stalled() {
    return this.failures.some((e) => e.count >= 3);
  }
}
