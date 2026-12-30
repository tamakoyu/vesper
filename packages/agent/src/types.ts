/** 学习会话引擎对外的类型：推给界面的事件、控件、计划图，以及工具的定义方式。 */
import type {
  AnswerResult,
  FigureBlock,
  NoteTrace,
  StudyDepth,
  StudyKind,
  StudyMode,
} from "@vesper/core";
import type { Database, PHASES } from "@vesper/db";
import type { TokenUsage } from "@vesper/models";

export type Phase = (typeof PHASES)[number];

export const PHASE_NAMES: Record<Phase, string> = {
  diagnose: "测底",
  plan: "计划",
  teach: "讲解",
  practice: "练习",
  review: "讲题",
  settle: "结算",
};

/** 等学生作答的题 */
export const WIDGET_ASKS = ["choice", "multi", "blank", "essay"] as const;

export type WidgetKind =
  | "choice"
  | "multi"
  | "blank"
  | "essay"
  | "confirm"
  | "grading"
  | "settle"
  | "note"
  | "arrangement"
  | "scope";

/** 「整理到笔记」的一篇草稿 */
export interface NoteDraft {
  /** 笔记库里的相对路径（带 .md） */
  path: string;
  /** 章节 / 题型 / 速查 / 总览 */
  kind: string;
  /** 一句话：写进去什么 */
  reason: string;
  /** 新建，还是修改已有的 */
  action: "create" | "update";
  /** 按原文顺序。新增的 before 为空，删除的 after 为空。 */
  changes?: { section: string; before: string; after: string }[];
  /** 图名和相对 files/ 的预览路径。 */
  figures?: { name: string; path: string }[];
  /** 写进去的完整内容 */
  content: string;
  /** 修改时起草那一刻原文的指纹：写入前对一下，Obsidian 里改过就不覆盖 */
  originalHash: string | null;
  /** 比原文短了很多之类的提醒 */
  warn: string;
}

/** 结算的评估档：讲解只有前三档（没作答就判断不了熟练） */
export const SETTLE_LEVELS = ["没懂", "勉强", "基本会", "熟练"] as const;
export type SettleLevel = (typeof SETTLE_LEVELS)[number];

/** 结算表的一行：一个计分考点 */
export interface SettleItem {
  /** 计分考点 id，比如「数学/高等数学/多元函数积分学/二重积分的计算」 */
  leaf: string;
  name: string;
  chapter: string;
  subject: string;
  /** 只听了讲解 / 有没逐题记过的练习 */
  kind: "taught" | "practice";
  /** 没逐题记过的练习有几道 */
  n: number;
  /** 这些练习的典型难度档 1–5 */
  level: number;
  /** 一句具体的评价 */
  note: string;
}

export interface SettlePreview {
  /** 拾星总分：现在 / 按这份评估确认之后 */
  before: number;
  after: number;
  /** 每一行带来的变化（和 items 一一对应） */
  deltas: number[];
}

/** 批改表的一行（讲题阶段判完卷） */
export interface GradingRow {
  /** 稳定行号含卷面小问，跨页同一行只记一次。 */
  type?: string;
  diagnosis?: string;
  errorType?: string;
  pointIds?: string[];
  /** 卷面题号 */
  no: string;
  /** 考点，学生看得懂的说法 */
  point: string;
  /** 学生写的答案（照片里认出来的） */
  answer: string;
  /** 正确答案 */
  correct: string;
  /** 一句话：错在哪 / 为什么给这个分 */
  note: string;
  maxScore: number | null;
  questionId: string;
}

export interface GradingRowState {
  result: AnswerResult;
  score: number | null;
  eventId: string;
  /** 已有讲解正文或对应的「你来一步」已通过 */
  explained?: boolean;
  corrected?: boolean;
  /** AI 原来的判分（第一次纠正时记下，改回去时恢复原来的得分） */
  ai?: { result: AnswerResult; score: number | null };
}

/** 界面渲染控件需要的东西。不含标准答案（答案只在服务端判分时用）。 */
export interface WidgetPayload {
  direct?: boolean;
  arrangementVersion?: number;
  probeCap?: number;
  /** 快速查漏按候选题实算。全面摸底和旧存档保留固定单题用时。 */
  probeBudget?: { limit: number | null } & ({ next: number } | { paceFactor: number });
  arrangementId?: string;
  continueStudy?: true;
  priorAttempt?: 1;
  practiceId?: string;
  unitId?: string;
  retest?: true;
  /** 题干（选择 / 填空 / 解答）或问题（确认） */
  stem: string;
  options?: { key: string; text: string }[];
  /** 点选和开场白矛盾时，仅服务端能发起这次选择。 */
  modeChoice?: true;
  /** 讲解后的确认问题可请求画图 */
  explain?: boolean;
  /** 「真题 · 2024 数学一 第 3 题」「AI 出题」这类来源说明 */
  source?: string;
  drill?: { id: string; stage: "probe" | "transfer" };
  adaptation?: { id: string; source: string; change: string };
  /** 旧范围缺省为诊断用途。 */
  purpose?: "learning" | "diagnosis";
  /** 范围的主题 */
  title?: string;
  /** 按考纲补齐的专题名，用于接着上次摸底 */
  topic?: string;
  difficulty?: number;
  /** 讲解中的「你来一步」，作答只保存在控件里。 */
  step?: true;
  /** 出题时的阶段，供测底题数统计。 */
  phase?: Phase | null;
  /** 批改表：每道题一行 */
  rows?: GradingRow[];
  paper?: {
    version: string;
    batches: string[];
    more: boolean;
    arranged: boolean;
    submittedAt: number;
  };
  reviewTarget?: { gradingId: string; nos: string[] };
  /** 结算表 */
  settle?: { evidence?: string[]; items: SettleItem[]; coversUpTo: number; studySeconds?: number };
  /** 笔记草稿 */
  notes?: NoteDraft[];
  /** 从哪张结算卡发起的笔记草稿 */
  settleWidgetId?: string;
  /** 测底范围（思维导图）：按考点分组的细知识点；tool 是别的考点里、这里做题要用到的工具知识点 */
  scope?: ScopeGroup[];
}

/** 测底范围里的一个考点和它下面要看的细知识点 */
export interface ScopeGroup {
  leaf: string;
  name: string;
  /** 是这次主题本身的考点，还是做题要用到的别的考点（工具、前置） */
  role: "core" | "tool";
  points: { id: string; name: string; why?: string }[];
}

/** 测底过程中每个细知识点的结论：会 / 不会 / 做对了更难的题推断会 / 这次不测 */
export type ScopeMark = "known" | "weak" | "inferred" | "skip" | "hinted" | "partial" | "uncertain";

export interface ScopeProgress {
  asked: number;
  answered: number;
  cap: number;
  left: number;
  decided: number;
  total: number;
}

export interface RouteContinuation {
  sessionId: string;
  learned: number;
  mastered: number;
  confirm: string[];
}

export interface ScopeRoute {
  kind: StudyKind;
  depth: StudyDepth;
  minutes: number | null;
  now: string[];
  /** 讲练开始时的批次，手动挪点和撤销时仍可恢复。 */
  frozenNow?: string[];
  timerExtra?: number;
  later: string[];
  pins: Record<string, "now" | "later">;
  /** 开头热身的点：上次学会、隔了一天以上 */
  warmup?: string[];
  /** 读导图时推导。 */
  details?: {
    totalMinutes: number;
    budget: number | null;
    queue: string[];
    done: string[];
    share: number;
    sessionsLeft: number;
    thisMinutes: number;
    laterMinutes: number;
    teachingMinutes: number;
    completed: string[];
    compressible?: string[];
    assumedTime?: true;
    resume?: RouteContinuation;
  };
}

export interface ScopePrior {
  tier: "known" | "weak" | "likely" | "none";
  at?: number;
  why?: string;
  eventId?: string;
  sessionId?: string;
  result?: AnswerResult;
  /** 两道不同题支持同一结论时，改判任一道都需撤回。 */
  supporting?: { eventId: string; result: AnswerResult }[];
}

export interface ScopeReason {
  text: string;
  quote?: string;
  eventId?: string;
  result?: AnswerResult;
  session?: string;
  carried?: true;
  unmeasured?: true;
  automatic?: true;
}

export interface WidgetState {
  tasks?: StudyTaskRecord[];
  arrangement?: import("./study-arrangement.ts").Arrangement;
  draw?: boolean;
  /** 引导练习请求补讲或画图，已经回答但不判分。 */
  stepAction?: "explain" | "draw";
  /** 学生点了「已经会了，下一个」，这道题没作答 */
  skipped?: boolean;
  /** 学生点了「不会」：没作答，直接记成没做出来 */
  unknown?: boolean;
  /** 测底选不会只记录作答。 */
  diagnosticUnknown?: true;
  /** 学生选的选项（选择 / 多选）或确认问题选的那一项 */
  choice?: string[];
  /** 学生写的答案（填空 / 解答） */
  text?: string;
  result?: AnswerResult;
  score?: number | null;
  maxScore?: number | null;
  /** 选择题的正确选项，作答后才给界面 */
  correct?: string[];
  feedback?: string;
  /** 这题实际用时（毫秒） */
  durationMs?: number;
  /** 填空 / 解答交了但模型还没判 */
  pending?: boolean;
  /** 学生纠正过判分 */
  corrected?: boolean;
  /** 按教学标注，学生实际采用的解法；未采用解法独有的方法不算作有证据 */
  route?: { part: string; index: number; signal: string; methods: string[]; skipped: string[] };
  /** 解答题手写 / 拍照作答的图片；选择题白板上写的草稿 */
  images?: { path: string; mime: string }[];
  /** 手写作答的笔迹（ink 表 id） */
  inkId?: string;
  /** 批改表每一行的结果（和 payload.rows 一一对应） */
  rows?: GradingRowState[];
  gradingSummary?: {
    known: number | null;
    unknown: number;
    total: number | null;
    causes: Record<string, number>;
  };
  /** 结算：AI 给的评估、学生改过的评估、预览的分数变化；确认后记下时间和最终分数 */
  settle?: {
    ai: SettleLevel[];
    results: SettleLevel[];
    preview: SettlePreview;
    settledAt?: number;
  };
  /** 测底范围。自动结论随判分写入，读取时按有效作答重建，保留人工修正 */
  scope?: {
    marks: Record<string, ScopeMark>;
    reasons?: Record<string, ScopeReason>;
    auto?: Record<string, AnswerResult>;
    prior?: Record<string, ScopePrior>;
    retest?: string[];
    route?: ScopeRoute;
    progress?: ScopeProgress;
    unmeasured?: Record<string, string>;
    /** H7 前保存的同专题带入记录。 */
    carried?: { sessionId: string; points: string[] };
  };
  /** 笔记草稿：放弃了 / 写进去的结果 */
  note?: {
    discarded?: boolean;
    written?: { path: string; ok: boolean; error?: string }[];
    writtenAt?: number;
  };
}

export interface WidgetView {
  id: string;
  kind: WidgetKind;
  messageId: string;
  questionId: string | null;
  payload: WidgetPayload;
  state: WidgetState | null;
  status: "open" | "answered" | "expired";
  eventId: string | null;
}

export interface PlanView {
  id: string;
  title: string;
  nodes: {
    id: string;
    label: string;
    detail: string | null;
    status: "todo" | "doing" | "done" | "weak";
    pointIds: string[];
    after: string[];
    /** 最近一次改这个节点状态的助手消息（点节点跳到会话里对应的位置） */
    messageId: string | null;
  }[];
}

/** 整理笔记写到哪了：每次推完整状态，漏一次也不影响后面。 */
export interface NoteProgress {
  /** 路径不含 .md，chars 是已经写出来的新内容字数 */
  files: { path: string; status: "todo" | "running" | "done"; chars: number }[];
  /** 刚写完的那一行，Markdown 的列表、表格记号已去掉 */
  line: string;
  /** 有几篇格式不对，正在重写 */
  retry?: true;
}

/** 开场回合的临时快照。知识点数与单元数口径不同，不以两者相除估计百分比。 */
export interface ArrangementProgress {
  startedAt: number;
  stage: "scope" | "plan" | "check";
  points: number;
  units: number;
  retry: boolean;
}

/** 一回合里推给界面的事件 */
export type SessionEvent =
  | { type: "session"; sessionId: string }
  | { type: "study_setup"; sessionId: string }
  | { type: "text"; delta: string }
  | { type: "thinking"; delta: string }
  | (FigureBlock & { messageId: string })
  | {
      type: "tool";
      id: string;
      name: string;
      summary: string;
      status: "running" | "done" | "error";
      note?: NoteTrace;
    }
  | { type: "note_progress"; progress: NoteProgress }
  /** 模型正在写哪个工具的参数（画图、出题……），startedAt 是这次请求发出的时间 */
  | { type: "working"; tool: string; startedAt: number }
  | { type: "arrangement_progress"; progress: ArrangementProgress }
  | { type: "widget"; widget: WidgetView; update?: true }
  | { type: "phase"; phase: Phase; reason: string }
  | { type: "plan"; plan: PlanView }
  | { type: "done"; usage: TokenUsage }
  | { type: "error"; message: string };

/** 工具执行时能用的东西 */
/** 只保存当前回合、当前安排单元的选题结果，断线时可从工具回执恢复。 */
type ExerciseItem = { id: string; 考的点: string[]; 题干: unknown; 类型: string };
export interface ExerciseOffer {
  选题单元?: string;
  主考细点?: string;
  候选题: ExerciseItem[];
  改编素材?: ExerciseItem[];
}

export interface ToolContext {
  exercise?: ExerciseOffer;
  filesDir?: string;
  studyBrief?: string;
  noteBudget?: number;
  strictNote?: boolean | string;
  allowNotes?: boolean;
  database: Database;
  sessionId: string;
  /** 发起这次工具调用的助手消息 */
  messageId: string;
  now: () => number;
  emit: (ev: SessionEvent) => void;
  /** 当前助手回合已经成功画了几张图。 */
  figureCount?: () => number;
  stepGuard?: { warned: boolean };
}

export interface ToolResult {
  /** 交给模型的结果（字符串原样给，对象转成 JSON） */
  output: string | object;
  isError?: boolean;
  /** 出了控件、要等学生作答：这一回合到此结束，不再调用模型 */
  terminal?: boolean;
  figure?: FigureBlock;
}

export interface ToolDef<A = Record<string, unknown>> {
  name: string;
  phase?: Phase;
  description: string;
  /** 参数的 JSON Schema */
  parameters: object;
  /** 界面上那一行「工具调用」的说明，比如「从题库取了一道题 · 2024 数学一 第 3 题」 */
  summary: (args: A) => string;
  run: (ctx: ToolContext, args: A) => Promise<ToolResult>;
}

/** L2 先约定控件与执行记录的数据边界。安排版本用于两端提交时的并发校验。 */
export interface StudyUnit {
  id: string;
  kind: "lesson" | "question" | "correction" | "probe" | "summary";
  goal: string;
  pointIds: string[];
  leaves: string[];
  materials: string[];
  required: string[];
  optional: string[];
  completion: string;
  levels: Record<
    StudyDepth,
    {
      content: string;
      minutes: { teaching: number; guided: number; practice: number; correction: number };
    }
  >;
}

export interface StudyArrangement {
  /** 讲原题时已核对过目录，未匹配到细点。 */
  pointLookupMiss?: boolean;
  initialMinutes?: number;
  version: number;
  mode: StudyMode;
  units: StudyUnit[];
  levels: Record<
    StudyDepth,
    {
      minutes: number;
      now: string[];
      later: string[];
      nowMinutes: number;
      laterMinutes: number;
    }
  >;
  recommended: StudyDepth;
  selected?: StudyDepth;
}

export interface StudyTaskRecord {
  sessionId: string;
  arrangementVersion: number;
  unitId: string;
  status: "todo" | "doing" | "done" | "skipped" | "weak";
  baseSeconds: number;
  estimatedSeconds?: number;
  finishedAt?: number;
  excluded?: "off" | "instant" | "skip";
  overrun?: boolean;
  actualSeconds: number;
  answerIds: string[];
  resumeMessageId?: string;
  taught?: string[];
  teachingIds?: string[];
  responses?: { id: string; recorded?: boolean }[];
  /** 重开跳过的任务时，之前用过的秒数不抵扣这一次。 */
  priorSeconds?: number;
}
