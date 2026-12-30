/**
 * 学习会话引擎（plan.md 第 5 节）：一种会话、多个阶段，AI 用工具切阶段、出题、记录。
 *
 * 一回合 = 学生说一句话（或在控件里作答）→ 模型回复 → 执行工具、把结果交回模型 → 直到模型不再调工具，
 * 或者出了控件（终止工具）要等学生作答。所有消息按块存进 messages，助手消息另存模型原样返回的消息，下一回合原样交回。
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AssistantMessage, Context, Message, Tool, ToolCall } from "@earendil-works/pi-ai";
import {
  type AnswerResult,
  DRAW_FIGURE,
  DRAW_REQUEST,
  type FigureBlock,
  figureCaption,
  isStudySetup,
  localDay,
  newId,
  normalizeStudySetup,
  noteTrace,
  STUDY_MODES,
  type StudySetup,
  type StudySetupV2,
  setupForControls,
  spokenMode,
  studyConflict,
  studySetupMessage,
} from "@vesper/core";
import {
  type Database,
  DELETED_SESSION,
  type MessagePart,
  messages,
  runSync,
  SCORE_SETTING_KEYS,
  type SettingsRepo,
  STUDY_SETUP_KEY,
  sessionMarks,
  sessionPhases,
  sessions,
  settlements,
  widgets,
} from "@vesper/db";
import {
  estimatePrefix,
  isConnectionDrop,
  type ModelRef,
  type ModelService,
  type SlotConfig,
  type TokenUsage,
} from "@vesper/models";
import { and, asc, desc, eq, gt, max } from "drizzle-orm";
import { branchGapHint } from "./branch-gaps.ts";
import {
  contextMessages,
  contextPlan,
  fitsWindow,
  type HistoryEntry,
  materialBudget,
  type Prefix,
  recentContext,
  summarize,
  withFigureCaptions,
} from "./compaction.ts";
import {
  checkFiles,
  checkImages,
  type FileRef,
  type ImageRef,
  readImageBase64,
  readTextFile,
} from "./files.ts";
import { checkLearnProposal, learnTools } from "./learn-proposal.ts";
import { isNoteTool, notesAllowed } from "./note-access.ts";
import { draftNotes, writeNotes } from "./note-draft.ts";
import { noteErrorText } from "./note-files.ts";
import { noteTokens } from "./note-retrieval.ts";
import { NoteTurn } from "./note-session.ts";
import { readableVault, writableVault } from "./note-vault.ts";
import { cleanNotePath, hashText, NOTE_SUBJECTS, notePath } from "./notes.ts";
import {
  finishPaper,
  markReviewed,
  paperResult,
  pendingPaper,
  reviewTarget,
} from "./paper-review.ts";
import { buildSystemPrompt } from "./prompt.ts";
import { currentScope, prepareScopePlan, scopeSession, withScopeAuto } from "./scope.ts";
import { checkResults, leafCatalog, previewSettlement, saveSettlement } from "./settle.ts";
import { atomic } from "./study/study-days.ts";
import {
  type Arrangement,
  arrangementCommand,
  arrangementSummary,
  openingParts,
  pauseForPaper,
  readArrangement,
  rememberQuantityLimit,
  submitArrangement,
  supportsArrangement,
  unfinishedArrangement,
} from "./study-arrangement.ts";
import { attachmentText, openingSubject, studyBrief } from "./study-brief.ts";
import {
  learningPointDenial,
  learningSelectionDenial,
  learningSetup,
  markCheckedPoints,
  markTeaching,
  settlementDenial,
} from "./study-flow.ts";
import { type LoadContext, studyLoad, studyPermissions } from "./study-load.ts";
import { closingInstructions, studySummary } from "./study-summary.ts";
import { recordTaskAnswer, tasksFor, updateTask } from "./study-tasks.ts";
import type { StudyTimer } from "./study-time.ts";
import { questionCalls, teachingBeforeCard } from "./teaching.ts";
import { checkInput } from "./tool-input.ts";
import { choosingQuestion, proceed, runBatch, ToolTurn } from "./tool-turn.ts";
import { buildTools, loadPlan } from "./tools.ts";
import type {
  ArrangementProgress,
  NoteDraft,
  Phase,
  PlanView,
  SessionEvent,
  ToolContext,
  ToolDef,
  ToolResult,
  WidgetState,
  WidgetView,
} from "./types.ts";
import { WIDGET_ASKS } from "./types.ts";
import {
  answerWidget,
  correctWidget,
  createWidget,
  getWidget,
  listWidgets,
  toView,
  type WidgetAnswer,
} from "./widgets.ts";

/** 用第一句话当会话标题：最多 24 个字，不留半截公式。 */
export function sessionTitle(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= 24) return flat;
  let cut = flat.slice(0, 24);
  if ((cut.match(/\$/g) ?? []).length % 2 === 1) cut = cut.slice(0, cut.lastIndexOf("$"));
  return `${cut.trimEnd()}…`;
}

export interface ToolFailure {
  tool: string;
  phase: string;
  status: string;
  output: string;
  /** 连续失败到第几次，到 3 次这一轮会停下 */
  count: number;
}

export interface EngineDeps {
  database: Database;
  models: ModelService & { readonly notesRestricted?: boolean };
  settings: SettingsRepo;
  now?: () => number;
  /** 一回合里最多调几轮模型（防止工具调用停不下来），默认 12 */
  maxSteps?: number;
  /** 连接中途断开、还没输出时自动重发前等多久（毫秒），默认 800；测试里设 0 */
  retryDelayMs?: number;
  /** 数据目录下的 files/：学生发来的图片存在这里（没有就不能发图片） */
  filesDir?: string;
  renderFigure?: (block: FigureBlock) => Promise<{ png: Uint8Array; width: number }>;
  /** 工具调用失败时通知外面留诊断记录。output 可能带题面，由接收方脱敏。 */
  onToolFailure?: (failure: ToolFailure) => void;
  /** 计时器（H8）：学生发消息、作答时开始走，并在那条消息末尾附一行给模型看 */
  timer?: StudyTimer;
}

interface PreparedContext {
  context: Context;
  prior: Prefix | null;
  request: NonNullable<HistoryEntry["request"]> | null;
  deferSummary: boolean;
}

export interface RunOptions {
  signal?: AbortSignal;
}

/** 导入的 LearnHarness 旧工具（现在没有同名工具的）在时间线上的说明 */
const LEGACY_TOOL_SUMMARY: Record<string, string> = {
  quiz: "出了一道题",
  probe: "摸底提问",
  probe_done: "摸底小结",
  ask_user_question: "问了一个问题",
  plan_init: "画了计划图",
  demo: "做了一个演示页",
  list_sessions: "查了以前的会话",
  list_propositions: "查了命题记录",
  read: "读了文件",
  kaoyan_bank_record: "记了一道题",
  kaoyan_vault_search: "搜了笔记",
  kaoyan_vault_read: "读了笔记",
  kaoyan_settle_study: "结算",
  kaoyan_coverage: "看了掌握情况",
};

type ViewPart = Exclude<MessagePart, { type: "provider_message" | "tool_call" | "time" }>;

export interface SessionMessageView {
  id: string;
  seq: number;
  role: "user" | "assistant" | "tool" | "system";
  /** 工具调用多带一行给界面看的说明（和流式推的 tool 事件里的 summary 一样） */
  parts: (
    | ViewPart
    | { type: "tool_call"; id: string; name: string; input: unknown; summary: string }
  )[];
  phase: Phase | null;
  createdAt: number;
}

export interface BranchSummary {
  id: string;
  title: string;
  quote: string;
  /** 从主线哪条回复里选的 */
  fromMessageId: string | null;
  mergedAt: number | null;
  updatedAt: number;
}

export type SessionMark = Omit<typeof sessionMarks.$inferSelect, "createdAt"> & {
  createdAt: number;
};

export interface SessionView {
  id: string;
  title: string;
  subject: string | null;
  setup: StudySetup | null;
  setupV2?: StudySetupV2;
  phase: Phase | null;
  readOnly: boolean;
  /** 支线（划词追问开的子会话）才有：主线 id 和选中的那段 */
  parentId: string | null;
  quote: string | null;
  /** 主线才有：从它开出去的支线，新的在后 */
  branches: BranchSummary[];
  /** 最近一次结算：什么时候结的、覆盖到哪条消息的时间（之后有新内容就提示再结算） */
  closing?: ReturnType<typeof studySummary>;
  settled: { at: number; coversUpTo: number } | null;
  messages: SessionMessageView[];
  marks: SessionMark[];
  widgets: WidgetView[];
  plan: PlanView | null;
  /** 上一回合没回完就断了（退出应用、断电、出错）：resume 能从断点接着回，resend 要再发一句话 */
  interrupted?: "resume" | "resend";
}

/** 只留给下一回合看的话：存进消息，但不马上叫模型 */
const leavesNote = (p: MessagePart) =>
  p.type === "time" ||
  p.type === "quote" ||
  (p.type === "command" && (p.name === "settled" || p.name === "notes-written")) ||
  (p.type === "answer" && p.text.startsWith("【纠正】"));

const outputText = (o: ToolResult["output"]) => (typeof o === "string" ? o : JSON.stringify(o));

/** 连接中途断开时，同一个模型请求最多悄悄重发几次 */
const MAX_DROP_RETRIES = 2;
const REPEATED_FAILURE = "同一工具连续失败，已停止重复调用。请调整要求后继续。";
/** 等一会儿；学生点了停止就马上返回 */
const wait = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((done) => {
    if (!ms || signal?.aborted) return done();
    const t = setTimeout(done, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        done();
      },
      { once: true },
    );
  });

/** 出给学生、要他作答的控件（调用后这一回合就结束） */
const ASK_TOOLS = new Set(["ask_confirm", "open_question", "ask_question", "open_probe"]);
/** 需要讲解的回合里，出控件之前正文至少要写这么多字（不算空白）。思考过程学生看不到，不算。 */
const MIN_EXPLAIN = 40;
/** 同一回合最多退回几次，模型一直不写就放行，免得卡死 */
const MAX_HOLDS = 2;
/** 退回的控件调用的结果以这个开头，界面据此不显示那一行 */
export const HOLD_MARK = "【先讲解】";
const DRAW_RETRY = "draw-retry";
const DRAW_REMINDER = `${DRAW_REQUEST}这次还没画出图。请先调用 draw_figure，再在正文里指着图讲解。`;
const HOLD_DRAW = `${HOLD_MARK}这个控件还没出给学生。${DRAW_REMINDER}讲完按当前流程继续。`;
/** grade_answer 判成这几种，后面要讲 */
const NOT_RIGHT = new Set(["wrong", "partial", "careless"]);

/**
 * 学生这次作答之后，模型出下一个控件之前必须先在正文里讲解的情形，返回给模型看的原因；不需要返回 undefined。
 * 填空、解答题要等模型 grade_answer 判完才知道对错，在回合里另判。
 */
export function needsExplanation(w: WidgetView, answer: WidgetAnswer): string | undefined {
  if (w.state?.skipped) return undefined;
  if (w.state?.stepAction) return "他说这一步没懂";
  if (w.state?.unknown) return "他说这道题不会";
  if (w.kind === "choice" || w.kind === "multi")
    return w.state?.result === "correct" ? undefined : "他这道选择题答错了";
  if (w.kind === "grading") return "他要你讲批改表里的这道题";
  if (w.kind === "confirm") {
    const pick = answer.choice?.[0]?.trim();
    if (!pick) return answer.text?.trim() ? "他在输入框里打字问了问题" : undefined;
    if (/^第\s*\d+\s*步/.test(pick)) return `他说「${pick}」没看懂`;
  }
  return undefined;
}

const holdNote = (why: string, tool: string) =>
  `${HOLD_MARK}${why}，但还没有可见讲解，${tool} 未发出。先在正文回应具体问题，按实际作答讲清卡点，再按当前流程发题或推进。`;

const explanationText = (p: MessagePart) =>
  p.type === "text" ? [p.text] : p.type === "figure" ? [figureCaption(p.caption)] : [];

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
/** 一条消息里给人看的文字（回复、学生的话、作答说明、并入的支线结论） */
const plainText = (parts: MessagePart[]) =>
  parts
    .flatMap((p) =>
      p.type === "text" || p.type === "answer" || p.type === "command"
        ? [p.text]
        : p.type === "quote"
          ? [quoteNote(p)]
          : p.type === "file"
            ? [`（附件：${p.name}）`]
            : explanationText(p),
    )
    .join("\n\n")
    .trim();
/** 并入主线的支线结论交给模型时的写法 */
const quoteNote = (p: Extract<MessagePart, { type: "quote" }>) =>
  `【支线结论】学生在「${clip(p.quote, 200)}」这段上开了一条支线追问，把结论并入了主线：\n${p.text}`;

export class SessionEngine {
  private readonly tools: ToolDef[];
  private readonly byName: Map<string, ToolDef>;
  private readonly now: () => number;

  constructor(private readonly deps: EngineDeps) {
    this.tools = buildTools();
    this.byName = new Map(this.tools.map((t) => [t.name, t]));
    this.now = deps.now ?? (() => Date.now());
  }

  private get db() {
    return this.deps.database.db;
  }

  /** 学生发一句话。新会话会先推一个 session 事件交回会话 id。 */
  async *send(
    input: {
      sessionId?: string | undefined;
      text: string;
      subject?: string;
      /** 新会话的选择，或会话中由「学习设置」发送的变更。null 表示全部取消。 */
      setup?: StudySetup | null;
      supportsArrangement?: boolean;
      /** 中途交卷时，纯图片也能明确表示要批改。 */
      paperForReview?: boolean;
      /** 开一条支线追问（新会话时）：主线 id、选中的那段、出自哪条回复 */
      branch?: { parentId: string; quote: string; fromMessageId?: string | undefined };
      /** 卷子照片等图片（已经用 POST /api/files 上传） */
      images?: unknown;
      /** 文本附件（txt / md / csv，已经上传） */
      files?: unknown;
    },
    opts: RunOptions = {},
  ): AsyncGenerator<SessionEvent> {
    const { setup } = input;
    const enabled =
      !input.branch &&
      (input.sessionId
        ? supportsArrangement(this.deps.database, input.sessionId)
        : input.supportsArrangement === true);
    if (enabled && input.sessionId && setup !== undefined)
      return yield { type: "error", message: "请在学习安排中修改" };
    if (setup !== undefined && (!isStudySetup(setup) || input.branch))
      return yield { type: "error", message: "学习设置无效" };
    const text =
      input.sessionId && setup !== undefined ? studySetupMessage(setup) : input.text.trim();
    let images: ImageRef[];
    let files: FileRef[];
    try {
      images = checkImages(this.deps.filesDir, input.images);
      files = checkFiles(this.deps.filesDir, input.files);
    } catch (err) {
      return yield { type: "error", message: (err as Error).message };
    }
    if (!text && !images.length && !files.length)
      return yield { type: "error", message: "消息是空的" };
    const ready = await this.checkModel(images.length > 0);
    if (ready) return yield ready;
    const parts: MessagePart[] = [
      ...(text ? [{ type: "text" as const, text }] : []),
      ...images.map((i) => ({ type: "image" as const, path: i.path, mime: i.mime })),
      ...files.map((f) => ({ type: "file" as const, path: f.path, mime: f.mime, name: f.name })),
    ];
    let sessionId = input.sessionId;
    if (sessionId) {
      const s = await this.db.select().from(sessions).where(eq(sessions.id, sessionId)).get();
      if (!s || s.archivedFrom === DELETED_SESSION)
        return yield { type: "error", message: "会话不存在" };
      if (s.archivedFrom) return yield { type: "error", message: "这是只读的存档会话，不能接着聊" };
      if (setup !== undefined && s.parentId)
        return yield { type: "error", message: "在主线会话里修改学习设置" };
      this.expireContinue(sessionId);
      if (enabled) rememberQuantityLimit(this.deps.database, sessionId, text);
      this.deps.timer?.start(sessionId);
      const sent = await this.append(
        sessionId,
        "user",
        [...parts, ...(await this.timeParts(sessionId, undefined, setup))],
        {
          setup,
          ...(setup !== undefined && s.setup?.version === 2
            ? { storedSetup: normalizeStudySetup(setup, this.opening(sessionId)) }
            : {}),
        },
      );
      if (
        enabled &&
        pauseForPaper(
          this.deps.database,
          sessionId,
          input.paperForReview === true && (images.length || files.length) ? "批改" : text,
          sent,
          this.now(),
        )
      ) {
        this.deps.timer?.locationChanged(sessionId);
        yield { type: "study_setup", sessionId };
        yield { type: "phase", phase: "review", reason: "暂存当前进度，先批改试卷" };
      } else if (enabled && text && (s.phase === "teach" || s.phase === "practice")) {
        const a = readArrangement(this.deps.database, sessionId);
        if (
          a?.confirmed &&
          !a.paused &&
          a.active &&
          a.mode !== "paper-review" &&
          a.mode !== "explain"
        )
          updateTask(this.deps.database, a, (t) => {
            t.responses ??= [];
            t.responses.push({ id: sent });
          });
      }
    } else {
      const b = input.branch;
      if (enabled) {
        const recent = await this.deps.settings.get<{ setup?: unknown }>(STUDY_SETUP_KEY);
        const { depth, minutes } = normalizeStudySetup(recent?.setup);
        const hint =
          depth || minutes !== undefined
            ? `上次的程度和时间仅供推荐，不自动沿用。${JSON.stringify({ depth, minutes })}`
            : "";
        parts.push({
          type: "command",
          name: arrangementCommand,
          text: `【学习安排】按本次要求安排学习。${hint}`,
        });
      }
      const parent = b
        ? await this.db.select().from(sessions).where(eq(sessions.id, b.parentId)).get()
        : undefined;
      if (b) {
        if (!parent || parent.archivedFrom === DELETED_SESSION)
          return yield { type: "error", message: "主线会话不存在" };
        if (parent.parentId) return yield { type: "error", message: "支线里不能再开支线" };
        if (!b.quote.trim()) return yield { type: "error", message: "没有选中文字" };
      }
      sessionId = newId(this.now());
      const at = new Date(this.now());
      let subject = parent ? parent.subject : (input.subject ?? openingSubject(text));
      if (!parent && !input.subject && subject === "其他" && files.length)
        subject = openingSubject(attachmentText(parts, this.deps.filesDir).slice(0, 2000));
      const initialSetup = normalizeStudySetup(setup, text);
      if (
        enabled &&
        !initialSetup.mode &&
        input.paperForReview &&
        (files.length || images.length)
      ) {
        initialSetup.mode = "paper-review";
        initialSetup.probe = "none";
      }
      if (
        enabled &&
        initialSetup.mode === "refresh" &&
        initialSetup.probeOnly &&
        (setup?.version !== 2 || !setup.probe)
      )
        initialSetup.probe = "full";
      const insert = this.db.insert(sessions).values({
        id: sessionId,
        title: sessionTitle(
          text ||
            (images.length ? `讲题 · ${images.length} 张照片` : `附件 · ${files[0]?.name ?? ""}`),
        ),
        subject: subject === "其他" ? null : subject,
        setup: b ? null : initialSetup,
        createdAt: at,
        updatedAt: at,
        ...(b
          ? {
              parentId: b.parentId,
              branchQuote: b.quote.trim().slice(0, 4000),
              branchFromMessageId: b.fromMessageId ?? null,
            }
          : {}),
      });
      const time = b || enabled ? undefined : this.deps.timer?.firstNote(setup);
      if (time) parts.push({ type: "time", text: time });
      await this.db.batch([
        insert,
        this.messageInsert(sessionId, 0, null, "user", parts),
        ...(setup === undefined
          ? []
          : [
              this.deps.settings.upsert(STUDY_SETUP_KEY, {
                setup: setup && normalizeStudySetup(setup),
              }),
            ]),
      ]);
      this.deps.timer?.start(sessionId);
      yield { type: "session", sessionId };
    }
    if (setup !== undefined) {
      yield { type: "study_setup", sessionId };
      const scope = await currentScope({ database: this.deps.database, sessionId });
      if (scope?.state?.scope?.route) yield { type: "widget", widget: scope, update: true };
    }
    const chosen = normalizeStudySetup(setup).mode;
    const requested = spokenMode(text);
    if (
      !input.sessionId &&
      !input.branch &&
      chosen &&
      requested &&
      studyConflict(setup, text, enabled)
    ) {
      const messageId = await this.append(sessionId, "assistant", []);
      const widget = await createWidget(
        this.deps.database,
        {
          sessionId,
          messageId,
          kind: "confirm",
          questionId: null,
          payload: {
            stem: "这次想怎么学？",
            modeChoice: true,
            options: enabled
              ? [
                  { key: "A", text: STUDY_MODES[chosen] },
                  { key: "B", text: STUDY_MODES[requested] },
                ]
              : [
                  { key: "A", text: "从零学习" },
                  { key: "B", text: "复习查漏" },
                ],
          },
        },
        this.now(),
      );
      yield { type: "widget", widget };
      yield { type: "done", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
      return;
    }
    yield* this.run(sessionId, opts);
  }

  /** 学生在控件里作答：服务端先记录（选择题直接判），再接着让模型讲评。 */
  async *answer(
    widgetId: string,
    answer: WidgetAnswer,
    opts: RunOptions = {},
  ): AsyncGenerator<SessionEvent> {
    let images: ImageRef[];
    try {
      images = checkImages(this.deps.filesDir, answer.images);
    } catch (err) {
      return yield { type: "error", message: (err as Error).message };
    }
    // 选择题的白板草稿、点「不会」时附的草稿可写可不写：主模型不能看图时照样能交，草稿只存进作答记录、不发给模型
    let seesImages = true;
    const ready = await this.checkModel(images.length > 0);
    if (ready) {
      const kind = (await getWidget(this.deps.database, widgetId))?.kind;
      const optional = answer.unknown === true || kind === "choice" || kind === "multi";
      if (!optional || !images.length || (await this.checkModel(false))) return yield ready;
      seesImages = false;
    }
    if (answer.arrangementVersion !== undefined) {
      try {
        const id = await this.sessionOfWidget(widgetId);
        const a = readArrangement(this.deps.database, id);
        const nos = answer.choice;
        if (!a || a.gradingId !== widgetId || !nos?.length)
          throw new Error("请使用当前批改表的题号");
        this.deps.timer?.checkpoint(id);
        const result = submitArrangement(
          this.deps.database,
          id,
          { version: answer.arrangementVersion, questionNos: nos, depth: "solid" },
          this.now(),
        );
        this.deps.timer?.locationChanged(id);
        yield { type: "study_setup", sessionId: id };
        if (result.continueTurn) yield* this.resume(id, opts);
        else yield { type: "done", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
      } catch (error) {
        yield { type: "error", message: (error as Error).message };
      }
      return;
    }
    const durationMs = this.deps.timer?.questionTime(widgetId);
    let res: Awaited<ReturnType<typeof answerWidget>>;
    try {
      res = await answerWidget(
        this.deps.database,
        widgetId,
        {
          ...answer,
          images,
          ...(durationMs === undefined ? {} : { durationMs }),
        },
        this.now(),
        seesImages,
      );
    } catch (err) {
      return yield { type: "error", message: (err as Error).message };
    }
    if (res.widget.status !== "open") this.deps.timer?.questionClosed(widgetId);
    if (res.widget.kind !== "grading") yield { type: "widget", widget: res.widget };
    const sessionId = await this.sessionOfWidget(widgetId);
    if (res.widget.kind === "scope" || res.widget.payload.phase === "diagnose") {
      const scope = await currentScope({ database: this.deps.database, sessionId });
      if (scope) yield { type: "widget", widget: scope, update: true };
    }
    this.deps.timer?.start(sessionId);
    const isQuestion = (WIDGET_ASKS as readonly string[]).includes(res.widget.kind);
    if (
      isQuestion &&
      !res.widget.payload.arrangementId &&
      res.widget.status !== "open" &&
      supportsArrangement(this.deps.database, sessionId)
    ) {
      const a = readArrangement(this.deps.database, sessionId);
      if (a?.confirmed && !a.paused)
        recordTaskAnswer(this.deps.database, a, res.widget, durationMs);
    }
    const time = await this.timeParts(sessionId, isQuestion ? durationMs : undefined);
    let choice: StudySetupV2 | undefined;
    if (res.widget.payload.modeChoice) {
      const previous = scopeSession(this.deps.database, sessionId).setup;
      const label = res.widget.state?.choice?.[0] ?? "";
      const mode = spokenMode(label);
      if (previous?.version === 2 && supportsArrangement(this.deps.database, sessionId)) {
        const selected = (Object.keys(STUDY_MODES) as (keyof typeof STUDY_MODES)[]).find(
          (k) => STUDY_MODES[k] === label,
        );
        if (selected)
          choice = normalizeStudySetup(
            previous.mode === selected ? previous : { version: 2, mode: selected },
            this.opening(sessionId),
          );
        if (choice?.mode === "refresh" && choice.probeOnly && previous.mode !== selected)
          choice.probe = "full";
      } else if (previous?.version === 2 && (mode === "learn" || mode === "refresh")) {
        const { probe: _probe, probeOnly: _only, ...rest } = previous;
        choice = normalizeStudySetup({ ...rest, mode }, this.opening(sessionId));
      }
    }
    await this.append(
      sessionId,
      "user",
      [
        { type: "answer", widgetId, text: res.note },
        ...(seesImages ? images : []).map((i) => ({
          type: "image" as const,
          path: i.path,
          mime: i.mime,
        })),
        ...time,
      ],
      { setup: choice },
    );
    if (choice) yield { type: "study_setup", sessionId };
    if (
      res.widget.payload.drill?.stage === "transfer" &&
      res.widget.state?.result === "correct" &&
      res.widget.questionId
    ) {
      if (unfinishedArrangement(this.deps.database, sessionId)) {
        yield* this.run(sessionId, opts);
        return;
      }
      // 判定和参考解法留在原题卡，旧会话直接给下一步选择。
      const messageId = await this.append(sessionId, "assistant", []);
      const widget = await createWidget(
        this.deps.database,
        {
          sessionId,
          messageId,
          kind: "confirm",
          questionId: null,
          payload: {
            stem: "这道复验已完成，接下来想怎么学？",
            options: [
              { key: "A", text: "本次收尾" },
              { key: "B", text: "继续综合运用" },
            ],
          },
        },
        this.now(),
      );
      yield { type: "widget", widget };
      yield { type: "done", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
      return;
    }
    yield* this.run(sessionId, opts, needsExplanation(res.widget, answer));
  }

  /** 只展示的路线和批改表不结束回合。重试检查也要识别已经作答的历史控件。 */
  private waitingMessages(sessionId: string, openOnly: boolean) {
    const rows = this.deps.database.sqlite
      .prepare(
        `SELECT DISTINCT message_id FROM widgets WHERE session_id=? AND (?=0 OR status='open')
        AND (kind!='scope' OR payload->>'$.purpose' IS NOT 'learning')
        AND payload->>'$.direct' IS NOT 1 AND kind!='grading'`,
      )
      .all(sessionId, Number(openOnly));
    return new Set(rows.map((row) => String(row.message_id)));
  }

  /** 从最新的消息往回看（rows 新的在前）：能不能接着回，要去掉哪几条半截回复。只读。 */
  private resumePoint(
    s: Pick<typeof sessions.$inferSelect, "id" | "summaryUpTo">,
    rows: (typeof messages.$inferSelect)[],
  ): { why?: string; drop: string[]; dangling?: true } {
    const withWidget = this.waitingMessages(s.id, false);
    // 出错时只存了文字、没存原始消息的半截回复（模型看不到它们）
    const partial = (r: (typeof rows)[number]) =>
      r.role === "assistant" &&
      !withWidget.has(r.id) &&
      (s.summaryUpTo == null || r.seq > s.summaryUpTo) &&
      r.parts.every((p) => p.type === "text" || p.type === "reasoning");
    const drop: string[] = [];
    for (const r of rows) {
      if (!partial(r)) break;
      drop.push(r.id);
    }
    const done = { why: "这一回合已经回完了，不用重试", drop };
    const last = rows[drop.length];
    if (!last) return { why: "还没有可以重试的消息", drop };
    // 出控件的工具（出题、确认问题……）执行完这一回合就结束了：控件挂在调用它的那条回复上
    const caller = rows[drop.length + 1];
    if (last.role === "tool" && caller?.role === "assistant" && withWidget.has(caller.id))
      return done;
    const savedPaper =
      last.role === "assistant" &&
      !withWidget.has(last.id) &&
      pendingPaper(this.deps.database, s.id, last.id);
    if (last.role === "assistant" && !savedPaper) {
      // 正常结束的回复：出了控件在等作答，或者没再调工具
      if (withWidget.has(last.id) || !last.parts.some((p) => p.type === "tool_call")) return done;
      return { why: "上一次回复没存完整，换个说法再发一次", drop, dangling: true };
    }
    return { drop };
  }

  /** 打开会话时看上一回合是不是断在半路。正在跑的回合由调用方排除。 */
  private interruption(
    s: typeof sessions.$inferSelect,
    rows: (typeof messages.$inferSelect)[],
  ): SessionView["interrupted"] {
    // 导入的旧会话没有原始消息，分不出半截回复
    if (s.archivedFrom || s.origin) return;
    const newest = [...rows].reverse();
    // 改判、确认结算、写完笔记、并入支线只留话，不叫模型，跳过它们看真正的上一回合
    const start = newest.findIndex((r) => r.role !== "user" || !r.parts.every(leavesNote));
    if (start < 0) return;
    const { why, dangling } = this.resumePoint(s, newest.slice(start));
    return dangling ? "resend" : why ? undefined : "resume";
  }

  /**
   * 重试前的准备：这一回合中途出错（接口断了、连接断了）时，学生的话和做完的步骤都已经在库里，
   * 只差模型接着回。这里检查能不能接着回，并删掉出错时留下的半截回复（重试会重新写一遍，不然显示两遍）。
   * 返回 null 表示可以重试，否则返回给学生看的原因。要在 resume 之前调用。
   */
  async prepareResume(sessionId: string): Promise<string | null> {
    const s = await this.db.select().from(sessions).where(eq(sessions.id, sessionId)).get();
    if (!s || s.archivedFrom === DELETED_SESSION) return "会话不存在";
    if (s.archivedFrom) return "这是只读的存档会话，不能接着聊";
    const rows = await this.db
      .select()
      .from(messages)
      .where(eq(messages.sessionId, sessionId))
      .orderBy(desc(messages.seq))
      .all();
    const { why, drop } = this.resumePoint(s, rows);
    if (why) return why;
    // openDatabase 开启了外键，删掉半截回复时也会删掉这条回复的标注。
    for (const id of drop)
      this.deps.database.sqlite.prepare("DELETE FROM messages WHERE id = ?").run(id);
    return null;
  }

  /** 接着上次出错的地方让模型再回一次（先调 prepareResume）。不新增学生消息。 */
  async *resume(sessionId: string, opts: RunOptions = {}): AsyncGenerator<SessionEvent> {
    const ready = await this.checkModel();
    if (ready) return yield ready;
    // 学生刚作答完就断了：照原来的规则判断要不要先讲解
    const last = await this.db
      .select()
      .from(messages)
      .where(eq(messages.sessionId, sessionId))
      .orderBy(desc(messages.seq))
      .get();
    const pending = pendingPaper(
      this.deps.database,
      sessionId,
      last?.role === "assistant" ? last.id : undefined,
    );
    if (pending) {
      const events: SessionEvent[] = [];
      const result = finishPaper(
        {
          database: this.deps.database,
          sessionId,
          messageId: pending.messageId,
          now: this.now,
          emit: (e) => events.push(e),
        },
        pending,
      );
      if (last?.id === pending.messageId && last.role === "assistant") {
        const results = last.parts.flatMap((p): MessagePart[] =>
          p.type === "tool_call"
            ? [
                {
                  type: "tool_result",
                  id: p.id,
                  name: p.name,
                  output:
                    p.name === "log_paper" ? result.output : "中断前的返回未保存，不要重复写入。",
                },
              ]
            : [],
        );
        if (results.length) await this.append(sessionId, "tool", results);
      }
      this.deps.timer?.locationChanged(sessionId);
      yield { type: "widget", widget: pending, update: true };
      yield* events;
      if (result.terminal) {
        yield { type: "done", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
        return;
      }
    }
    const ans = last?.role === "user" ? last.parts.find((p) => p.type === "answer") : undefined;
    let explain: string | undefined;
    if (ans?.type === "answer") {
      const row = await this.db.select().from(widgets).where(eq(widgets.id, ans.widgetId)).get();
      if (row) {
        const w = toView(row);
        explain = needsExplanation(w, { choice: w.state?.choice ?? [] });
      }
    }
    this.deps.timer?.start(sessionId);
    yield* this.run(sessionId, opts, explain);
  }

  /** 学生纠正判分：改作答记录和错题本，留一句话给模型下一回合看到。不马上调用模型。 */
  async correct(
    widgetId: string,
    result: AnswerResult,
    row?: string,
    score?: number | null,
  ): Promise<WidgetView> {
    const { widget, note } = await correctWidget(
      this.deps.database,
      widgetId,
      result,
      this.now(),
      row,
      score,
    );
    if (note)
      await this.append(await this.sessionOfWidget(widgetId), "user", [
        { type: "answer", widgetId, text: note },
      ]);
    return widget;
  }

  /**
   * 把支线的结论并入主线：支线最后一条回复（连同选中的那段）作为一条用户消息插回主线，不马上调用模型。
   * 返回插进主线的消息 id（撤销用）。
   */
  async mergeBranch(branchId: string): Promise<{ parentId: string; messageId: string }> {
    const b = await this.db.select().from(sessions).where(eq(sessions.id, branchId)).get();
    if (!b?.parentId) throw new Error("这不是支线");
    const rows = await this.db
      .select()
      .from(messages)
      .where(eq(messages.sessionId, branchId))
      .orderBy(asc(messages.seq))
      .all();
    const replies = rows.filter((r) => r.role === "assistant");
    const lastInput = rows.findLast((r) => r.role === "user")?.seq ?? -1;
    const latestTurn = replies.filter((r) => r.seq > lastInput).flatMap((r) => r.parts);
    const last = latestTurn.some((p) => p.type === "figure")
      ? latestTurn.flatMap(explanationText).join("\n\n").trim()
      : replies
          .map((r) => r.parts.flatMap(explanationText).join("\n\n").trim())
          .filter(Boolean)
          .at(-1);
    if (!last) throw new Error("支线里还没有回复，没有结论可以并入");
    const messageId = await this.append(b.parentId, "user", [
      { type: "quote", branchId, quote: b.branchQuote ?? "", text: last },
    ]);
    const at = new Date(this.now());
    await this.db
      .update(sessions)
      .set({ mergedAt: at, updatedAt: at })
      .where(eq(sessions.id, branchId))
      .run();
    return { parentId: b.parentId, messageId };
  }

  /** 撤销并入：删掉插进主线的那条消息。只删并入的结论，别的消息不动。 */
  async unmergeBranch(messageId: string): Promise<{ parentId: string }> {
    const m = await this.db.select().from(messages).where(eq(messages.id, messageId)).get();
    const q = m?.parts.find((p) => p.type === "quote");
    if (!m || !q || q.type !== "quote") throw new Error("这条不是并入的支线结论");
    // 撤回已经进入摘要的引用时，下次从原文重建；同时使正在生成的旧摘要失效。
    const sqlite = this.deps.database.sqlite;
    sqlite.exec("BEGIN IMMEDIATE");
    try {
      sqlite.prepare("DELETE FROM messages WHERE id = ?").run(messageId);
      sqlite
        .prepare(`UPDATE sessions SET
        summary = CASE WHEN summary_up_to >= ? THEN NULL ELSE summary END,
        summary_up_to = CASE WHEN summary_up_to >= ? THEN NULL ELSE summary_up_to END,
        updated_at = max(updated_at + 1, ?) WHERE id = ?`)
        .run(m.seq, m.seq, this.now(), m.sessionId);
      sqlite.exec("COMMIT");
    } catch (err) {
      sqlite.exec("ROLLBACK");
      throw err;
    }
    // 同一条支线可能并入过不止一次：都撤掉了才清掉「已并入」
    const rest = await this.db
      .select({ parts: messages.parts })
      .from(messages)
      .where(eq(messages.sessionId, m.sessionId))
      .all();
    const still = rest.some((r) =>
      r.parts.some((p) => p.type === "quote" && p.branchId === q.branchId),
    );
    if (!still)
      await this.db
        .update(sessions)
        .set({ mergedAt: null })
        .where(eq(sessions.id, q.branchId))
        .run();
    return { parentId: m.sessionId };
  }

  /**
   * 学生点了界面上的按钮。现在只有「结算」：直接进结算阶段（消息流里显示「进入 结算 · 你点了「结算」」），
   * 再让模型回看整段会话、调用 settle 出结算表。
   */
  async *command(
    input: { sessionId: string; name: string; settleWidgetId?: string },
    opts: RunOptions = {},
  ): AsyncGenerator<SessionEvent> {
    if (input.name === "note")
      return yield* this.noteCommand(input.sessionId, opts, input.settleWidgetId);
    if (input.name !== "settle")
      return yield { type: "error", message: `不认识的操作：${input.name}` };
    const s = await this.db.select().from(sessions).where(eq(sessions.id, input.sessionId)).get();
    if (!s) return yield { type: "error", message: "会话不存在" };
    if (s.archivedFrom) return yield { type: "error", message: "存档会话不能结算" };
    if (s.parentId) return yield { type: "error", message: "支线不单独结算，在主线里结算" };
    const ready = await this.checkModel();
    if (ready) return yield ready;
    const at = new Date(this.now());
    this.deps.timer?.checkpoint(s.id);
    this.expireContinue(s.id);
    const reason = "你点了「结算」";
    await this.db
      .update(sessions)
      .set({ phase: "settle", updatedAt: at })
      .where(eq(sessions.id, s.id))
      .run();
    const messageId = await this.append(s.id, "user", [
      {
        type: "command",
        name: "settle",
        text: readArrangement(this.deps.database, s.id)
          ? "【结算】已进入结算阶段，按程序提供的收尾数据简报。只有新增可评估内容才调用 settle，不再切换阶段。"
          : "【结算】学生点了「结算」，已经进入结算阶段。按记录总结，有新增可评估内容才调用 settle。",
      },
      ...(await this.timeParts(s.id)),
    ]);
    if (s.phase === "diagnose") {
      const events: SessionEvent[] = [];
      await prepareScopePlan(
        {
          database: this.deps.database,
          sessionId: s.id,
          messageId,
          now: () => this.now(),
          emit: (ev) => events.push(ev),
        },
        true,
      );
      yield* events;
    }
    if (s.phase !== "settle" || !readArrangement(this.deps.database, s.id))
      await this.db
        .insert(sessionPhases)
        .values({ id: newId(this.now()), sessionId: s.id, phase: "settle", messageId, reason, at })
        .run();
    this.deps.timer?.locationChanged(s.id);
    yield { type: "phase", phase: "settle", reason };
    yield* this.run(s.id, opts);
  }

  /**
   * 「整理到笔记」：按笔记库里的规范起草（规划写哪几篇 → 写出来），进度显示成工具调用那样的行，
   * 最后给一张笔记草稿控件。存档会话也能整理（只读的是对话，不是笔记）。不进模型的对话上下文。
   */
  private async *noteCommand(
    sessionId: string,
    opts: RunOptions,
    settleWidgetId?: string,
  ): AsyncGenerator<SessionEvent> {
    const s = await this.db.select().from(sessions).where(eq(sessions.id, sessionId)).get();
    if (!s) return yield { type: "error", message: "会话不存在" };
    if (s.parentId) return yield { type: "error", message: "支线不单独整理，在主线里整理" };
    if (settleWidgetId) {
      const cards = await listWidgets(this.deps.database, sessionId);
      if (!cards.some((w) => w.id === settleWidgetId && w.kind === "settle"))
        return yield { type: "error", message: "找不到这张结算卡" };
      if (cards.some((w) => w.kind === "note" && w.payload.settleWidgetId === settleWidgetId))
        return yield { type: "done", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
    }
    let root: string;
    try {
      root = writableVault(this.deps.database);
    } catch (err) {
      return yield { type: "error", message: noteErrorText(err) };
    }
    const slots = await this.deps.settings.get<SlotConfig>("models.slots", {});
    const ref = slots.notes ?? slots.main;
    if (!ref || !this.deps.models.getModel(ref))
      return yield {
        type: "error",
        message: "还没选笔记整理模型（也没有主模型）。去「设置 → 模型」选一个。",
      };
    // 起草要一两分钟：进度先攒着，边等边推出去
    const steps: SessionEvent[] = [];
    let result: {
      notes?: NoteDraft[];
      missed?: { path: string; reason: string }[];
      error?: Error;
    } | null = null;
    draftNotes({
      ...(this.deps.filesDir ? { filesDir: this.deps.filesDir } : {}),
      ...(this.deps.renderFigure ? { renderFigure: this.deps.renderFigure } : {}),
      database: this.deps.database,
      models: this.deps.models,
      ref,
      slot: slots.notes ? "notes" : "main",
      root,
      sessionId,
      widgetsOf: (id) => listWidgets(this.deps.database, id),
      now: this.now(),
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(this.deps.retryDelayMs !== undefined ? { retryDelayMs: this.deps.retryDelayMs } : {}),
      step: (id, summary, status) =>
        steps.push({ type: "tool", id, name: "notes", summary, status }),
      progress: (progress) => steps.push({ type: "note_progress", progress }),
    }).then(
      (r) => {
        result = r;
      },
      (error: Error) => {
        result = { error };
      },
    );
    while (!result || steps.length) {
      while (steps.length) yield steps.shift() as SessionEvent;
      if (!result) await new Promise((r) => setTimeout(r, 100));
    }
    const {
      notes,
      missed = [],
      error,
    } = result as {
      notes?: NoteDraft[];
      missed?: { path: string; reason: string }[];
      error?: Error;
    };
    if (error || !notes)
      return yield { type: "error", message: error ? noteErrorText(error) : "没整理出来" };
    const pending = missed.length
      ? `还有 ${missed.length} 篇待处理：${missed.map((m) => `${m.path.replace(/\.md$/, "")}（${m.reason}）`).join("、")}。`
      : "";
    if (!notes.length) return yield { type: "error", message: pending || "没整理出来" };
    const messageId = await this.append(sessionId, "assistant", [
      {
        type: "text",
        text: `整理好了 ${notes.length} 篇笔记草稿，看过再写进笔记库：${notes.map((n) => n.path.replace(/\.md$/, "")).join("、")}。${pending ? `\n\n${pending}` : ""}`,
      },
    ]);
    const widget = await createWidget(
      this.deps.database,
      {
        sessionId,
        messageId,
        kind: "note",
        questionId: null,
        payload: { stem: s.title, notes, ...(settleWidgetId ? { settleWidgetId } : {}) },
      },
      this.now(),
    );
    yield { type: "widget", widget };
    yield { type: "done", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  }

  /**
   * 笔记草稿上的操作：换位置（只有新建的能换）、放弃 / 恢复、写入笔记库。
   * 写入后给模型留一句话（下一回合知道笔记已经写了）。
   */
  async noteAction(
    widgetId: string,
    a: { action: "move" | "discard" | "restore" | "write"; from?: string; to?: string },
  ): Promise<WidgetView> {
    const r = await this.db.select().from(widgets).where(eq(widgets.id, widgetId)).get();
    if (r?.kind !== "note") throw new Error("找不到这份笔记草稿");
    const w = toView(r);
    const notes = w.payload.notes ?? [];
    const st = w.state?.note ?? {};
    if (st.writtenAt) throw new Error("这份草稿已经写进笔记库了");
    const root = writableVault(this.deps.database);
    let payload = w.payload;
    let state: WidgetState = w.state ?? {};
    if (a.action === "move") {
      const i = notes.findIndex((n) => n.path === a.from);
      const n = notes[i];
      if (!n) throw new Error("草稿里没有这篇");
      if (n.action !== "create") throw new Error("修改已有笔记的草稿不能换位置");
      const to = cleanNotePath(a.to ?? "");
      if (!NOTE_SUBJECTS.includes(to.split("/")[0] ?? ""))
        throw new Error(`要放在 ${NOTE_SUBJECTS.join(" / ")} 这几个文件夹下面`);
      if (notes.some((x, k) => k !== i && x.path === to))
        throw new Error("草稿里已经有一篇在这个位置");
      if (existsSync(notePath(root, to))) throw new Error("那里已经有一篇笔记了，换个名字");
      payload = { ...payload, notes: notes.map((x, k) => (k === i ? { ...x, path: to } : x)) };
    } else if (a.action === "discard" || a.action === "restore") {
      state = { ...state, note: { ...st, discarded: a.action === "discard" } };
    } else {
      if (st.discarded) throw new Error("这份草稿已经放弃了");
      const results = writeNotes(
        root,
        this.deps.filesDir ? join(this.deps.filesDir, "note-backups") : null,
        notes,
        this.now(),
        this.deps.filesDir,
      );
      // 全写成了才算定稿；有没写成的（Obsidian 里改过）留着能再试
      const allOk = results.every((x) => x.ok);
      state = {
        ...state,
        note: {
          ...st,
          // 上次已经写成的也留着（重试只写剩下的）
          written: [...(st.written ?? []).filter((x) => x.ok), ...results],
          ...(allOk ? { writtenAt: this.now() } : {}),
        },
      };
      const ok = results.filter((x) => x.ok).map((x) => x.path);
      if (ok.length)
        await this.append(r.sessionId, "user", [
          {
            type: "command",
            name: "notes-written",
            text: `【整理到笔记】已经写进笔记库：${ok.join("、")}。`,
          },
        ]);
      // 写成了的那几篇下次不再写（不会重复覆盖）
      if (!allOk) payload = { ...payload, notes: notes.filter((n) => !ok.includes(n.path)) };
    }
    const done = !!state.note?.writtenAt;
    await this.db
      .update(widgets)
      .set({
        payload,
        state,
        ...(done ? { status: "answered" as const, answeredAt: new Date(this.now()) } : {}),
      })
      .where(eq(widgets.id, widgetId))
      .run();
    return { ...w, payload, state, ...(done ? { status: "answered" as const } : {}) };
  }

  /** 学生在结算表里改了评估：按真实数据重算拾星，存下改过的评估（关掉再打开还在）。 */
  async previewSettle(widgetId: string, results: unknown) {
    const { w, s, items } = await this.settleWidget(widgetId);
    const res = checkResults(items, results);
    const preview = previewSettlement(
      this.deps.database,
      { id: s.id, title: s.title },
      items,
      res,
      w.payload.settle?.coversUpTo ?? this.now(),
      this.now(),
    );
    const st = w.state?.settle;
    const saved = runSync(
      this.deps.database.sqlite,
      this.db
        .update(widgets)
        .set({ state: { ...w.state, settle: { ai: st?.ai ?? res, results: res, preview } } })
        .where(and(eq(widgets.id, widgetId), eq(widgets.status, "open"))),
    );
    if (!saved.changes) throw new Error("这张结算表已经确认过了");
    return preview;
  }

  /** 确认结算：写进结算记录（替换这个会话的旧结算），拾星按它重算；留一句话给模型下一回合看到。 */
  async confirmSettle(widgetId: string, results: unknown): Promise<WidgetView> {
    const { w, s, items } = await this.settleWidget(widgetId);
    const res = checkResults(items, results);
    const coversUpTo = w.payload.settle?.coversUpTo ?? this.now();
    const preview = previewSettlement(
      this.deps.database,
      { id: s.id, title: s.title },
      items,
      res,
      coversUpTo,
      this.now(),
    );
    const ai = w.state?.settle?.ai ?? res;
    const { sqlite } = this.deps.database;
    return atomic(sqlite, () => {
      const state = { ...w.state, settle: { ai, results: res, preview, settledAt: this.now() } };
      const saved = runSync(
        sqlite,
        this.db
          .update(widgets)
          .set({ state, status: "answered", answeredAt: new Date(this.now()) })
          .where(and(eq(widgets.id, widgetId), eq(widgets.status, "open"))),
      );
      if (!saved.changes) throw new Error("这张结算表已经确认过了");
      const changed = saveSettlement(this.deps.database, {
        sessionId: s.id,
        title: s.title,
        subject: s.subject,
        items,
        results: res,
        ai,
        summary: w.payload.stem,
        coversUpTo,
        now: this.now(),
      });
      const diffs = items
        .map((it, i) => (res[i] !== ai[i] ? `${it.name}：${ai[i]} → ${res[i]}` : ""))
        .filter(Boolean);
      const seq = Number(
        sqlite
          .prepare("SELECT coalesce(max(seq),-1)+1 n FROM messages WHERE session_id=?")
          .get(s.id)?.n,
      );
      runSync(
        sqlite,
        this.messageInsert(s.id, seq, s.phase, "user", [
          {
            type: "command",
            name: "settled",
            text: `【结算】学生确认了结算，拾星 ${preview.before} → ${preview.after}。${changed ? `学生改了评估：${diffs.join("；")}。以学生为准。` : ""}`,
          },
        ]),
      );
      return { ...w, state, status: "answered" as const };
    });
  }

  private async settleWidget(widgetId: string) {
    const r = await this.db.select().from(widgets).where(eq(widgets.id, widgetId)).get();
    if (r?.kind !== "settle") throw new Error("找不到这张结算表");
    const w = toView(r);
    if (w.status !== "open") throw new Error("这张结算表已经确认过了");
    const s = await this.db.select().from(sessions).where(eq(sessions.id, r.sessionId)).get();
    if (!s) throw new Error("会话不存在");
    if (s.archivedFrom) throw new Error("存档会话只读");
    return { w, s, items: w.payload.settle?.items ?? [] };
  }

  private async settledOf(sessionId: string) {
    const r = await this.db
      .select({ at: settlements.settledAt, covers: settlements.coversUpTo })
      .from(settlements)
      .where(eq(settlements.sessionId, sessionId))
      .orderBy(desc(settlements.settledAt))
      .get();
    return r ? { at: r.at.getTime(), coversUpTo: r.covers.getTime() } : null;
  }

  /** 会话页要的全部：消息（按块）、控件、计划图、当前阶段。 */
  async getSession(sessionId: string, includeDirect = false): Promise<SessionView | null> {
    const s = await this.db.select().from(sessions).where(eq(sessions.id, sessionId)).get();
    if (!s || s.archivedFrom === DELETED_SESSION) return null;
    const rows = await this.db
      .select()
      .from(messages)
      .where(eq(messages.sessionId, sessionId))
      .orderBy(asc(messages.seq))
      .all();
    const interrupted = this.interruption(s, rows);
    return {
      ...(interrupted ? { interrupted } : {}),
      id: s.id,
      title: s.title,
      subject: s.subject,
      setup: setupForControls(s.setup),
      setupV2:
        supportsArrangement(this.deps.database, sessionId) && s.setup?.version === 2
          ? s.setup
          : normalizeStudySetup(
              s.setup,
              plainText(rows.find((r) => r.role === "user")?.parts ?? []),
              !!this.deps.database.sqlite
                .prepare("SELECT 1 FROM widgets WHERE session_id=? AND kind='grading' LIMIT 1")
                .get(sessionId),
            ),
      phase: s.phase,
      readOnly: !!s.archivedFrom,
      parentId: s.parentId,
      quote: s.branchQuote,
      settled: await this.settledOf(s.id),
      ...(s.phase === "settle" && !s.parentId && !s.archivedFrom
        ? { closing: studySummary(this.deps.database, s.id) }
        : {}),
      branches: s.parentId
        ? []
        : (
            await this.db
              .select()
              .from(sessions)
              .where(eq(sessions.parentId, s.id))
              .orderBy(asc(sessions.createdAt))
              .all()
          )
            .filter((b) => b.archivedFrom !== DELETED_SESSION)
            .map((b) => ({
              id: b.id,
              title: b.title,
              quote: b.branchQuote ?? "",
              fromMessageId: b.branchFromMessageId,
              mergedAt: b.mergedAt?.getTime() ?? null,
              updatedAt: b.updatedAt.getTime(),
            })),
      messages: rows.map((r) => ({
        id: r.id,
        seq: r.seq,
        role: r.role,
        parts: r.parts.flatMap((p): SessionMessageView["parts"] =>
          p.type === "provider_message" || p.type === "time"
            ? []
            : p.type === "tool_call"
              ? [
                  {
                    ...p,
                    summary: this.summary({
                      type: "toolCall",
                      id: p.id,
                      name: p.name,
                      arguments: (p.input ?? {}) as ToolCall["arguments"],
                    }),
                  },
                ]
              : [p],
        ),
        phase: r.phase,
        createdAt: r.createdAt.getTime(),
      })),
      marks:
        s.archivedFrom || s.parentId
          ? []
          : (
              await this.db
                .select()
                .from(sessionMarks)
                .where(eq(sessionMarks.sessionId, sessionId))
                .orderBy(asc(sessionMarks.createdAt), asc(sessionMarks.id))
                .all()
            ).map((mark) => ({ ...mark, createdAt: mark.createdAt.getTime() })),
      widgets: withScopeAuto(
        this.deps.database,
        sessionId,
        await listWidgets(this.deps.database, sessionId, includeDirect),
      ),
      plan: await loadPlan(this.deps.database, sessionId),
    };
  }

  /* ───────── 内部 ───────── */

  private async checkModel(withImages = false): Promise<SessionEvent | null> {
    const ref = (await this.deps.settings.get<SlotConfig>("models.slots", {})).main;
    const model = ref ? this.deps.models.getModel(ref) : undefined;
    if (!model)
      return {
        type: "error",
        message: "还没选主模型。去「设置 → 模型」登录或填 API Key，再选一个主模型。",
      };
    if (withImages && !model.input.includes("image"))
      return {
        type: "error",
        message: `主模型 ${model.name} 不能看图。去「设置 → 模型」换一个能看图的主模型再发照片。`,
      };
    return null;
  }

  private async sessionOfWidget(widgetId: string): Promise<string> {
    const w = await this.db
      .select({ s: widgets.sessionId })
      .from(widgets)
      .where(eq(widgets.id, widgetId))
      .get();
    if (!w) throw new Error("找不到这个控件");
    return w.s;
  }

  /** 跑一回合：模型 → 工具 → 模型 …… 直到不再调工具，或出了控件要等作答。 */
  private async *run(
    sessionId: string,
    opts: RunOptions,
    /** 这一回合要先讲解再出控件的原因（学生答错、点了「第 n 步」……），见 needsExplanation */
    explain?: string,
  ): AsyncGenerator<SessionEvent> {
    const ref = (await this.deps.settings.get<SlotConfig>("models.slots", {})).main;
    if (!ref) return;
    const maxSteps = this.deps.maxSteps ?? 12;
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const pending: SessionEvent[] = [];
    const isBranch = !!(
      await this.db
        .select({ p: sessions.parentId })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .get()
    )?.p;

    const latestInput = await this.db
      .select({ seq: messages.seq, parts: messages.parts })
      .from(messages)
      .where(and(eq(messages.sessionId, sessionId), eq(messages.role, "user")))
      .orderBy(desc(messages.seq))
      .get();
    const turnStart = latestInput?.seq ?? -1;
    const drawRequested = latestInput
      ? plainText(latestInput.parts).startsWith(DRAW_REQUEST)
      : false;
    const current = await this.db
      .select({
        id: messages.id,
        role: messages.role,
        parts: messages.parts,
        phase: messages.phase,
      })
      .from(messages)
      .where(and(eq(messages.sessionId, sessionId), gt(messages.seq, turnStart)))
      .orderBy(asc(messages.seq))
      .all();
    const currentParts = current.flatMap((row) => row.parts);
    let figureCount = currentParts.filter((part) => part.type === "figure").length;
    let drawRetried =
      !!latestInput?.parts.some((part) => part.type === "command" && part.name === DRAW_RETRY) ||
      currentParts.some(
        (part) => part.type === "tool_result" && part.isError && part.output === HOLD_DRAW,
      );
    const needsFigure = () => drawRequested && !figureCount && !drawRetried;
    let brief: string | undefined;
    let initialParts = turnStart === 0 ? latestInput?.parts : undefined;
    const opening = () => (initialParts ??= openingParts(this.deps.database, sessionId));
    const openMessages = current.length ? this.waitingMessages(sessionId, true) : new Set<string>();
    const setup = current.length ? scopeSession(this.deps.database, sessionId).setup : undefined;
    const turn = new ToolTurn(current, openMessages, setup?.version === 2 ? setup.mode : undefined);
    // 直接恢复也可能绕过 prepareResume。上次已出卡时，连首次重试请求也省去。
    if (current.some((row) => openMessages.has(row.id))) {
      yield { type: "done", usage };
      return;
    }
    // 无安排的旧流程允许不切阶段直接讲。改设置只替换设置行，保留原来的学习任务。
    const inputText = plainText(latestInput?.parts ?? []);
    const directLesson =
      !!latestInput?.parts.some((p) => p.type === "answer") ||
      /^(?:请|帮我|给我)?(?:讲|解释|对比|演示|为什么)/.test(
        inputText.startsWith("【设置】") ? this.opening(sessionId) : inputText,
      );
    const allowNotes = notesAllowed(
      this.deps.database,
      sessionId,
      this.deps.models.notesRestricted,
    );
    const root = allowNotes ? readableVault(this.deps.database) : undefined;
    const notes = root ? new NoteTurn(this.deps.database, sessionId, root, turnStart) : undefined;
    const permissions = () =>
      studyPermissions(this.deps.database, sessionId, this.tools, {
        branch: isBranch,
        manualDraw: drawRequested,
        directLesson,
        firstTurn: turnStart === 0,
        selected: turn.selected || turn.hasCandidates,
        allowNotes,
      });
    const needsControl = (a: Arrangement, phase: Phase | null) =>
      a?.confirmed &&
      !a.paused &&
      phase !== "settle" &&
      a.active &&
      !a.done.includes(a.active) &&
      !((a.mode === "explain" || a.mode === "paper-review") && a.selected === "intro") &&
      !this.deps.database.sqlite
        .prepare(
          "SELECT 1 FROM widgets WHERE session_id=? AND status='open' AND (question_id IS NOT NULL OR kind IN ('confirm','arrangement','scope','settle')) AND (payload->>'$.arrangementId' IS NULL OR payload->>'$.arrangementId'=?) LIMIT 1",
        )
        .get(sessionId, a.id);
    const continueCard = (messageId: string, arrangementId?: string) =>
      createWidget(
        this.deps.database,
        {
          sessionId,
          messageId,
          kind: "confirm",
          questionId: null,
          payload: {
            stem: "接着学",
            continueStudy: true,
            ...(arrangementId ? { arrangementId } : {}),
            options: [{ key: "A", text: "继续" }],
          },
        },
        this.now(),
      );
    // 同一学生回合里有出题失败，才在耗尽工具或重复失败时接管。重试也读已存的返回。
    let rejectedQuestion = currentParts.some(
      (p) => p.type === "tool_result" && p.isError && p.name && questionCalls.has(p.name),
    );
    const afterRejection = async (messageId?: string) => {
      if (!messageId || !rejectedQuestion || isBranch) return;
      const { flow, state, phase } = permissions();
      const a = state?.a;
      if (a) {
        if (
          !needsControl(a, phase) ||
          !tasksFor(this.deps.database, a.id).some(
            (t) => t.unitId === a.active && t.resumeMessageId,
          )
        )
          return;
      } else if (!flow?.canAsk || !flow.lessonId || this.waitingMessages(sessionId, true).size)
        return;
      return continueCard(messageId, a?.id);
    };
    if (turn.stalled) {
      const card = await afterRejection(current.findLast((r) => r.role === "assistant")?.id);
      if (card) {
        yield { type: "widget", widget: card };
        yield { type: "done", usage };
      } else yield { type: "error", message: REPEATED_FAILURE };
      return;
    }
    let retryOverflow = false;
    // 一个学生回合可能包含多次工具往返。摘要服务故障时下回合再试。
    let deferSummary = false;
    // 连接断开后已经静默重发了几次（每次模型请求单独计）
    let drops = 0;
    // 这一回合正文写了多少字、退回过几次没讲解就出的控件
    let wrote = 0;
    let holds = 0;
    let why = explain;
    // 中断后重试同一学生回合，已触发过的补请求不再重复。
    let nudged = currentParts.some((p) => p.type === "provider_message" && p.studyNudge);
    let remind = false;
    let lastLesson = false;
    let progress: ArrangementProgress | undefined;
    for (let step = 0; step < maxSteps; step++) {
      let context: Context;
      let request: PreparedContext["request"];
      let delivery: ReturnType<NoteTurn["forUnit"]> | undefined;
      let windowBudget = 0;
      const { phase, flow, state, load, tools } = permissions();
      const planning =
        !isBranch && state && !state.a && tools.some((t) => t.name === "propose_study");
      if (!planning) progress = undefined;
      else if (!progress) {
        progress = { startedAt: Date.now(), stage: "scope", points: 0, units: 0, retry: false };
        // 用途未定时可能是交卷，等命中学习主题或实际生成安排再显示。
        if (load.mode) yield { type: "arrangement_progress", progress };
      }
      try {
        if (
          !isBranch &&
          (turnStart === 0 ||
            (state && !state.a && latestInput?.parts.some((p) => p.type === "answer"))) &&
          latestInput &&
          (!phase || phase === "plan" || phase === "diagnose" || phase === "practice") &&
          !flow?.planned &&
          !state?.a
        ) {
          brief ??= await studyBrief(
            this.deps.database,
            sessionId,
            opening(),
            this.now(),
            this.deps.filesDir,
            !!state,
            allowNotes,
            !!notes?.strict,
          );
        } else brief = "";
        // 只缩短首请求展示的工具列表。补查仍按当前权限和原有的重复读取规则执行。
        const offered =
          state && load.mode === "learn" && !state.a
            ? learnTools(
                tools,
                brief,
                step === 0 && turnStart === 0 && !current.length ? latestInput?.parts : undefined,
              )
            : tools;
        const prepared: PreparedContext = yield* this.modelContext(
          sessionId,
          ref,
          lastLesson
            ? []
            : offered.filter(
                (t) =>
                  !turn.skipRead(t.name, !isBranch && choosingQuestion(t.name, phase, load.mode)),
              ),
          load,
          usage,
          opts,
          retryOverflow ? "force" : deferSummary ? "defer" : "auto",
          turnStart,
          remind,
          turn.remindLesson ? proceed : "",
        );
        opts.signal?.throwIfAborted();
        context = prepared.context;
        request = prepared.request;
        deferSummary = prepared.deferSummary;
        const model = this.deps.models.getModel(ref);
        if (notes && model) windowBudget = materialBudget(model, context, prepared.prior);
        const user = context.messages.findLast((m) => m.role === "user");
        if (user?.role === "user" && !isBranch) {
          let extra = "";
          if (brief) {
            delivery = notes?.opening(brief, windowBudget);
            brief = delivery?.text ?? brief;
            extra = `【开场资料，仅作参考】${brief}`;
          } else if (notes && state?.a && (phase === "teach" || phase === "practice")) {
            delivery = notes.forUnit(state.a, load.subject ?? "", windowBudget);
            extra = delivery.text;
          }
          // 摘要完成后再附到当轮用户材料，避免进入摘要、系统前缀或持久消息。
          if (extra) {
            extra += "\n\n";
            user.content =
              typeof user.content === "string"
                ? extra + user.content
                : [{ type: "text", text: extra }, ...user.content];
            windowBudget = Math.max(0, windowBudget - noteTokens(extra));
          }
        }
      } catch (err) {
        return yield {
          type: "error",
          message: opts.signal?.aborted ? "已停止" : (err as Error).message,
        };
      }
      if (progress) {
        const groups = brief ? JSON.parse(brief).按考纲分组 : undefined;
        const points = Array.isArray(groups) ? groups.flat().length : 0;
        const retry = progress.retry || progress.stage === "check" || drops > 0 || retryOverflow;
        const stage = points || progress.stage !== "scope" ? "plan" : "scope";
        if (
          (load.mode || stage === "plan") &&
          (progress.stage !== stage || retry !== progress.retry || progress.units)
        ) {
          progress = { ...progress, points, stage, retry, units: 0 };
          yield { type: "arrangement_progress", progress };
        }
      }
      remind = false;
      let final: AssistantMessage | undefined;
      let failed = false;
      let streamed = false;
      let overflow = false;
      let dropped = false;
      // 同一条模型消息也可能是「文字 → 图 → 文字」，等图落库后再推出后半段。
      let afterDraw = false;
      let streamedText = 0;
      const deferred: Extract<SessionEvent, { type: "text" }>[] = [];
      const asked = Date.now();
      for await (const ev of this.deps.models.stream(ref, context, {
        slot: "main",
        purpose: isBranch ? "branch" : "session",
        sessionId,
        ...(progress ? { countItems: { tool: "propose_study", field: "units" } } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
        onMessage: (m) => {
          final = m;
        },
        onToolCallStart: (name) => {
          afterDraw ||= !name || name === DRAW_FIGURE;
        },
        toolStarts: true,
      })) {
        if (ev.type === "tool_start") {
          // 参数要整段写完才有东西显示，先说在做什么。安排卡有自己的进度
          if (ev.name && !progress) yield { type: "working", tool: ev.name, startedAt: asked };
        } else if (ev.type === "tool_items") {
          if (progress) {
            const stage = ev.complete ? "check" : "plan";
            if (stage !== progress.stage || progress.units !== ev.count) {
              progress = { ...progress, stage, units: ev.count };
              yield { type: "arrangement_progress", progress };
            }
          }
        } else if (ev.type === "text" || ev.type === "thinking") {
          streamed ||= ev.delta.length > 0;
          if (ev.type === "text") {
            if (afterDraw) {
              deferred.push(ev);
              continue;
            }
            streamedText += ev.delta.length;
          }
          yield ev;
        } else if (ev.type === "error") {
          if (
            ev.contextOverflow &&
            !streamed &&
            !retryOverflow &&
            !opts.signal?.aborted &&
            context.messages.length > 1
          ) {
            overflow = true;
          } else if (
            // 连接中途断了、这次请求还一个字没出：多半是复用了对方已关掉的空闲连接，悄悄重发。
            // 已经出过字的不重发（界面上会重复），交给「重试」按钮；学生点了停止也不重发。
            !streamed &&
            !opts.signal?.aborted &&
            drops < MAX_DROP_RETRIES &&
            isConnectionDrop(ev.message)
          ) {
            dropped = true;
          } else {
            yield* deferred.splice(0);
            yield ev;
            failed = true;
          }
        }
      }
      // 兼容接口的实际上限可能更低。只重试被拒绝的模型请求，已完成的工具不重跑。
      if (overflow) {
        retryOverflow = true;
        step--;
        continue;
      }
      if (dropped) {
        drops++;
        await wait(this.deps.retryDelayMs ?? 800, opts.signal);
        step--;
        continue;
      }
      drops = 0;
      retryOverflow = false;
      if (!final || final.stopReason === "error" || final.stopReason === "aborted") {
        yield* deferred;
        // 出错或中断：已经生成的文字照样存下来，但不放回上下文（没有原始消息），免得半句话干扰模型
        const text =
          final?.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("") ?? "";
        if (text) await this.append(sessionId, "assistant", [{ type: "text", text }]);
        if (!failed) yield { type: "error", message: "模型没有返回" };
        return;
      }
      usage.input += final.usage.input;
      usage.output += final.usage.output;
      usage.cacheRead += final.usage.cacheRead;
      usage.cacheWrite += final.usage.cacheWrite;

      const calls = final.content.filter((c): c is ToolCall => c.type === "toolCall");
      const parts: MessagePart[] = [];
      for (const c of final.content) {
        if (c.type === "thinking" && c.thinking)
          parts.push({ type: "reasoning", text: c.thinking });
        else if (c.type === "text" && c.text) {
          parts.push({ type: "text", text: c.text });
          if (!parts.some((p) => p.type === "tool_call" && ASK_TOOLS.has(p.name)))
            wrote += c.text.replace(/\s/g, "").length;
        } else if (c.type === "toolCall")
          parts.push({ type: "tool_call", id: c.id, name: c.name, input: c.arguments });
      }
      markTeaching(flow, parts);
      turn.beginReply(parts);
      const a = state?.a;
      const missingControl =
        !calls.length &&
        !needsFigure() &&
        final.stopReason === "stop" &&
        !isBranch &&
        a &&
        needsControl(a, phase);
      parts.push({
        type: "provider_message",
        message: final,
        request,
        ...(delivery?.receipt ? { noteReceipt: delivery.receipt } : {}),
        ...(missingControl && !nudged ? { studyNudge: true } : {}),
      });
      const messageId = await this.append(sessionId, "assistant", parts, {
        model: `${ref.provider}/${ref.model}`,
        inputTokens: final.usage.input,
        outputTokens: final.usage.output,
      });
      if (
        !isBranch &&
        a?.confirmed &&
        !a.paused &&
        a.active &&
        (phase === "teach" || phase === "review") &&
        teachingBeforeCard(parts).visible &&
        !calls.some((c) => c.name === "log_paper")
      ) {
        updateTask(this.deps.database, a, (t) => {
          t.resumeMessageId = messageId;
          t.teachingIds = [...(t.teachingIds ?? []), messageId];
          t.taught = [...new Set([...(t.taught ?? []), ...teachingBeforeCard(parts).taught])];
        });
      }
      if (
        !isBranch &&
        (phase === "review" || (phase === "teach" && !flow)) &&
        teachingBeforeCard(parts).visible &&
        !calls.some((c) => c.name === "log_paper")
      ) {
        const reviewed = markReviewed(
          this.deps.database,
          reviewTarget(this.deps.database, sessionId),
        );
        if (reviewed) yield { type: "widget", widget: reviewed, update: true };
      }
      if (!calls.length) {
        yield* deferred;
        if (!needsFigure()) {
          if (!missingControl) {
            const card = await afterRejection(messageId);
            if (card) yield { type: "widget", widget: card };
            break;
          }
          if (!nudged) {
            nudged = true;
            remind = true;
            if (step === maxSteps - 1) step--;
            continue;
          }
          const widget = await continueCard(messageId, a.id);
          yield { type: "widget", widget };
          break;
        }
        drawRetried = true;
        await this.append(sessionId, "user", [
          { type: "command", name: DRAW_RETRY, text: DRAW_REMINDER },
        ]);
        if (step === maxSteps - 1) step--;
        continue;
      }

      // 范围标记、计划与阶段有读写依赖。同批涉及这些工具时按调用顺序执行。
      const ctx: ToolContext = {
        database: this.deps.database,
        sessionId,
        messageId,
        now: this.now,
        emit: (e) => pending.push(e),
        allowNotes,
        ...(brief ? { studyBrief: brief } : {}),
        ...(this.deps.filesDir ? { filesDir: this.deps.filesDir } : {}),
        figureCount: () => figureCount,
        stepGuard: turn.stepGuard,
        ...(turn.exercise ? { exercise: turn.exercise } : {}),
      };
      // 答错后模型常把讲解只写进思考（学生看不到）就直接出「看懂了吗」。正文没讲解时把控件退回去，
      // 让它先写讲解再出；同批的其他工具（记错因等）照常执行。测底只记结论不讲解（H10），不退回。
      const graded =
        tools.some((t) => t.name === "grade_answer") &&
        calls.find((c) => c.name === "grade_answer" && NOT_RIGHT.has(String(c.arguments?.result)));
      if (graded) why ??= "你刚判了他没做对";
      const hold = new Set(
        why && phase !== "diagnose" && wrote < MIN_EXPLAIN && holds < MAX_HOLDS
          ? calls.filter((c) => ASK_TOOLS.has(c.name)).map((c) => c.id)
          : [],
      );
      if (hold.size) holds++;
      // 两次权限取交集。新阶段新增的工具要等下一次模型请求，旧阶段的权限即时失效。
      const drawings = new Map<string, ToolResult>();
      const holdForFigure = new Set<string>();
      const shown = calls.filter((c) => !hold.has(c.id) && c.name !== DRAW_FIGURE);
      for (const c of shown)
        yield { type: "tool", id: c.id, name: c.name, summary: this.summary(c), status: "running" };
      let interruptedPaper = false;
      let noteCalls = calls.filter((c) => isNoteTool(c.name)).length;
      const execute = async (c: ToolCall): Promise<ToolResult> => {
        if (lastLesson) return { output: proceed };
        if (interruptedPaper) return { isError: true, output: "批改表已保存，先恢复讲评安排。" };
        // 拒绝会早于工具执行，先把本段用时计入试排。
        if (state?.afterProbe && (c.name === "set_phase" || c.name === "settle"))
          this.deps.timer?.checkpoint(sessionId);
        const live = permissions();
        const denied = settlementDenial(live.state, c.name, c.arguments);
        if (denied) return { isError: true, output: denied };
        if (!tools.some((t) => t.name === c.name) || !live.tools.some((t) => t.name === c.name)) {
          const options = live.tools.map((t) => t.name).join("、");
          const next = options ? `当前可用：${options}` : "按当前安排简报结果。";
          const lessonHint =
            c.name === "next_question" && learningSelectionDenial(live.flow, !!live.state);
          const hint =
            lessonHint ||
            (c.name === "next_question" && live.load.beforeExplanation
              ? "先在正文讲清原题，再用 ask_question 出一道同考法检查题。"
              : live.load.pointLookupMiss &&
                  ["find_points", "exam_focus", "mark_taught", "next_question"].includes(c.name)
                ? "原题已查，没有匹配细点。按原题讲解，需要检查时自编题并省略 pointIds。"
                : c.name === "find_points" && live.load.knownPoints
                  ? "沿用当前单元已有的细点。"
                  : "");
          return {
            isError: true,
            output: `【不允许】${isBranch ? "支线追问" : (live.phase ?? "开场")} 本次不能调用 ${c.name}。${hint}${next}`,
          };
        }
        if (needsFigure() && (ASK_TOOLS.has(c.name) || c.name === "settle")) {
          holdForFigure.add(c.id);
          return { output: HOLD_DRAW, isError: true };
        }
        if (hold.has(c.id)) return { output: holdNote(why as string, c.name), isError: true };
        const schema = live.tools.find((t) => t.name === c.name);
        if (!schema || c.argumentsError)
          return { isError: true, output: "【参数错误】参数期望合法 JSON 对象，实际无法解析。" };
        const checked =
          c.name === "propose_study" && live.load.mode === "learn"
            ? checkLearnProposal(
                schema,
                c.arguments,
                ctx.studyBrief ?? "",
                opening(),
                turnStart === 0,
              )
            : checkInput(schema, c.arguments);
        if (checked.error) {
          const reason =
            live.flow &&
            c.name === "ask_question" &&
            learningPointDenial(live.flow, c.name, c.arguments?.pointIds);
          return reason ? { isError: true, output: reason } : checked.error;
        }
        const call = { ...c, arguments: checked.args };
        const saved = turn.before(c, live.phase);
        if (saved) return saved;
        // 同一批里 set_phase 可能已改变阶段，按执行时状态判断。
        const choosing = !isBranch && choosingQuestion(c.name, live.phase, live.load.mode);
        if (notes && isNoteTool(c.name)) {
          const noteBudget = Math.max(
            0,
            Math.min(1200, Math.floor(Math.min(windowBudget, notes.remaining) / noteCalls--)),
          );
          notes.remaining -= noteBudget;
          windowBudget -= noteBudget;
          const result = await turn.query(c, choosing, () =>
            this.exec({ ...ctx, noteBudget, strictNote: notes.strict ?? false }, call),
          );
          const refund = noteBudget - noteTokens(result.output);
          notes.remaining += refund;
          windowBudget += refund;
          return result;
        }
        return turn.query(c, choosing, () => this.exec(ctx, call));
      };
      const results = await runBatch(
        calls,
        async (c) => {
          const result = await execute(c);
          if (c.name === "log_paper" && result.isError && pendingPaper(ctx.database, sessionId))
            interruptedPaper = true;
          if (result.figure) {
            figureCount++;
            drawings.set(c.id, result);
          }
          return result;
        },
        (c, result) => {
          const output = outputText(result.output);
          turn.record(c.name, c.arguments, output, !!result.isError, result.terminal);
          const count = result.isError ? turn.failureCount(c.name) : 0;
          if (count)
            this.deps.onToolFailure?.({
              tool: c.name,
              phase: phase ?? "",
              status: String(c.arguments?.status ?? ""),
              output,
              count,
            });
        },
      );
      if (holdForFigure.size) drawRetried = true;
      const withDrawings = drawings.size
        ? parts.flatMap((part): MessagePart[] => {
            const figure = part.type === "tool_call" ? drawings.get(part.id)?.figure : undefined;
            return figure ? [part, figure] : [part];
          })
        : parts;
      if (withDrawings.length !== parts.length)
        await this.db
          .update(messages)
          .set({ parts: withDrawings })
          .where(eq(messages.id, messageId))
          .run();
      for (const [i, c] of calls.entries()) {
        if (!questionCalls.has(c.name)) continue;
        if (results[i]?.isError) rejectedQuestion = true;
        else if (flow && results[i]?.terminal) markCheckedPoints(ctx, c.name, c.arguments);
      }
      // 在向客户端交付完成事件前保存配对返回，断开后可从工具结果继续。
      await this.append(
        sessionId,
        "tool",
        calls.map((c, i) => ({
          type: "tool_result",
          id: c.id,
          name: c.name,
          output: outputText(results[i]?.output ?? ""),
          ...(root && isNoteTool(c.name) ? { noteVault: hashText(root) } : {}),
          ...(results[i]?.isError ? { isError: true } : {}),
        })),
      );
      if (calls.some((c) => isNoteTool(c.name))) notes?.refresh(this.deps.database, sessionId);
      for (const [i, c] of calls.entries())
        if (shown.includes(c)) {
          const note = allowNotes ? noteTrace(c.name, c.arguments, results[i]) : undefined;
          yield {
            ...(note ? { note } : {}),
            type: "tool",
            id: c.id,
            name: c.name,
            summary: this.summary(c),
            status: results[i]?.isError ? "error" : "done",
          };
        }
      if (withDrawings.length === parts.length) yield* deferred;
      else
        for (const part of withDrawings) {
          if (part.type === "figure") yield { ...part, messageId };
          if (part.type === "text") {
            const rest = part.text.slice(streamedText);
            streamedText = Math.max(0, streamedText - part.text.length);
            if (rest) yield { type: "text", delta: rest };
          }
        }
      while (pending.length) yield pending.shift() as SessionEvent;
      if (results.some((r) => r.terminal)) break;
      if (interruptedPaper) {
        yield { type: "error", message: "批改表已保存，重试可继续生成讲评安排。" };
        return;
      }
      if (turn.stalled || (step === maxSteps - 1 && !holdForFigure.size)) {
        const card = await afterRejection(messageId);
        if (card) {
          yield { type: "widget", widget: card };
          break;
        }
      }
      if (turn.stalled) {
        yield { type: "error", message: REPEATED_FAILURE };
        return;
      }
      // 最后只再给一次无工具讲解机会，即使供应商忽略工具列表也有界。
      if (step === maxSteps - 1 && turn.continueLesson) {
        if (!lastLesson) {
          lastLesson = true;
          step--;
          continue;
        }
        break;
      }
      if (step === maxSteps - 1 && holdForFigure.size) step--;
      if (step === maxSteps - 1)
        yield { type: "error", message: "这一回合调用工具太多次，先停下了。再发一句话可以继续。" };
    }
    await this.db
      .update(sessions)
      .set({ updatedAt: new Date(this.now()) })
      .where(eq(sessions.id, sessionId))
      .run();
    yield { type: "done", usage };
  }

  private summary(c: ToolCall) {
    // LearnHarness 导入的旧会话：kaoyan_ 前缀的工具按同名的新工具写摘要，其余旧工具用中文说明
    const legacy = LEGACY_TOOL_SUMMARY[c.name] ?? c.name;
    // 旧的 plan_init 参数是 mermaid 文本，和现在的不一样
    if (
      c.name === "plan_init" &&
      c.arguments &&
      typeof c.arguments === "object" &&
      "mermaid" in c.arguments
    )
      return legacy;
    const t = this.byName.get(c.name) ?? this.byName.get(c.name.replace(/^kaoyan_/, ""));
    try {
      const text = t ? t.summary(c.arguments as never) : "";
      return text && !text.includes("undefined") ? text : legacy;
    } catch {
      return legacy;
    }
  }

  private async exec(ctx: ToolContext, c: ToolCall): Promise<ToolResult> {
    const t = this.byName.get(c.name);
    if (!t) return { output: `没有这个工具：${c.name}`, isError: true };
    if (c.argumentsError)
      return {
        output: "【参数错误】参数期望合法 JSON 对象，实际无法解析。",
        isError: true,
      };
    const checked = checkInput(t, c.arguments);
    if (checked.error) return checked.error;
    try {
      if (
        this.deps.timer &&
        ["next_probe", "open_question", "ask_question", "open_probe"].includes(c.name) &&
        scopeSession(ctx.database, ctx.sessionId).phase === "diagnose"
      )
        this.deps.timer.checkpoint(ctx.sessionId);
      const timed =
        this.deps.timer &&
        ["plan_update", "set_phase", "propose_study", "log_paper", "settle"].includes(c.name) &&
        supportsArrangement(ctx.database, ctx.sessionId);
      if (timed) this.deps.timer?.checkpoint(ctx.sessionId);
      const result = await t.run(ctx, checked.args);
      if (timed) this.deps.timer?.locationChanged(ctx.sessionId);
      return result;
    } catch (err) {
      // 仅转交业务校验给出的中文反馈，驱动错误、SQL 和 JS 异常不进入模型历史。
      const detail =
        err instanceof Error &&
        err.constructor === Error &&
        !("code" in err) &&
        /[一-龥]/.test(err.message) &&
        !/SQLITE|failed query|syntax error|TypeError|ReferenceError/i.test(err.message) &&
        !err.cause
          ? err.message
          : "执行失败，请核对输入或按现有材料继续。";
      if (detail !== (err as Error)?.message) console.error(`工具 ${c.name} 执行失败`, err);
      return { output: (c.name === "propose_study" ? "【参数错误】" : "") + detail, isError: true };
    }
  }

  private expireContinue(id: string) {
    this.deps.database.sqlite
      .prepare(
        "UPDATE widgets SET status='expired' WHERE session_id=? AND kind='confirm' AND status='open' AND payload->>'$.continueStudy'=1",
      )
      .run(id);
  }

  private async systemPrompt(sessionId: string, load: LoadContext, turnStart: number) {
    const s = await this.db.select().from(sessions).where(eq(sessions.id, sessionId)).get();
    const enabled = supportsArrangement(this.deps.database, sessionId);
    const arrangement = enabled ? readArrangement(this.deps.database, sessionId) : null;
    // 暂存原题和已经接回的讲评题仍在历史中，不能让模型等学生去答不可操作的题。
    const open = this.deps.database.sqlite
      .prepare(`SELECT count(*) AS n FROM widgets WHERE session_id=? AND status='open' AND kind!='grading'
        AND (payload->>'$.arrangementId' IS NULL OR payload->>'$.arrangementId'=?)`)
      .get(sessionId, arrangement?.paused ? null : (arrangement?.id ?? null)) as { n: number };
    const overrides = await this.deps.settings.get<Record<string, string>>("prompts.overrides", {});
    const controls = setupForControls(s?.setup);
    // 若旧控件不能表达所选模式或自定义时长，提示词保留完整设置。
    const setup =
      s?.setup?.version === 2 &&
      ((s.setup.mode && !controls?.kind) || s.setup.minutes !== controls?.minutes)
        ? s.setup
        : controls;
    const closing =
      s?.phase === "settle" && arrangement
        ? studySummary(this.deps.database, sessionId)
        : undefined;
    const grading =
      arrangement?.gradingId && !arrangement.paused
        ? await getWidget(this.deps.database, arrangement.gradingId)
        : undefined;
    const plan = await loadPlan(this.deps.database, sessionId);
    const current = plan?.nodes.find((n) => n.status === "doing");
    const gap =
      !s?.parentId && studyLoad(load).lesson
        ? branchGapHint(
            this.deps.database,
            sessionId,
            turnStart,
            plan && current ? `${plan.id}:${current.id}` : undefined,
          )
        : "";
    return buildSystemPrompt(
      {
        load,
        gap,
        phase: s?.phase ?? null,
        subject: s?.subject ?? null,
        setup: enabled ? (s?.setup ?? null) : setup,
        ...(enabled
          ? {
              gradingOnly: !!load.gradingOnly,
              arrangement:
                arrangement?.confirmed && !arrangement.paused
                  ? (closing
                      ? closingInstructions(closing) +
                        (arrangement.previousId ? "提醒可接回原进度。" : "")
                      : arrangementSummary(arrangement, grading)) +
                    (grading && (arrangement.selected === "intro" || s?.phase === "settle")
                      ? paperResult(grading)
                      : "")
                  : s?.setup?.version === 2 && s.setup.mode === "paper-review"
                    ? "待批改，尚未出表。"
                    : "等待提交学习安排。",
            }
          : {}),
        learning: learningSetup(s?.setup),
        plan,
        today: localDay(new Date(this.now())),
        examDate: (await this.deps.settings.get<string>(SCORE_SETTING_KEYS.examDate)) ?? null,
        openWidgets: open.n,
        branch: s?.parentId ? await this.branchContext(s.parentId, s) : null,
        catalog:
          s?.phase === "settle" && !s.parentId && (!closing || closing.kind === "assessment")
            ? leafCatalog(this.deps.database, s.subject).text
            : null,
      },
      overrides,
    );
  }

  /** 支线的上下文：选中的那段、它出自的那条回复、主线最近的几轮对话（节选，控制长度） */
  private async branchContext(
    parentId: string,
    s: { branchQuote: string | null; branchFromMessageId: string | null },
  ) {
    const parent = await this.db.select().from(sessions).where(eq(sessions.id, parentId)).get();
    const rows = await this.db
      .select()
      .from(messages)
      .where(eq(messages.sessionId, parentId))
      .orderBy(asc(messages.seq))
      .all();
    const src = s.branchFromMessageId
      ? rows.find((r) => r.id === s.branchFromMessageId)
      : undefined;
    const lines: string[] = [];
    let budget = 4000;
    for (const r of [...rows].reverse()) {
      if (r.role !== "user" && r.role !== "assistant") continue;
      const t = plainText(r.parts);
      if (!t) continue;
      const line = `${r.role === "user" ? "学生" : "夕星"}：${clip(t.replace(/\s+/g, " "), 400)}`;
      if (line.length > budget) break;
      budget -= line.length;
      lines.unshift(line);
      if (lines.length >= 10) break;
    }
    return {
      quote: s.branchQuote ?? "",
      source: src ? clip(plainText(src.parts), 3000) || null : null,
      parentTitle: parent?.title ?? "",
      recent: lines.join("\n"),
    };
  }

  private async *modelContext(
    sessionId: string,
    ref: ModelRef,
    tools: Tool[],
    load: LoadContext,
    usage: TokenUsage,
    opts: RunOptions,
    policy: "force" | "auto" | "defer",
    turnStart: number,
    nudged: boolean,
    reminder: string,
  ): AsyncGenerator<SessionEvent, PreparedContext> {
    const model = this.deps.models.getModel(ref);
    if (!model) throw new Error("找不到主模型");
    const session = await this.db.select().from(sessions).where(eq(sessions.id, sessionId)).get();
    if (!session || session.archivedFrom) throw new Error("会话不可用");
    const systemPrompt =
      (await this.systemPrompt(sessionId, load, turnStart)) +
      (load.allowNotes === false ? "\n本轮不用笔记，不查阅或引用笔记，按其他现有材料继续。" : "") +
      (nudged
        ? "\n上段已展示，不要复述。按流程用 plan_update 推进后接着讲或收尾。还需作答就发正式题或有判断价值的小步，别为补控件凑题。"
        : "") +
      (reminder ? `\n${reminder}` : "");
    const allowNotes = load.allowNotes !== false;
    const summary = session.summary;
    const history = await this.history(
      sessionId,
      summary ? session.summaryUpTo : null,
      turnStart,
      allowNotes,
    );
    let prior = this.previousPrefix(history, session, ref, allowNotes);
    const force = policy === "force";
    const cut = contextPlan(model, systemPrompt, tools, history, summary, force, prior);
    const context: Context = { systemPrompt, tools, messages: contextMessages(summary, history) };
    let summaryUpTo = session.summaryUpTo;
    let temporary = false;
    let deferSummary = policy === "defer";
    if (cut !== 0) {
      const progress = {
        type: "tool",
        id: newId(this.now()),
        name: "compact_history",
        summary: "整理早期会话",
      } as const;
      const upTo = deferSummary ? undefined : history[cut - 1]?.seq;
      let compact: Awaited<ReturnType<typeof summarize>> | undefined;
      if (upTo !== undefined) {
        yield { ...progress, status: "running" };
        try {
          compact = await summarize(
            this.deps.models,
            ref,
            sessionId,
            model,
            summary,
            history.slice(0, cut),
            opts.signal,
            usage,
          );
        } catch {
          opts.signal?.throwIfAborted();
        }
      }
      if (compact && upTo !== undefined) {
        const text = compact.partial
          ? `${compact.summary}\n\n${await this.compactionFacts(sessionId)}`
          : compact.summary;
        const messages = contextMessages(text, history.slice(cut));
        // 摘要替换了历史，不能沿用前一请求的用量，也不应吞掉并发更新错误。
        if (fitsWindow(model, { ...context, messages })) {
          opts.signal?.throwIfAborted();
          const saved = this.deps.database.sqlite
            .prepare(
              `UPDATE sessions SET summary = ?, summary_up_to = ?
             WHERE id = ? AND archived_from IS NULL AND summary_up_to IS ? AND updated_at = ?`,
            )
            .run(text, upTo, sessionId, session.summaryUpTo, session.updatedAt.getTime());
          if (!saved.changes) throw new Error("整理期间会话已变动，请重试");
          context.messages = messages;
          summaryUpTo = upTo;
          prior = null;
        }
      }
      deferSummary = summaryUpTo === session.summaryUpTo;
      if (deferSummary && (force || !fitsWindow(model, context, prior))) {
        context.messages = recentContext(
          model,
          context,
          history,
          await this.compactionFacts(sessionId),
          force,
        );
        prior = null;
        temporary = true;
      }
      opts.signal?.throwIfAborted();
      if (upTo !== undefined) yield { ...progress, status: "done" };
    }
    return {
      context,
      prior,
      deferSummary,
      request: temporary ? null : { ...estimatePrefix(context), summaryUpTo, allowNotes },
    };
  }

  private previousPrefix(
    history: HistoryEntry[],
    session: { id: string; summaryUpTo: number | null },
    ref: ModelRef,
    allowNotes: boolean,
  ): Prefix | null {
    const last = history.findLast((e) => e.message.role === "assistant");
    const stamp = last?.request;
    if (stamp && stamp.summaryUpTo === session.summaryUpTo && stamp.allowNotes === allowNotes)
      return stamp;
    if (
      stamp === undefined &&
      session.summaryUpTo === null &&
      allowNotes &&
      last?.message.role === "assistant"
    ) {
      // 升级前已卡住的会话没有请求前缀记录。只能匹配最后一次成功的同一主线/支线
      // 请求，不能把随后失败的摘要、整理笔记或其他槽位的用量当作基线。
      const row = this.deps.database.sqlite
        .prepare(`
        SELECT provider,model,context_tokens,output_tokens,breakdown
        FROM model_usage WHERE session_id=? AND purpose IN ('session','branch') AND ok=1
        ORDER BY at DESC,rowid DESC LIMIT 1`)
        .get(session.id);
      const u = last.message.usage;
      if (
        row &&
        u &&
        row.provider === ref.provider &&
        row.model === ref.model &&
        row.context_tokens === u.input + u.cacheRead + u.cacheWrite &&
        row.output_tokens === u.output &&
        typeof row.breakdown === "string"
      ) {
        try {
          return JSON.parse(row.breakdown);
        } catch {
          /* 旧明细损坏则整估。 */
        }
      }
    }
    return null;
  }

  /** 只从结构化状态补事实，不复制工具参数、笔记、题面或整段作答。 */
  private async compactionFacts(sessionId: string) {
    const plan = await loadPlan(this.deps.database, sessionId);
    const db = this.deps.database.sqlite;
    const open = db
      .prepare(`SELECT id,kind,question_id FROM widgets
      WHERE session_id=? AND status='open' ORDER BY created_at DESC LIMIT 12`)
      .all(sessionId);
    const answers = db
      .prepare(`SELECT question_id,result FROM answer_events
      WHERE session_id=? ORDER BY at DESC LIMIT 6`)
      .all(sessionId);
    return [
      "早期记录不完整。以下为整理时的状态，最新进度以当前指令和后续对话为准。",
      ...(plan?.nodes ?? [])
        .sort((a, b) => Number(b.status === "doing") - Number(a.status === "doing"))
        .slice(0, 12)
        .map((n) => `计划节点 ${n.id} ${n.status} ${clip(n.label, 60)}`),
      ...open.map((w) => `未关闭控件 ${w.id} ${w.kind} ${w.question_id ?? ""}`),
      ...answers.map((a) => `最近作答 ${a.question_id} ${a.result}`),
    ].join("\n");
  }

  /** 已有消息还原成模型上下文。助手消息用存下来的原始消息；出错没存原始消息的跳过。 */
  private async history(
    sessionId: string,
    after: number | null,
    turnStart: number,
    allowNotes: boolean,
  ): Promise<HistoryEntry[]> {
    const rows = await this.db
      .select()
      .from(messages)
      .where(and(eq(messages.sessionId, sessionId), gt(messages.seq, after ?? -1)))
      .orderBy(asc(messages.seq))
      .all();
    const out: HistoryEntry[] = [];
    const files = new Set(
      rows.flatMap((r) => r.parts.flatMap((p) => (p.type === "file" ? [p.name] : []))),
    );
    let lastAssistantHadRaw = false;
    for (const r of rows) {
      const push = (
        message: Message,
        captions?: ReadonlyMap<string, string>,
        request?: HistoryEntry["request"],
      ) => out.push({ seq: r.seq, message, request, ...(captions ? { captions } : {}) });
      const t = r.createdAt.getTime();
      if (r.role === "user") {
        // 文本附件：内容直接放进这条消息
        const attached = r.parts.flatMap((p) => {
          if (p.type !== "file") return [];
          const body = readTextFile(this.deps.filesDir, p.path);
          return [`【附件：${p.name}】\n${body ?? "（文件已经找不到了）"}`];
        });
        const visible = r.parts.filter(
          (p) =>
            p.type !== "file" &&
            (allowNotes || p.type !== "command" || p.name !== "notes-written") &&
            !(r.seq < turnStart && p.type === "command" && p.name === DRAW_RETRY),
        );
        const time = r.parts.flatMap((p) => (p.type === "time" ? [p.text] : []));
        const text = [plainText(visible), ...attached].filter(Boolean).join("\n\n");
        const pics = r.parts.flatMap((p) => (p.type === "image" ? [p] : []));
        if (!pics.length) {
          const body = [text, ...time].filter(Boolean).join("\n\n");
          if (body)
            out.push({
              seq: r.seq,
              message: { role: "user", content: body, timestamp: t },
              ...(time.length ? { withoutTime: text || null } : {}),
            });
          continue;
        }
        const content: Exclude<Extract<Message, { role: "user" }>["content"], string> = [];
        if (text) content.push({ type: "text", text });
        for (const p of pics) {
          const data = readImageBase64(this.deps.filesDir, p.path);
          if (data) content.push({ type: "image", data, mimeType: p.mime });
          else content.push({ type: "text", text: "（这里原来有一张图片，文件已经找不到了）" });
        }
        if (time.length)
          out.push({
            seq: r.seq,
            message: {
              role: "user",
              content: [...content, { type: "text", text: time.join("\n\n") }],
              timestamp: t,
            },
            withoutTime: content,
          });
        else push({ role: "user", content, timestamp: t });
      } else if (r.role === "assistant") {
        const raw = r.parts.find((p) => p.type === "provider_message");
        lastAssistantHadRaw = !!raw;
        if (raw?.type !== "provider_message") continue;
        const message = raw.message as AssistantMessage;
        if (!allowNotes && Array.isArray(message.content)) {
          message.content = message.content.flatMap((part): AssistantMessage["content"] => {
            if (part.type !== "toolCall") return [part];
            if (isNoteTool(part.name))
              return [{ ...part, name: "notes_unavailable", arguments: {} }];
            if (part.name === "propose_study" && Array.isArray(part.arguments?.units)) {
              for (const u of part.arguments.units)
                if (u && typeof u === "object" && "materials" in u && Array.isArray(u.materials)) {
                  u.materials = u.materials.filter(
                    (ref: unknown) =>
                      typeof ref === "string" &&
                      (ref === "原话" || /^图片\d+$/.test(ref) || files.has(ref)),
                  );
                }
            }
            return [part];
          });
        }
        if (
          !Array.isArray(message.content) ||
          !message.content.some((c) => c.type === "toolCall" && c.name === DRAW_FIGURE)
        ) {
          push(message, undefined, raw.request);
          continue;
        }
        const captions = new Map<string, string>();
        for (const [i, part] of r.parts.entries()) {
          const next = r.parts[i + 1];
          if (part.type === "tool_call" && part.name === DRAW_FIGURE && next?.type === "figure")
            captions.set(part.id, figureCaption(next.caption));
        }
        if (r.seq > turnStart) push(message, captions, raw.request);
        else {
          const compact = withFigureCaptions(message, captions);
          if (compact) push(compact, undefined, raw.request);
        }
      } else if (r.role === "tool" && lastAssistantHadRaw) {
        for (const p of r.parts)
          if (p.type === "tool_result" && (r.seq > turnStart || p.name !== DRAW_FIGURE)) {
            const hidden = !allowNotes && isNoteTool(p.name);
            const hidePaths =
              !allowNotes &&
              p.name === "propose_study" &&
              p.isError &&
              String(p.output).includes(".md");
            push({
              role: "toolResult",
              toolCallId: p.id,
              toolName: hidden ? "notes_unavailable" : (p.name ?? ""),
              content: [
                {
                  type: "text",
                  text: hidden
                    ? "本轮不用笔记，按现有材料继续。"
                    : hidePaths
                      ? "仅可引用当前允许的材料。"
                      : String(p.output),
                },
              ],
              isError: !!p.isError,
              timestamp: t,
            });
          }
      }
    }
    return out;
  }

  private opening(sessionId: string) {
    const row = this.deps.database.sqlite
      .prepare("SELECT parts FROM messages WHERE session_id=? AND role='user' ORDER BY seq LIMIT 1")
      .get(sessionId);
    return plainText(JSON.parse(String(row?.parts ?? "[]")) as MessagePart[]);
  }

  private async append(
    sessionId: string,
    role: "user" | "assistant" | "tool",
    parts: MessagePart[],
    extra: {
      model?: string;
      inputTokens?: number;
      outputTokens?: number;
      setup?: StudySetup | null | undefined;
      storedSetup?: StudySetupV2;
    } = {},
  ): Promise<string> {
    const row = await this.db
      .select({ seq: max(messages.seq) })
      .from(messages)
      .where(eq(messages.sessionId, sessionId))
      .get();
    const s = await this.db
      .select({ phase: sessions.phase })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .get();
    const id = newId(this.now());
    const insert = this.messageInsert(
      sessionId,
      (row?.seq ?? -1) + 1,
      s?.phase ?? null,
      role,
      parts,
      { ...extra, id },
    );
    if (extra.setup === undefined) await insert.run();
    else
      await this.db.batch([
        insert,
        this.db
          .update(sessions)
          .set({ setup: extra.storedSetup ?? extra.setup })
          .where(eq(sessions.id, sessionId)),
        this.deps.settings.upsert(STUDY_SETUP_KEY, {
          setup: extra.setup && normalizeStudySetup(extra.setup),
        }),
      ]);
    return id;
  }

  /** 计时器附的那一行。随消息存库，历史不变，不影响缓存 */
  private async timeParts(
    sessionId: string,
    durationMs?: number,
    setup?: StudySetup | null,
  ): Promise<MessagePart[]> {
    const text = await this.deps.timer?.note(sessionId, durationMs, setup);
    return text ? [{ type: "time", text }] : [];
  }

  private messageInsert(
    sessionId: string,
    seq: number,
    phase: Phase | null,
    role: "user" | "assistant" | "tool",
    parts: MessagePart[],
    extra: { id?: string; model?: string; inputTokens?: number; outputTokens?: number } = {},
  ) {
    return this.db.insert(messages).values({
      id: extra.id ?? newId(this.now()),
      sessionId,
      seq,
      role,
      parts,
      phase,
      createdAt: new Date(this.now()),
      model: extra.model ?? null,
      inputTokens: extra.inputTokens ?? null,
      outputTokens: extra.outputTokens ?? null,
    });
  }
}
