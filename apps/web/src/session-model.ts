/**
 * 会话页的数据整理（纯函数，方便测试）：
 * - 读出来的会话（GET /api/sessions/:id）→ 按顺序排好的时间线：用户气泡、AI 回复、工具调用、阶段切换、控件
 * - 流式推来的事件（session.event / chat.event）→ 同样的时间线，接在后面
 *
 * 只从 @vesper/agent 引类型：它的运行时代码要连数据库，不能打进前端。
 */
import type {
  Arrangement,
  ArrangementProgress,
  BranchSummary,
  NoteProgress,
  Phase,
  PlanView,
  SessionEvent,
  SessionMark,
  SessionMessageView,
  SessionView,
  SettleLevel,
  SettlePreview,
  WidgetView,
} from "@vesper/agent";
import {
  type AnswerResult,
  DRAW_FIGURE,
  type FigureBlock,
  type NoteTrace,
  noteTrace,
  type StudySetup,
} from "@vesper/core";

export type {
  Arrangement,
  BranchSummary,
  Phase,
  PlanView,
  SessionEvent,
  SessionMark,
  SessionView,
  SettleLevel,
  SettlePreview,
  WidgetView,
};

/** 等学生作答的控件 */
const ASK_KINDS = new Set(["choice", "multi", "blank", "essay", "confirm", "scope"]);

export function waitingForAnswer(widgets: Iterable<WidgetView>, arrangement?: Arrangement) {
  return (
    !!(arrangement && !arrangement.confirmed) ||
    [...widgets].some(
      (w) =>
        w.status === "open" &&
        !w.payload.continueStudy &&
        ASK_KINDS.has(w.kind) &&
        (!arrangement ||
          !w.payload.arrangementId ||
          (!arrangement.paused && w.payload.arrangementId === arrangement.id)),
    )
  );
}

export const PHASE_NAMES: Record<Phase, string> = {
  diagnose: "测底",
  plan: "计划",
  teach: "讲解",
  practice: "练习",
  review: "批改",
  settle: "结算",
};
export interface ImageRef {
  path: string;
  mime: string;
}

export interface FileRef {
  path: string;
  mime: string;
  name: string;
}

/** 这些工具的效果界面上直接看得到（阶段分隔线、控件本身、控件里的判分），不再单独列一行 */
const QUIET_TOOLS = new Set([
  "propose_study",
  "set_phase",
  "ask_question",
  "ask_confirm",
  DRAW_FIGURE,
  "grade_answer",
  "next_probe",
  // LearnHarness 导入的旧会话：这几类已经转成控件显示
  "quiz",
  "probe",
  "ask_user_question",
  "plan_init",
]);

/** LearnHarness 导入的旧工具行没有摘要，按工具名给一句说明（kaoyan_ 前缀的和现在的工具同名）。 */
const LEGACY_SUMMARY: Record<string, string> = {
  probe_done: "摸底小结",
  demo: "做了一个演示页",
  list_sessions: "查了以前的会话",
  list_propositions: "查了命题记录",
  read: "读了文件",
  bank_get: "看了题目详情",
  bank_search: "在题库里找题",
  bank_record: "记了一道题",
  record_question: "记了一道口头题",
  log_mistake: "补了错因",
  vault_search: "搜了笔记",
  vault_read: "读了笔记",
  exam_focus: "查了考点",
  coverage: "查了掌握情况",
  settle_study: "结算",
};
const legacySummary = (name: string) => LEGACY_SUMMARY[name.replace(/^kaoyan_/, "")];

type AssistantPart = {
  key: string;
  mid: string;
  phase: Phase | null;
  turn: string;
} & ({ k: "ai"; text: string } | ({ k: "figure" } & Pick<FigureBlock, "figure" | "caption">));

export type Item =
  | {
      k: "user";
      key: string;
      mid: string;
      text: string;
      images: ImageRef[];
      /** 文本附件（txt / md / csv） */
      files: FileRef[];
    }
  | AssistantPart
  | {
      k: "tool";
      key: string;
      mid: string;
      id: string;
      turn: string;
      name: string;
      summary: string;
      status: "running" | "done" | "error";
      input?: unknown;
      output?: string;
      note?: NoteTrace;
      breakAfter?: boolean;
    }
  | { k: "phase"; key: string; mid: string; phase: Phase; reason: string }
  /** 并入主线的支线结论 */
  | { k: "quote"; key: string; mid: string; branchId: string; quote: string; text: string }
  | { k: "widget"; key: string; mid: string; widgetId: string };

type Tool = Extract<Item, { k: "tool" }>;
type Source = NoteTrace["sources"][number];
type Sources = { id: string; query: string; sources: Source[] };
export type NoteRow = {
  k: "notes";
  key: string;
  turn: string;
  mids: string[];
  summary: string;
  running: boolean;
  groups: Sources[];
};

const withoutNumber = (s: string) =>
  s
    .trim()
    .replace(
      /^(?:第[一二三四五六七八九十百\d]+[章节]|[（(][一二三四五六七八九十\d]+[）)]|(?:\d+(?:\.\d+)*|[一二三四五六七八九十]+)[.、．)）\s_-]+)[\s:：]*/,
      "",
    );

function noteTitle(path: string) {
  const name = withoutNumber(path.split("/").at(-1)?.replace(/\.md$/i, "") ?? "");
  return /(?:^|\/)公式速查\//.test(path) && !name.endsWith("速查") ? `${name}速查` : name;
}

function noteSection(path: string, section: string) {
  const parts = section.split(" / ").map(withoutNumber);
  const last = parts.pop() ?? "";
  const label = /^(知识点|做题方法|易错点|例题|解题步骤|注意事项)$/.test(last)
    ? (parts.pop() ?? last)
    : last;
  const title = noteTitle(path);
  return label === title || label === title.replace(/速查$/, "") || label === "篇首" ? "" : label;
}

// 运行中和读取失败时没有命中来源。引擎在摘要中带着请求的路径。
function requestedPath(tool: Tool) {
  const path = (tool.input as { path?: unknown } | undefined)?.path;
  return typeof path === "string" && path
    ? path
    : (tool.summary.match(/^读了笔记 · (.+)$/)?.[1] ?? "");
}

function noteRow(first: Tool, tools: Tool[]): NoteRow {
  const groups: Sources[] = [];
  const paths = new Map<string, string>();
  const seen = new Set<string>();
  const running = tools.findLast((t) => t.status === "running");
  const failed = tools.find((t) => t.note?.status === "error");
  let section = "";
  for (const { id, note } of tools) {
    if (!note || note.status === "repeat") continue;
    const query = note.query?.trim() ?? "";
    const sources: Source[] = [];
    const hits = note.status === "hit" || note.status === "partial" ? note.sources : [];
    for (const src of hits) {
      const path = src.path.replace(/\.md$/i, "");
      const label = noteSection(path, src.section);
      const key = JSON.stringify([path, label]);
      if (seen.has(key)) continue;
      seen.add(key);
      paths.set(path, noteTitle(path));
      section ||= label;
      sources.push({ path: src.path, section: label });
    }
    if (sources.length || (query && !groups.some((g) => g.query === query)))
      groups.push({ id, query, sources });
  }
  const names = [...paths.values()];
  let summary = "";
  if (running) {
    const title = noteTitle(requestedPath(running) || running.note?.sources[0]?.path || "");
    summary = title ? `正在查笔记 · ${title} …` : "正在查笔记 …";
  } else if (names.length > 1) {
    const list = names.length > 3 ? `${names.slice(0, 2).join("、")}等` : names.join("、");
    summary = `读了 ${names.length} 篇笔记 · ${list}`;
  } else if (names.length) {
    summary = `读了笔记 · ${names[0]}${section ? ` › ${section}` : ""}`;
  } else if (failed) {
    const path = requestedPath(failed) || failed.note?.sources[0]?.path;
    summary = path ? `没能读取笔记 · ${noteTitle(path)}` : "没能读取笔记";
    if (path) {
      const source = { path, section: "" };
      const group = groups.find((g) => g.id === failed.id);
      if (group) group.sources.push(source);
      else groups.push({ id: failed.id, query: "", sources: [source] });
    }
  } else if (tools.some((t) => t.note?.status === "miss")) {
    const query = groups[0]?.query;
    summary = query ? `笔记里没找到「${query}」` : "笔记里没找到相关内容";
  }
  return {
    k: "notes",
    key: `notes:${first.id}`,
    turn: first.turn,
    mids: [...new Set(tools.map((t) => t.mid).filter(Boolean))],
    summary,
    running: !!running,
    groups,
  };
}

function isNoteRead(item: Item | undefined): item is Tool {
  return (
    item?.k === "tool" &&
    (!!item.note ||
      (item.status === "running" && /^(?:kaoyan_)?notes_(?:read|search)$/.test(item.name)))
  );
}

// 保留原始工具事件供后续更新。只在生成显示行时收拢同一回合连续的查询。
function mergeNoteReads(items: Item[]) {
  const rows: (Item | NoteRow)[] = [];
  const pending: Tool[] = [];
  function flush() {
    if (!pending[0]) return;
    const row = noteRow(pending[0], pending);
    if (row.summary || row.mids.length) rows.push(row);
    pending.length = 0;
  }
  for (const item of items) {
    if (isNoteRead(item)) {
      if (pending[0] && pending[0].turn !== item.turn) flush();
      pending.push(item);
      if (item.breakAfter) flush();
    } else {
      flush();
      rows.push(item);
    }
  }
  flush();
  return rows;
}

type ReplyPart = AssistantPart | Tool | NoteRow;
export type Reply = { k: "reply"; key: string; phase: Phase | null; parts: ReplyPart[] };
export type ThreadItem = Exclude<Item, AssistantPart> | NoteRow | Reply;

function isAssistantPart(item: Item | NoteRow): item is AssistantPart {
  return item.k === "ai" || item.k === "figure";
}

/** 有图的正文在同一回合内合为一块，保持各部分的消息 ID，供支线和跳转使用。 */
export function threadItems(items: Item[]): ThreadItem[] {
  const out: ThreadItem[] = [];
  let parts: ReplyPart[] = [];
  function push(part: ReplyPart) {
    out.push(
      part.k === "tool" || part.k === "notes"
        ? part
        : { k: "reply", key: part.key, phase: part.phase, parts: [part] },
    );
  }
  function flush() {
    const first = parts.find(isAssistantPart);
    if (first && parts.some((part) => part.k === "figure")) {
      const start = parts.indexOf(first);
      const end = parts.findLastIndex(isAssistantPart) + 1;
      parts.slice(0, start).forEach(push);
      const body = parts.slice(start, end);
      // 图文回复的外层也须有跨流式、历史一致的 key，才能保留里面展开的出处。
      const key = body.find((p) => p.k === "notes")?.key ?? first.key;
      out.push({ k: "reply", key, phase: first.phase, parts: body });
      parts.slice(end).forEach(push);
    } else parts.forEach(push);
    parts = [];
  }
  for (const item of mergeNoteReads(items)) {
    if (isAssistantPart(item) || item.k === "tool" || item.k === "notes") {
      if (parts[0] && parts[0].turn !== item.turn) flush();
      parts.push(item);
    } else {
      flush();
      out.push(item);
    }
  }
  flush();
  return out;
}

const str = (v: unknown) => (typeof v === "string" ? v : v == null ? "" : JSON.stringify(v));

/**
 * 会话最后一次有实际内容的时间（工具结果、「确认了结算」这类按钮记录、整理笔记的草稿消息都不算）：
 * 比结算覆盖到的时间晚，就提示再结算。
 */
export const lastContentAt = (view: SessionView | undefined) => {
  if (!view) return 0;
  const drafts = new Set(view.widgets.filter((w) => w.kind === "note").map((w) => w.messageId));
  return view.messages
    .filter(
      (m) =>
        (m.role === "user" || m.role === "assistant") &&
        !drafts.has(m.id) &&
        !m.parts.every((p) => p.type === "command"),
    )
    .reduce((a, m) => Math.max(a, m.createdAt), 0);
};

/** 会话里最后一条消息的序号；没有消息是 -1 */
export const lastSeq = (view: SessionView | undefined) =>
  view?.messages.reduce((a, m) => Math.max(a, m.seq), -1) ?? -1;

// 流式与归档必须用同一个身份，控件中的草稿和焦点才能随节点一起保留。
function widgetItem(w: WidgetView): Item {
  return { k: "widget", key: `w:${w.id}`, mid: w.messageId, widgetId: w.id };
}

/**
 * 读出来的会话 → 时间线。`maxSeq` 以后的消息不要（这一回合还在流式输出时，那部分用流式事件显示，避免重复）。
 * 控件挂在出它的那条助手消息后面。作答（answer）不显示成气泡，结果在控件里看。
 */
export function buildTimeline(view: SessionView, maxSeq = Number.POSITIVE_INFINITY): Item[] {
  const results = new Map<string, { output: string; isError: boolean }>();
  for (const m of view.messages)
    if (m.role === "tool")
      for (const p of m.parts)
        if (p.type === "tool_result")
          results.set(p.id, { output: str(p.output), isError: !!p.isError });
  const byMsg = new Map<string, WidgetView[]>();
  // 批改表和讲评安排可能在同一毫秒生成，UUID 的随机部分不能决定它们的先后。
  const ordered = [...view.widgets].sort(
    (a, b) =>
      Number(a.kind === "arrangement") - Number(b.kind === "arrangement") || (a.id < b.id ? -1 : 1),
  );
  for (const w of ordered) byMsg.set(w.messageId, [...(byMsg.get(w.messageId) ?? []), w]);

  const out: Item[] = [];
  let turn = "";
  for (const m of view.messages) {
    if (m.seq > maxSeq) continue;
    if (m.role === "user") {
      turn = m.id;
      const text = m.parts
        .flatMap((p) => (p.type === "text" ? [p.text] : []))
        .join("\n\n")
        .trim();
      const images = m.parts.flatMap((p) =>
        p.type === "image" ? [{ path: p.path, mime: p.mime }] : [],
      );
      const files = m.parts.flatMap((p) =>
        p.type === "file" ? [{ path: p.path, mime: p.mime, name: p.name }] : [],
      );
      if (text || images.length || files.length)
        out.push({ k: "user", key: m.id, mid: m.id, text, images, files });
      for (const p of m.parts)
        if (p.type === "command" && p.name === "settle")
          out.push({
            k: "phase",
            key: `${m.id}:c`,
            mid: m.id,
            phase: "settle",
            reason: "你点了「结算」",
          });
        else if (p.type === "quote")
          out.push({
            k: "quote",
            key: `${m.id}:q`,
            mid: m.id,
            branchId: p.branchId,
            quote: p.quote,
            text: p.text,
          });
    } else if (m.role === "assistant") assistantItems(m, results, turn, out);
    for (const w of byMsg.get(m.id) ?? []) out.push(widgetItem(w));
  }
  return out;
}

function assistantItems(
  m: SessionMessageView,
  results: Map<string, { output: string; isError: boolean }>,
  turn: string,
  out: Item[],
) {
  m.parts.forEach((p, i) => {
    const source = { key: `${m.id}:${i}`, mid: m.id, phase: m.phase, turn };
    if (p.type === "text" && p.text.trim()) out.push({ ...source, k: "ai", text: p.text });
    else if (p.type === "figure")
      out.push({ ...source, k: "figure", figure: p.figure, caption: p.caption });
    else if (p.type === "tool_call") {
      const input = (p.input ?? {}) as Record<string, unknown>;
      if (p.name === "set_phase") {
        const r = results.get(p.id);
        if (r?.isError) return;
        out.push({
          k: "phase",
          key: `${m.id}:${i}`,
          mid: m.id,
          phase: input.phase as Phase,
          reason: str(input.reason),
        });
        return;
      }
      if (QUIET_TOOLS.has(p.name)) {
        // 隐去的判分、写入等仍隔开前后的笔记查询。
        const last = out.at(-1);
        if (isNoteRead(last)) last.breakAfter = true;
        return;
      }
      const r = results.get(p.id);
      // 没写讲解就出的控件被引擎退回了（engine.ts HOLD_MARK），没到学生面前，不显示
      if (r?.isError && r.output.startsWith("【先讲解】")) return;
      const note = noteTrace(p.name, p.input, r);
      out.push({
        k: "tool",
        key: `${m.id}:${i}`,
        mid: m.id,
        id: p.id,
        turn,
        name: p.name,
        summary: p.summary || legacySummary(p.name) || p.name,
        status: r ? (r.isError ? "error" : "done") : "done",
        input: p.input,
        ...(note && { note }),
        ...(r ? { output: r.output } : {}),
      });
    }
  });
}

/* ───────── 流式的这一回合 ───────── */

export interface Live {
  requestId: string;
  /** 新会话在服务端建好之前是 undefined */
  sessionId: string | undefined;
  /** 这一回合开始时已有的最后一条消息：读出来的会话只显示到这里，后面的用流式事件显示 */
  baseSeq: number;
  opening?: { mode?: import("@vesper/core").StudyMode };
  /** 学生这次发的话（控件作答时没有，作答显示在控件里） */
  user?: string;
  /** 这次一起发的图片、文本附件 */
  images?: ImageRef[];
  files?: FileRef[];
  items: Item[];
  /** 这一回合里推来的控件（新出的，或者刚作答 / 判过分的），比读出来的新 */
  widgets: Record<string, WidgetView>;
  phase?: Phase;
  plan?: PlanView;
  /** 模型在想（还没开始出字） */
  thinking: boolean;
  /** 在等模型：正在写哪个工具的参数、从什么时候等起。出字时没有 */
  working?: { tool?: string; since: number } | undefined;
  /** 整理笔记的进度。stage 是读取、规划、起草、保存中已经完成的步数，value 只增不减。 */
  noteProgress?: NoteProgress & { stage: number; value: number; startedAt: number };
  arrangementProgress?: ArrangementProgress | undefined;
  noteSettleId?: string;
  error?: string;
  done: boolean;
}

export function startLive(
  requestId: string,
  sessionId: string | undefined,
  baseSeq: number,
  user?: string,
  images?: ImageRef[],
  files?: FileRef[],
): Live {
  return {
    requestId,
    sessionId,
    baseSeq,
    ...(user ? { user } : {}),
    ...(images?.length ? { images } : {}),
    ...(files?.length ? { files } : {}),
    items: [],
    widgets: {},
    thinking: false,
    working: { since: Date.now() },
    done: false,
  };
}

export function startNote(
  requestId: string,
  sessionId: string,
  baseSeq: number,
  settleWidgetId?: string,
): Live {
  return {
    ...startLive(requestId, sessionId, baseSeq),
    noteProgress: { stage: 0, value: 0.02, startedAt: Date.now(), files: [], line: "" },
    ...(settleWidgetId ? { noteSettleId: settleWidgetId } : {}),
  };
}

let seq = 0;
const key = (p: string) => `live:${p}:${++seq}`;

/** 一个流式事件 → 新的 live。`phase` 是这一回合之前的阶段（AI 回复上标「夕星 · 讲解」用）。 */
export function applyEvent(live: Live, ev: SessionEvent, phase: Phase | null): Live {
  const next = reduceEvent(live, ev, phase);
  if (next.done || next.error || ev.type === "text") return { ...next, working: undefined };
  if (ev.type === "working")
    return { ...next, working: { tool: ev.tool, since: Math.min(ev.startedAt, Date.now()) } };
  // 工具开始执行时标签不动，做完了才算进入下一步
  if (ev.type === "thinking" || (ev.type === "tool" && ev.status === "running")) return next;
  return { ...next, working: { since: Date.now() } };
}

/** 等模型时写在光标后面的话 */
export function workingLabel(tool?: string): string {
  if (!tool) return "正在想";
  if (tool === DRAW_FIGURE) return "正在画图";
  if (tool === "grade_answer") return "正在判分";
  if (/^(ask_question|open_question|ask_confirm|open_probe|next_probe)$/.test(tool))
    return "正在出题";
  if (/^(next_question|bank_search|bank_get)$/.test(tool)) return "正在选题";
  if (/^notes_/.test(tool)) return "正在查笔记";
  if (tool === "settle") return "正在结算";
  return "正在准备下一步";
}

function reduceEvent(live: Live, ev: SessionEvent, phase: Phase | null): Live {
  const cur = live.phase ?? phase;
  switch (ev.type) {
    case "text": {
      const items = [...live.items];
      const last = items[items.length - 1];
      if (last?.k === "ai") items[items.length - 1] = { ...last, text: last.text + ev.delta };
      else
        items.push({
          k: "ai",
          key: key("ai"),
          mid: "",
          text: ev.delta,
          phase: cur,
          turn: live.requestId,
        });
      return { ...live, items, thinking: false };
    }
    case "figure":
      return {
        ...live,
        thinking: false,
        items: [
          ...live.items,
          {
            k: "figure",
            key: key("figure"),
            mid: ev.messageId,
            phase: cur,
            turn: live.requestId,
            figure: ev.figure,
            caption: ev.caption,
          },
        ],
      };
    case "arrangement_progress":
      return live.done || live.error ? live : { ...live, arrangementProgress: ev.progress };
    case "note_progress": {
      const last = live.noteProgress;
      if (!last) return live;
      const { files, line, retry } = ev.progress;
      // 不知道一篇最后多长：写完算一整份，正在写的按字数逼近九成
      const written = files.reduce(
        (n, f) => n + (f.status === "done" ? 1 : 0.9 * (1 - Math.exp(-f.chars / 900))),
        0,
      );
      const value = Math.max(last.value, 0.1 + (0.85 * written) / Math.max(1, files.length));
      const { retry: _retry, ...rest } = last;
      return {
        ...live,
        thinking: false,
        noteProgress: { ...rest, files, line, value, ...(retry && { retry }) },
      };
    }
    case "thinking":
      return live.thinking ? live : { ...live, thinking: true };
    case "tool": {
      if (ev.name === "notes") {
        const stages = ["notes-read", "notes-plan", "notes-write"];
        const index = stages.indexOf(ev.id);
        if (index >= 0) {
          const stage = index + Number(ev.status === "done");
          const last = live.noteProgress;
          if (!last || stage < last.stage) return live;
          const value = Math.max(last.value, [0.02, 0.05, 0.1, 1][stage] ?? 0);
          return { ...live, noteProgress: { ...last, stage, value }, thinking: false };
        }
      }
      if (QUIET_TOOLS.has(ev.name)) {
        const last = live.items.at(-1);
        // 一批调用先依次发 running，再依次发结果。结束事件不隔断排在后面的并行查询。
        if (!isNoteRead(last) || (ev.status !== "running" && last.status === "running"))
          return live;
        return { ...live, items: [...live.items.slice(0, -1), { ...last, breakAfter: true }] };
      }
      const at = live.items.findIndex((x) => x.k === "tool" && x.id === ev.id);
      if (at >= 0) {
        const items = [...live.items];
        items[at] = {
          ...(items[at] as Extract<Item, { k: "tool" }>),
          status: ev.status,
          ...(ev.note && { note: ev.note }),
          summary: ev.summary,
        };
        return { ...live, items };
      }
      return {
        ...live,
        thinking: false,
        items: [
          ...live.items,
          {
            k: "tool",
            key: key("tool"),
            mid: "",
            id: ev.id,
            turn: live.requestId,
            name: ev.name,
            summary: ev.summary,
            status: ev.status,
            ...(ev.note && { note: ev.note }),
          },
        ],
      };
    }
    case "widget": {
      const widgets = { ...live.widgets, [ev.widget.id]: ev.widget };
      // 新出的控件（还没人答过）接在时间线后面；已有控件的更新（作答、判分）只改它的状态
      const fresh =
        ev.widget.status === "open" &&
        !ev.update &&
        (!ev.widget.state || ["scope", "arrangement", "grading"].includes(ev.widget.kind)) &&
        !live.items.some((x) => x.k === "widget" && x.widgetId === ev.widget.id);
      return {
        ...live,
        widgets,
        arrangementProgress: fresh ? undefined : live.arrangementProgress,
        items: fresh ? [...live.items, widgetItem(ev.widget)] : live.items,
      };
    }
    case "phase":
      return {
        ...live,
        phase: ev.phase,
        arrangementProgress: undefined,
        items: [
          ...live.items,
          { k: "phase", key: key("phase"), mid: "", phase: ev.phase, reason: ev.reason },
        ],
      };
    case "plan":
      return { ...live, plan: ev.plan };
    case "done":
      return { ...live, done: true, thinking: false, arrangementProgress: undefined };
    case "error":
      return { ...live, error: ev.message, thinking: false, arrangementProgress: undefined };
    default:
      return live;
  }
}

/**
 * 这一回合的报错能不能点「重试」接着回：接口或连接中途断了、模型没返回这类可以；
 * 要去设置里改的（没选模型、Key 不对）、学生自己点的停止、重试也没用的（存档会话、已经回完）不给。
 */
export function canRetry(error: string): boolean {
  return !/主模型|Key|登录|auth|401|unauthor|余额|额度不够|已停止|只读|会话不存在|已经回完了|没存完整|正在处理消息|已经答过了|消息是空的|不能看图|没有可以重试/i.test(
    error,
  );
}

/** 存档和当前会话用同一条件，旧题可能没有题库 ID。 */
export function solutionQuestionId(w: Pick<WidgetView, "questionId" | "status" | "state">) {
  return w.status === "answered" && !w.state?.pending ? w.questionId || null : null;
}

/* ───────── 判分的文字 ───────── */

export const RESULT_TEXT: Record<
  AnswerResult,
  { mark: string; name: string; tone: "ok" | "half" | "bad" }
> = {
  correct: { mark: "✓", name: "对", tone: "ok" },
  hinted: { mark: "✓", name: "提示后做对", tone: "half" },
  partial: { mark: "½", name: "部分对", tone: "half" },
  careless: { mark: "✗", name: "粗心错", tone: "bad" },
  wrong: { mark: "✗", name: "错", tone: "bad" },
};
/** 纠正时给的三个选项（docs/motion.md「纠正」） */
export const CORRECT_TO: AnswerResult[] = ["correct", "partial", "wrong"];

/** 「4 / 10」这类得分；没有分数时返回空字符串 */
export function scoreText(score?: number | null, max?: number | null) {
  if (score == null) return "";
  const n = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(1));
  return max != null ? `${n(score)} / ${n(max)}` : n(score);
}

export function arrangementFlags(
  sessionId: string | undefined,
  branch: boolean,
  text: string,
  setup?: StudySetup | null,
) {
  if (sessionId || branch) return {};
  return {
    supportsArrangement: true,
    ...(!text.trim() && setup?.version === 2 && setup.mode === "paper-review"
      ? { paperForReview: true }
      : {}),
  };
}

/** 断线时服务端可能已经出卡，重新订阅后让完整记录替代截断的流。 */
export function recoveredAfterDisconnect(live: Live, view?: SessionView) {
  if (live.error !== "电脑连接已断开，请重试" || !view || view.id !== live.sessionId) return false;
  const waiting = (w: WidgetView) =>
    w.status === "open" &&
    w.kind !== "grading" &&
    !(w.kind === "scope" && w.payload.purpose === "learning") &&
    !w.payload.direct;
  const received = Object.values(live.widgets).filter(waiting);
  return view.widgets.some(
    (w) =>
      waiting(w) &&
      (!received.length || received.some((item) => item.id === w.id)) &&
      view.messages.some((m) => m.id === w.messageId && m.seq > live.baseSeq),
  );
}
