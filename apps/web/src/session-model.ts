/**
 * 会话页的数据整理（纯函数，方便测试）：
 * - 读出来的会话（GET /api/sessions/:id）→ 按顺序排好的时间线：用户气泡、AI 回复、工具调用、阶段切换、控件
 * - 流式推来的事件（session.event / chat.event）→ 同样的时间线，接在后面
 *
 * 只从 @vesper/agent 引类型：它的运行时代码要连数据库，不能打进前端。
 */
import type {
  Arrangement,
  BranchSummary,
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
import { type AnswerResult, DRAW_FIGURE, type FigureBlock, type StudySetup } from "@vesper/core";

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
/** 阶段条上的主线（讲题是岔出去的，单独放在右边） */
export interface ImageRef {
  path: string;
  mime: string;
}

export interface FileRef {
  path: string;
  mime: string;
  name: string;
}

export const MAIN_PHASES: Phase[] = ["diagnose", "plan", "teach", "practice", "settle"];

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
    }
  | { k: "phase"; key: string; mid: string; phase: Phase; reason: string }
  /** 并入主线的支线结论 */
  | { k: "quote"; key: string; mid: string; branchId: string; quote: string; text: string }
  | { k: "widget"; key: string; mid: string; widgetId: string };

type ReplyPart = AssistantPart | Extract<Item, { k: "tool" }>;
export type Reply = { k: "reply"; key: string; phase: Phase | null; parts: ReplyPart[] };
export type ThreadItem = Exclude<Item, AssistantPart> | Reply;

function isAssistantPart(item: Item): item is AssistantPart {
  return item.k === "ai" || item.k === "figure";
}

/** 有图的正文在同一回合内合为一块，保持各部分的消息 ID，供支线和跳转使用。 */
export function threadItems(items: Item[]): ThreadItem[] {
  const out: ThreadItem[] = [];
  let parts: ReplyPart[] = [];
  function push(part: ReplyPart) {
    out.push(
      part.k === "tool" ? part : { k: "reply", key: part.key, phase: part.phase, parts: [part] },
    );
  }
  function flush() {
    const first = parts.find(isAssistantPart);
    if (first && parts.some((part) => part.k === "figure")) {
      const start = parts.indexOf(first);
      const end = parts.findLastIndex(isAssistantPart) + 1;
      parts.slice(0, start).forEach(push);
      out.push({ k: "reply", key: first.key, phase: first.phase, parts: parts.slice(start, end) });
      parts.slice(end).forEach(push);
    } else parts.forEach(push);
    parts = [];
  }
  for (const item of items) {
    if (isAssistantPart(item) || item.k === "tool") {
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
 * 会话最后一次有实际内容的时间（工具结果、「确认了结算」这类按钮记录都不算）：
 * 比结算覆盖到的时间晚，就提示再结算。
 */
export const lastContentAt = (view: SessionView | undefined) =>
  view?.messages
    .filter(
      (m) =>
        (m.role === "user" || m.role === "assistant") &&
        !m.parts.every((p) => p.type === "command"),
    )
    .reduce((a, m) => Math.max(a, m.createdAt), 0) ?? 0;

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
    } else if (m.role === "assistant") out.push(...assistantItems(m, results, turn));
    for (const w of byMsg.get(m.id) ?? []) out.push(widgetItem(w));
  }
  return out;
}

function assistantItems(
  m: SessionMessageView,
  results: Map<string, { output: string; isError: boolean }>,
  turn: string,
): Item[] {
  const out: Item[] = [];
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
      if (QUIET_TOOLS.has(p.name)) return;
      const r = results.get(p.id);
      // 没写讲解就出的控件被引擎退回了（engine.ts HOLD_MARK），没到学生面前，不显示
      if (r?.isError && r.output.startsWith("【先讲解】")) return;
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
        ...(r ? { output: r.output } : {}),
      });
    }
  });
  return out;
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
  /** 当前笔记整理阶段，以及读取、规划、起草、保存四步中已经完成的步数。 */
  noteProgress?: { label: string; completed: number };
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
    noteProgress: { completed: 0, label: "准备整理笔记" },
    ...(settleWidgetId ? { noteSettleId: settleWidgetId } : {}),
  };
}

let seq = 0;
const key = (p: string) => `live:${p}:${++seq}`;

/** 一个流式事件 → 新的 live。`phase` 是这一回合之前的阶段（AI 回复上标「夕星 · 讲解」用）。 */
export function applyEvent(live: Live, ev: SessionEvent, phase: Phase | null): Live {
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
    case "thinking":
      return live.thinking ? live : { ...live, thinking: true };
    case "tool": {
      if (ev.name === "notes") {
        const stages = ["notes-read", "notes-plan", "notes-write"];
        const index = stages.indexOf(ev.id);
        if (index >= 0) {
          const completed = index + Number(ev.status === "done");
          if (completed < (live.noteProgress?.completed ?? 0)) return live;
          const label = completed === stages.length ? "保存草稿" : ev.summary;
          return { ...live, noteProgress: { label, completed }, thinking: false };
        }
      }
      if (QUIET_TOOLS.has(ev.name)) return live;
      const at = live.items.findIndex((x) => x.k === "tool" && x.id === ev.id);
      if (at >= 0) {
        const items = [...live.items];
        items[at] = {
          ...(items[at] as Extract<Item, { k: "tool" }>),
          status: ev.status,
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
        items: fresh ? [...live.items, widgetItem(ev.widget)] : live.items,
      };
    }
    case "phase":
      return {
        ...live,
        phase: ev.phase,
        items: [
          ...live.items,
          { k: "phase", key: key("phase"), mid: "", phase: ev.phase, reason: ev.reason },
        ],
      };
    case "plan":
      return { ...live, plan: ev.plan };
    case "done":
      return { ...live, done: true, thinking: false };
    case "error":
      return { ...live, error: ev.message, thinking: false };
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

/** 走过的阶段：阶段条上标成「已过」 */
export function visitedPhases(
  items: Item[],
  current?: Arrangement,
  widgets?: ReadonlyMap<string, WidgetView>,
): Set<Phase> {
  const visited = new Set<Phase>();
  let active = !current;
  for (const x of items) {
    if (current && x.k === "widget") {
      const w = widgets?.get(x.widgetId);
      if (w?.kind === "arrangement") active = w.id === current.id;
      else if (w?.kind === "grading" && w.payload.paper?.arranged)
        active = w.id === current.gradingId;
      else if (w?.kind === "scope" && w.payload.purpose === "learning") {
        // 插卷接回会生成新路线。保留原路线至插卷之间走过的阶段。
        if (w.id === current.routeId) active = true;
        else if (current.mode === "paper-review") active = false;
      } else if (w?.payload.arrangementId) active = w.payload.arrangementId === current.id;
    }
    if (active && x.k === "phase") visited.add(x.phase);
  }
  return visited;
}

/**
 * 阶段条显示哪几格：按会话类型变，看这次会话第一次进的是哪个阶段。
 *
 * - 还没进任何阶段（刚开的会话、随便问问）：不显示。
 * - 讲题型（从「讲题」开始，学生一上来发卷子）：讲题 → 之后走过的主线阶段 → 结算。
 * - 学习型：从第一次进的主线阶段起往后排（直接要练题就是「练习 → 结算」，说从零学就没有「测底」），
 *   之前回头补过的阶段也放进来；中途发卷子讲题，「讲题」岔在右边（alt）。
 */
export function phaseTrack(
  items: Item[],
  phase: Phase | null,
  arrangement?: Arrangement,
  visited?: ReadonlySet<Phase>,
): { steps: Phase[]; alt: boolean } | null {
  if (arrangement) {
    const diagnosed = phase === "diagnose" || (visited ?? visitedPhases(items)).has("diagnose");
    return { steps: arrangementPhases(arrangement, diagnosed), alt: false };
  }
  const order = items.flatMap((x) => (x.k === "phase" ? [x.phase] : []));
  const first = order[0] ?? phase;
  if (!first) return null;
  const seen = new Set<Phase>(order);
  if (phase) seen.add(phase);
  if (first === "review") {
    const later = MAIN_PHASES.filter((p) => p !== "settle" && seen.has(p));
    return { steps: ["review", ...later, "settle"], alt: false };
  }
  const start = MAIN_PHASES.indexOf(first);
  return {
    steps: MAIN_PHASES.filter((p, i) => i >= start || seen.has(p)),
    alt: seen.has("review"),
  };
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

export function arrangementPhases(a: Arrangement, diagnosed = false): Phase[] {
  if (a.paused) return ["review", "settle"];
  switch (a.mode) {
    case "learn":
      return ["plan", "teach", "practice", "settle"];
    case "refresh":
      return a.probeOnly
        ? ["diagnose", "settle"]
        : (a.probe !== "none" && a.levels[a.selected].probe.count) || (a.confirmed && diagnosed)
          ? MAIN_PHASES
          : ["plan", "teach", "practice", "settle"];
    case "practice":
    case "challenge":
      return ["practice", "teach", "settle"];
    case "explain":
      return a.selected === "intro" ? ["teach", "settle"] : ["teach", "practice", "settle"];
    case "paper-review":
      return a.selected === "advanced" ? ["review", "practice", "settle"] : ["review", "settle"];
  }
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
