/**
 * 夕星的 SQLite 表结构（M0 定稿）。说明和迁移对照见 docs/schema.md。
 *
 * 约定
 * - 主键用 TEXT。从 LearnHarness 迁移过来的行沿用原 id，新建的行用 UUIDv7（按时间有序）。
 * - 时间一律存 Unix 毫秒（INTEGER），日期（按天的记录）存 'YYYY-MM-DD' 文本。
 * - 考点 / 细知识点用科目包里的路径 id（如 `数学/高等数学/函数、极限、连续/无穷小与无穷大#等价无穷小替换`），
 *   不建外键：知识点定义在科目包 JSON 里，不在库里。
 * - 迁移来的行带 origin（来源文件）和 origin_id（原 id），唯一索引保证迁移可以重复执行。
 * - 图片等大文件放在数据目录 files/ 下，库里只存相对路径。
 */
import type { FigureBlock, ReviewRecord, SettlementItem, StudySetup } from "@vesper/core";
import { sql } from "drizzle-orm";
import {
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

const id = () => text("id").primaryKey();
const ms = (name: string) => integer(name, { mode: "timestamp_ms" });
const createdAt = () => ms("created_at").notNull().default(sql`(unixepoch('subsec') * 1000)`);
const bool = (name: string) => integer(name, { mode: "boolean" });
const json = <T>(name: string) => text(name, { mode: "json" }).$type<T>();
/** 迁移来源：哪个文件 + 原 id。新数据两列都为空。 */
const origin = () => ({
  origin: text("origin"),
  originId: text("origin_id"),
});

/* ═══════════════════════ 科目与设置 ═══════════════════════ */

/** 用户选的科目。科目本身（考纲、分值框架）在科目包里。 */
export const subjects = sqliteTable("subjects", {
  id: text("id").primaryKey(), // math1 / cs408 / english1 / politics …
  packVersion: text("pack_version").notNull(),
  targetScore: real("target_score"),
  ord: integer("ord").notNull().default(0),
});

/** 键值设置。密钥（ChatGPT 令牌、API Key、墨墨 token）不进库，存系统钥匙串。 */
export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: json<unknown>("value").notNull(),
  updatedAt: ms("updated_at").notNull(),
});

/** 局域网配对设备。库里只留设备令牌的 SHA-256。 */
export const ipadDevices = sqliteTable(
  "ipad_devices",
  {
    id: id(),
    name: text("name").notNull(),
    tokenHash: text("token_hash").notNull(),
    pairedAt: ms("paired_at").notNull(),
    lastSeenAt: ms("last_seen_at").notNull(),
  },
  (t) => [uniqueIndex("ipad_devices_token_hash_idx").on(t.tokenHash)],
);

/* ═══════════════════════ 题库 ═══════════════════════ */

export const QUESTION_SOURCES = ["真题", "习题", "AI 生成", "自编", "会话"] as const;

/**
 * 题目。会话里 AI 出的题、拍照录入的错题也都是一行（source 区分），
 * 这样作答事件和错题永远指向一道题，不用再存「题干快照」。题库页默认只显示真题和习题。
 */
export const questions = sqliteTable(
  "questions",
  {
    id: id(),
    subject: text("subject").notNull(), // 数学 / 408 / 英语 / 政治（大科目，和科目包对应）
    source: text("source", { enum: QUESTION_SOURCES }).notNull(),
    paper: text("paper"), // 「2024 数学一」
    year: integer("year"),
    number: text("number"), // 卷内题号
    part: text("part"), // 英语：完形 / Text 1 …
    book: text("book"), // 习题来自哪本书
    type: text("type").notNull(), // 单选 / 填空 / 解答 / 完形 / 阅读 / 新题型 / 翻译 / 小作文 / 大作文 / 编程
    stem: text("stem").notNull(),
    options: json<{ key: string; text: string }[]>("options"),
    answer: text("answer"),
    analysis: text("analysis"),
    answerSource: text("answer_source"), // 答案出处：官方 / 书 / AI
    analysisSource: text("analysis_source"),
    score: real("score"), // 这道题在卷面上的分值
    materialId: text("material_id").references(() => materials.id),
    materialOrd: integer("material_ord"), // 在同一篇材料里的顺序
    hasFigure: bool("has_figure").notNull().default(false),
    figureMissing: bool("figure_missing").notNull().default(false),
    topics: json<string[]>("topics"), // 原始的 topics 文本，归类前的线索
    pointsEmpty: bool("points_empty").notNull().default(false), // AI 看过、判断没有可归的细知识点（纯计算练习、超纲题）
    sessionId: text("session_id"), // source = AI 生成 / 会话 时，出自哪个会话
    packId: text("pack_id"), // 从哪个题库包导入
    /** 改编题的出处：改编自哪道题（显示用的说法 + 原题 id + 保留的考法和改动），题库包往返保留 */
    adaptedFrom: json<{ source: string; originalId?: string; change?: string }>("adapted_from"),
    createdAt: createdAt(),
    updatedAt: ms("updated_at"),
    ...origin(),
  },
  (t) => [
    index("questions_subject_source").on(t.subject, t.source),
    index("questions_paper").on(t.paper, t.number),
    index("questions_material").on(t.materialId),
    uniqueIndex("questions_origin").on(t.origin, t.originId),
  ],
);

/** 会话和错题本按题目共用的标准答案解析。 */
export const questionSolutions = sqliteTable("question_solutions", {
  questionId: text("question_id")
    .primaryKey()
    .references(() => questions.id, { onDelete: "cascade" }),
  content: json<unknown>("content").notNull(),
  basis: text("basis").notNull(),
  promptVersion: integer("prompt_version").notNull(),
  model: text("model").notNull(),
  createdAt: createdAt(),
});

/** 几道题共用的材料：英语的文章 / 完形原文，408 综合题的公共题干。原 materialKey + engUnits。 */
export const materials = sqliteTable(
  "materials",
  {
    id: id(),
    subject: text("subject").notNull(),
    key: text("key").notNull(), // 原 materialKey，如「2024 英语一 Text 3」
    paper: text("paper"),
    year: integer("year"),
    kind: text("kind").notNull(), // 完形 / 阅读 / 新题型 / 翻译 / 综合题
    body: text("body").notNull(),
    directions: text("directions"),
    translation: text("translation"),
    vocab: json<unknown[]>("vocab"), // 英语：书上的词汇注释
    ...origin(),
  },
  (t) => [uniqueIndex("materials_key").on(t.subject, t.key)],
);

/** 题目图片：整页原图、裁出的插图、选项图。 */
export const questionAssets = sqliteTable(
  "question_assets",
  {
    id: id(),
    questionId: text("question_id")
      .notNull()
      .references(() => questions.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["page", "figure", "option"] }).notNull(),
    path: text("path").notNull(),
    ord: integer("ord").notNull().default(0),
    width: integer("width"),
    height: integer("height"),
  },
  (t) => [index("question_assets_q").on(t.questionId)],
);

/**
 * 题目 → 考点映射（原 scoreMap）。
 * relation = scored：这道题的分算到这个考点；tested：题目实际考到的细知识点。
 */
export const questionPoints = sqliteTable(
  "question_points",
  {
    questionId: text("question_id")
      .notNull()
      .references(() => questions.id, { onDelete: "cascade" }),
    pointId: text("point_id").notNull(),
    relation: text("relation", { enum: ["scored", "tested"] }).notNull(),
    at: ms("at").notNull(),
    by: text("by", { enum: ["ai", "user", "pack"] }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.questionId, t.pointId, t.relation] }),
    index("question_points_point").on(t.pointId),
  ],
);

/**
 * 按小问的重标结果（M3 整库重标，规范见 subject-packs/LABELING.md）。
 * 教学检索优先读这里；计分也读这里（需复核的小问不算，没有重标结果的题沿用 question_points）。
 * status：草稿（模型标注）/ 已复核（人看过，重标不覆盖）/ 需复核（两遍不一致、低把握或要看图）。
 */
export const questionLabels = sqliteTable(
  "question_labels",
  {
    questionId: text("question_id")
      .notNull()
      .references(() => questions.id, { onDelete: "cascade" }),
    part: text("part").notNull(),
    ord: integer("ord").notNull().default(0),
    tested: json<string[]>("tested").notNull(),
    methods: json<string[]>("methods").notNull(),
    pattern: text("pattern"),
    patternId: text("pattern_id"),
    evidence: text("evidence"),
    status: text("status", { enum: ["草稿", "已复核", "需复核"] }).notNull(),
    reason: text("reason"),
    version: integer("version").notNull(),
    model: text("model"),
    at: ms("at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.questionId, t.part] }),
    index("question_labels_pattern").on(t.patternId),
  ],
);

/** 题目上的其他标签：解题方法（原 scoreMap.points[].methods）、母题题型（M5）。 */
export const questionTags = sqliteTable(
  "question_tags",
  {
    questionId: text("question_id")
      .notNull()
      .references(() => questions.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["method", "pattern", "routes"] }).notNull(), // routes：题库外的题由模型解题后记下的解法路线（JSON）
    value: text("value").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.questionId, t.kind, t.value] }),
    index("question_tags_value").on(t.kind, t.value),
  ],
);

/** 难度（原 difficulty.json）。standard 记难度标准的版本，标准改了可以只重评旧版本的题。 */
export const questionDifficulty = sqliteTable("question_difficulty", {
  questionId: text("question_id")
    .primaryKey()
    .references(() => questions.id, { onDelete: "cascade" }),
  level: integer("level").notNull(), // 1–5
  standard: integer("standard").notNull(),
  by: text("by", { enum: ["ai", "user"] }).notNull(),
  at: ms("at").notNull(),
});

/* ═══════════════════════ 作答 ═══════════════════════ */

export const ANSWER_RESULTS = ["correct", "hinted", "partial", "careless", "wrong"] as const;
export const ANSWER_CONTEXTS = [
  "quick", // 快练
  "exam", // 模考
  "drill", // 专项（数学 / 408 / 英语专项页里刷的）
  "session", // 学习会话里的控件或口头题
  "redo", // 错题重做
  "review", // 讲题（拍卷子判卷）
] as const;

/**
 * 统一的作答事件：「做过一道题」只看这张表。
 * 原来的 attempts 作答、bankLog、qlog、错题重做历史都迁到这里。
 */
export const answerEvents = sqliteTable(
  "answer_events",
  {
    id: id(),
    questionId: text("question_id")
      .notNull()
      .references(() => questions.id),
    at: ms("at").notNull(),
    result: text("result", { enum: ANSWER_RESULTS }).notNull(),
    score: real("score"), // 得分 / 满分，按评分细则判的题才有
    maxScore: real("max_score"),
    answerText: text("answer_text"),
    answerChoice: text("answer_choice"), // 选择题选了哪个
    inkId: text("ink_id").references(() => ink.id),
    photoPath: text("photo_path"),
    feedback: text("feedback"), // 判分说明
    context: text("context", { enum: ANSWER_CONTEXTS }).notNull(),
    sourceLabel: text("source_label"), // 来源说明，只用于显示：快练 / 模考 / 教学会话 / 错题重做 …
    setId: text("set_id").references(() => practiceSets.id),
    sessionId: text("session_id").references(() => sessions.id),
    messageId: text("message_id"),
    mistakeId: text("mistake_id"), // context = redo 时指向错题
    durationMs: integer("duration_ms"),
    difficulty: integer("difficulty"), // 作答当时的难度，能力模型用
    pointIds: json<string[]>("point_ids"), // 这次作答实际考到的细知识点（会话里 AI 判的），没有就用题目的
    note: text("note"),
    ...origin(),
  },
  (t) => [
    index("answer_events_q").on(t.questionId, t.at),
    index("answer_events_at").on(t.at),
    index("answer_events_session").on(t.sessionId),
    index("answer_events_set").on(t.setId),
    uniqueIndex("answer_events_origin").on(t.origin, t.originId),
  ],
);

/** 快练 / 模考 / 专项的一组题（原 attempts.json）。 */
export const practiceSets = sqliteTable("practice_sets", {
  id: id(),
  mode: text("mode", {
    enum: ["quick", "exam", "drill", "redo", "weekly", "check", "kickoff"],
  }).notNull(),
  subject: text("subject").notNull(),
  paper: text("paper"),
  title: text("title").notNull(),
  rule: json<unknown>("rule"), // 选题规则：优先没做过 / 上次错 / 某考点 …
  minutes: integer("minutes"), // 限时，0 = 不限时
  inkId: text("ink_id"), // 整套共用的手写板
  status: text("status", { enum: ["doing", "submitted", "abandoned"] }).notNull(),
  startedAt: ms("started_at").notNull(),
  submittedAt: ms("submitted_at"),
  result: json<unknown>("result"), // 交卷结果：总分、得分、用时、英语复盘（错因、讲解、生词、下一篇）……
  ...origin(),
});

export const practiceSetItems = sqliteTable(
  "practice_set_items",
  {
    setId: text("set_id")
      .notNull()
      .references(() => practiceSets.id, { onDelete: "cascade" }),
    ord: integer("ord").notNull(),
    questionId: text("question_id")
      .notNull()
      .references(() => questions.id),
  },
  (t) => [primaryKey({ columns: [t.setId, t.ord] })],
);

/** 手写笔迹：矢量数据 + 提交时渲染的图片（给视觉模型识别）。 */
export const ink = sqliteTable("ink", {
  id: id(),
  strokes: json<unknown>("strokes").notNull(), // [{ points: [x, y, pressure, t][] , width }]
  width: integer("width").notNull(),
  height: integer("height").notNull(),
  imagePath: text("image_path"),
  device: text("device"), // desktop / ipad
  createdAt: createdAt(),
  updatedAt: ms("updated_at"),
});

/* ═══════════════════════ 错题 ═══════════════════════ */

/** 错题：一道题一条，带 FSRS 复习状态。 */
export const mistakes = sqliteTable(
  "mistakes",
  {
    id: id(),
    questionId: text("question_id")
      .notNull()
      .references(() => questions.id),
    firstEventId: text("first_event_id").references(() => answerEvents.id),
    topic: text("topic"), // 错题本里显示的考点名（学习者能看懂的说法）
    learnerAnswer: text("learner_answer"),
    errorType: text("error_type"), // 审题 / 概念 / 计算 / 方法 / 粗心 …
    source: text("source"), // 在哪里记下的：测底 / 学习模式 / 教学会话 / 快练 …
    diagnosis: text("diagnosis"),
    // LearnHarness 的错题可能把题库里的填空题改成选择题作答。
    redoVariant: text("redo_variant", { mode: "json" }).$type<{
      stem: string;
      options: { key: string; text: string }[];
      answer: string;
    }>(),
    // FSRS
    state: text("state", { enum: ["new", "learning", "review", "relearning"] }).notNull(),
    due: ms("due").notNull(),
    stability: real("stability").notNull(),
    fsrsDifficulty: real("fsrs_difficulty").notNull(),
    reps: integer("reps").notNull().default(0),
    lapses: integer("lapses").notNull().default(0),
    lastReview: ms("last_review"),
    lastRating: integer("last_rating"),
    archived: bool("archived").notNull().default(false),
    stemChecked: bool("stem_checked").notNull().default(false),
    optionsChecked: bool("options_checked").notNull().default(false),
    createdAt: createdAt(),
    ...origin(),
  },
  (t) => [
    uniqueIndex("mistakes_question").on(t.questionId),
    index("mistakes_due").on(t.archived, t.due),
    uniqueIndex("mistakes_origin").on(t.origin, t.originId),
  ],
);

/** LearnHarness 独立保存的整张讲题批改表。错题的 FSRS 自评另存 mistake_reviews。 */
export type ImportedReviewItem = ReviewRecord["items"][number] & {
  mistakeId?: string | null;
  errorType?: string;
  questionId?: string | null;
  note?: string;
};
export const importedGradingReports = sqliteTable("imported_grading_reports", {
  id: id(),
  sessionId: text("session_id").references(() => sessions.id, { onDelete: "set null" }),
  title: text("title").notNull(),
  subject: text("subject").notNull(),
  createdAt: createdAt(),
  items: json<ImportedReviewItem[]>("items").notNull(),
});

/** 错题的每次复习：评分 + 指向那次作答事件。 */
export const mistakeReviews = sqliteTable(
  "mistake_reviews",
  {
    id: id(),
    mistakeId: text("mistake_id")
      .notNull()
      .references(() => mistakes.id, { onDelete: "cascade" }),
    eventId: text("event_id").references(() => answerEvents.id),
    rating: integer("rating").notNull(), // FSRS 1–4
    at: ms("at").notNull(),
  },
  (t) => [index("mistake_reviews_m").on(t.mistakeId, t.at)],
);

/* ═══════════════════════ 学习会话 ═══════════════════════ */

export const PHASES = ["diagnose", "plan", "teach", "practice", "review", "settle"] as const;
export const DELETED_SESSION = "deleted";

/**
 * 学习会话。支线追问也是一个会话（parent_id + 分叉的消息 + 选中的那段文字）。
 * 从 LearnHarness 迁来的旧会话 archived_from = 'learnharness'，只读。
 * 已删除的会话清空对话内容并保留 ID，供作答和结算记录引用。
 */
/** 计时器在会话上记的事：加了多少分钟，哪些提醒已经出过 */
export interface SessionTimer {
  /** 到时间后选的「再学多久」，加在学习设置的时间上 */
  extra?: number;
  /** 到过哪个目标（分钟）、已经出过提醒；同一个目标只提醒一次 */
  asked?: number;
  /** 各目标值逐个去重，兼容旧的 asked。 */
  askedTargets?: number[];
  /** 「比预计早学完」出过了 */
  askedEarly?: boolean;
}

export const sessions = sqliteTable(
  "sessions",
  {
    id: id(),
    title: text("title").notNull(),
    subject: text("subject"),
    phase: text("phase", { enum: PHASES }),
    parentId: text("parent_id"),
    branchFromMessageId: text("branch_from_message_id"),
    branchQuote: text("branch_quote"),
    mergedAt: ms("merged_at"), // 支线结论并入主线的时间
    summary: text("summary"), // 长会话压缩后的摘要
    summaryUpTo: integer("summary_up_to"), // 摘要覆盖到第几条消息（seq）
    archivedFrom: text("archived_from"),
    pinned: bool("pinned").notNull().default(false),
    createdAt: createdAt(),
    updatedAt: ms("updated_at").notNull(),
    lastSettledAt: ms("last_settled_at"),
    setup: text("setup", { mode: "json" }).$type<StudySetup>(),
    timer: json<SessionTimer>("timer"),
    ...origin(),
  },
  (t) => [
    index("sessions_updated").on(t.updatedAt),
    index("sessions_parent").on(t.parentId),
    uniqueIndex("sessions_origin").on(t.origin, t.originId),
  ],
);

/** 消息内容按「块」存：文字、图片、工具调用、工具结果、控件引用。 */
export type MessagePart =
  | {
      type: "text";
      text: string;
      /** 服务端记录讲解正文对应的细点，非计分证据。 */
      taught?: string[];
      /** 讲解所属计划节点。多细点单元只有实际检查的点才进 taught。 */
      teachingNodeId?: string;
    }
  | { type: "image"; path: string; mime: string }
  | FigureBlock
  /** 文本附件（txt / md / csv）：交给模型时把内容放进消息 */
  | { type: "file"; path: string; mime: string; name: string }
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | { type: "tool_result"; id: string; name?: string; output: unknown; isError?: boolean }
  /** 学习者在控件里的作答 / 纠正，作为一条用户消息交给模型（界面上显示在控件里，不显示成气泡） */
  | { type: "answer"; widgetId: string; text: string }
  | { type: "widget"; widgetId: string }
  /** 支线追问的结论并入主线：选中的那段 + 支线最后的结论，作为一条用户消息插回主线（不触发回复） */
  | { type: "quote"; branchId: string; quote: string; text: string }
  /** 学生点了界面上的按钮（比如「结算」）：交给模型的一句话，界面上不显示成气泡 */
  | { type: "command"; name: string; text: string }
  /** 计时器附的一行（已学多久、当前点用时），只给模型看（H8） */
  | { type: "time"; text: string }
  | { type: "reasoning"; text: string }
  /** 模型返回的原始消息（含思考签名等），下一轮原样交回同一个提供商；界面不显示 */
  | {
      type: "provider_message";
      message: unknown;
      studyNudge?: true;
      /** 上次请求的前缀估算与回放范围。临时裁剪过的请求不能作为基线。 */
      request?: {
        system: number;
        tools: number;
        summaryUpTo: number | null;
        allowNotes: boolean;
      } | null;
    };

export const messages = sqliteTable(
  "messages",
  {
    id: id(),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    role: text("role", { enum: ["user", "assistant", "tool", "system"] }).notNull(),
    parts: json<MessagePart[]>("parts").notNull(),
    phase: text("phase", { enum: PHASES }),
    model: text("model"),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("messages_seq").on(t.sessionId, t.seq)],
);

/** 学习者从主线回复里划出的原话；消息被重试替换时，旧标注随消息一起删。 */
export const sessionMarks = sqliteTable(
  "session_marks",
  {
    id: id(),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    messageId: text("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["weak", "key"] }).notNull(),
    quote: text("quote").notNull(),
    occurrence: integer("occurrence").notNull(),
    /** 标「薄弱」时正在学的知识点（计划节点的 pointIds），下次先确认这些点 */
    pointIds: json<string[]>("point_ids"),
    createdAt: createdAt(),
  },
  (t) => [index("session_marks_session").on(t.sessionId)],
);

/** 会话里的控件（选择题、解答题、确认问题、批改表、计划图……）和它当前的作答状态。 */
export const widgets = sqliteTable(
  "widgets",
  {
    id: id(),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    messageId: text("message_id").notNull(),
    kind: text("kind", {
      enum: [
        "choice",
        "multi",
        "blank",
        "essay",
        "code",
        "confirm",
        "plan",
        "grading",
        "settle",
        "note",
        "arrangement",
        "scope",
      ],
    }).notNull(),
    questionId: text("question_id").references(() => questions.id),
    payload: json<unknown>("payload").notNull(), // 渲染需要的东西
    state: json<unknown>("state"), // 学习者的作答 / 选择
    status: text("status", { enum: ["open", "answered", "expired"] }).notNull(),
    eventId: text("event_id").references(() => answerEvents.id),
    createdAt: createdAt(),
    answeredAt: ms("answered_at"),
  },
  (t) => [index("widgets_session").on(t.sessionId, t.status)],
);

/** 阶段切换记录（AI 调 set_phase）。 */
/** 会话里真正在学的时间：一段连续计时一行，暂停、换阶段、换计划节点、跨天切段（H8） */
export const studyTime = sqliteTable(
  "study_time",
  {
    id: id(),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    startedAt: ms("started_at").notNull(),
    endedAt: ms("ended_at").notNull(),
    seconds: integer("seconds").notNull(),
    phase: text("phase"),
    /** 这段时间在学的计划节点，用来算每个点实际花多久 */
    nodeId: text("node_id"),
  },
  (t) => [index("study_time_started").on(t.startedAt), index("study_time_session").on(t.sessionId)],
);

export const sessionPhases = sqliteTable(
  "session_phases",
  {
    id: id(),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    phase: text("phase", { enum: PHASES }).notNull(),
    messageId: text("message_id"),
    reason: text("reason"),
    at: ms("at").notNull(),
  },
  (t) => [index("session_phases_s").on(t.sessionId, t.at)],
);

/** 计划图。一个会话可以有多张（重新规划时旧的保留）。 */
export const plans = sqliteTable("plans", {
  id: id(),
  sessionId: text("session_id")
    .notNull()
    .references(() => sessions.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  active: bool("active").notNull().default(true),
  createdAt: createdAt(),
  updatedAt: ms("updated_at").notNull(),
});

export const planNodes = sqliteTable(
  "plan_nodes",
  {
    id: id(),
    planId: text("plan_id")
      .notNull()
      .references(() => plans.id, { onDelete: "cascade" }),
    label: text("label").notNull(),
    detail: text("detail"),
    pointIds: json<string[]>("point_ids"),
    status: text("status", { enum: ["todo", "doing", "done", "weak"] }).notNull(),
    ord: integer("ord").notNull(),
    messageId: text("message_id"), // 点节点跳到会话里的位置
    doneAt: ms("done_at"),
  },
  (t) => [index("plan_nodes_plan").on(t.planId, t.ord)],
);

export const planEdges = sqliteTable(
  "plan_edges",
  {
    planId: text("plan_id")
      .notNull()
      .references(() => plans.id, { onDelete: "cascade" }),
    fromId: text("from_id").notNull(),
    toId: text("to_id").notNull(),
  },
  (t) => [primaryKey({ columns: [t.planId, t.fromId, t.toId] })],
);

/** 会话结算（原 settlements.json）。 */
export const settlements = sqliteTable(
  "settlements",
  {
    id: id(),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id),
    title: text("title"),
    subject: text("subject"),
    by: text("by", { enum: ["ai", "user"] }).notNull(),
    items: json<SettlementItem[]>("items").notNull(),
    summary: text("summary"),
    version: integer("version").notNull().default(2), // 1 = 旧版：练习评估里已经包含那次会话的错题，计分时不再单算那些错题
    coversUpTo: ms("covers_up_to").notNull(), // 结算覆盖到的会话时间（之后有新内容就提示再结算）
    settledAt: ms("settled_at").notNull(),
    ...origin(),
  },
  (t) => [
    index("settlements_session").on(t.sessionId),
    uniqueIndex("settlements_origin").on(t.origin, t.originId),
  ],
);

/** 讲过 / 覆盖过的知识点（原 coverage.json）。 */
export const coverage = sqliteTable(
  "coverage",
  {
    id: id(),
    pointId: text("point_id").notNull(),
    status: text("status").notNull(), // taught / practiced / skipped …
    question: text("question"),
    sessionId: text("session_id").references(() => sessions.id),
    at: ms("at").notNull(),
    ...origin(),
  },
  (t) => [index("coverage_point").on(t.pointId, t.at)],
);

/* ═══════════════════════ 拾星 ═══════════════════════ */

/** 每个考点的能力估计（θ 和不确定度 v）。是缓存：可以从作答事件整表重算。 */
export const ability = sqliteTable("ability", {
  pointId: text("point_id").primaryKey(),
  theta: real("theta").notNull(),
  v: real("v").notNull(),
  events: integer("events").notNull(),
  lastEventAt: ms("last_event_at"),
  updatedAt: ms("updated_at").notNull(),
});

/** 每日分数快照（原 scoreHistory）。scope = total / 某科 / vocab。 */
export const scoreSnapshots = sqliteTable(
  "score_snapshots",
  {
    date: text("date").notNull(),
    scope: text("scope").notNull(),
    value: real("value").notNull(),
    low: real("low"),
    high: real("high"),
  },
  (t) => [primaryKey({ columns: [t.date, t.scope] })],
);

/* ═══════════════════════ 今日 / 时长 ═══════════════════════ */

/** 今日任务里「每日」类任务的勾选（周计划里的任务直接改 Markdown 文件，不进库）。 */
export const dailyDone = sqliteTable(
  "daily_done",
  {
    date: text("date").notNull(),
    taskKey: text("task_key").notNull(),
    at: ms("at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.date, t.taskKey] })],
);

/** 手动补记或外部来源的学习时长（原 activity.json）。会话和刷题的时长从各自的表算，不重复记。 */
export const activity = sqliteTable(
  "activity",
  {
    id: id(),
    at: ms("at").notNull(),
    subject: text("subject").notNull(),
    minutes: integer("minutes").notNull(),
    kind: text("kind").notNull(),
    ...origin(),
  },
  (t) => [index("activity_at").on(t.at)],
);

/* ═══════════════════════ 英语 / 墨墨 ═══════════════════════ */

export const vocab = sqliteTable(
  "vocab",
  {
    id: id(),
    word: text("word").notNull(),
    phonetic: text("phonetic"),
    pos: text("pos"),
    meaning: text("meaning"),
    otherMeanings: text("other_meanings"),
    collocations: text("collocations"),
    contexts:
      json<{ sentence: string; source?: string; meaning?: string; at: string }[]>("contexts"),
    state: text("state", { enum: ["new", "learning", "review", "relearning"] }).notNull(),
    due: ms("due"),
    stability: real("stability"),
    fsrsDifficulty: real("fsrs_difficulty"),
    reps: integer("reps").notNull().default(0),
    lapses: integer("lapses").notNull().default(0),
    lastReview: ms("last_review"),
    lastRating: integer("last_rating"),
    pushedToMomoAt: ms("pushed_to_momo_at"),
    createdAt: createdAt(),
    ...origin(),
  },
  (t) => [uniqueIndex("vocab_word").on(t.word)],
);

/** 墨墨同步下来的单词状态（原 momo.json 的 words）。同步时整表替换。 */
export const momoWords = sqliteTable("momo_words", {
  spelling: text("spelling").primaryKey(),
  firstStudy: ms("first_study"),
  lastStudy: ms("last_study"),
  nextStudy: ms("next_study"),
  lastResponse: text("last_response"),
  studyCount: integer("study_count").notNull(),
  sticky: bool("sticky").notNull().default(false),
});

/* ═══════════════════════ 笔记 ═══════════════════════ */

/**
 * 笔记库文件的元数据，由文件监听维护。全文检索用 FTS5 虚拟表 notes_fts，
 * Drizzle 不支持虚拟表，在迁移 SQL 里手写（见 docs/schema.md）。
 */
export const notes = sqliteTable("notes", {
  path: text("path").primaryKey(), // 相对笔记库根目录
  title: text("title").notNull(),
  mtime: ms("mtime").notNull(),
  size: integer("size").notNull(),
  hash: text("hash").notNull(),
  links: json<string[]>("links"), // [[链接]]，反向链接从这里查
  indexedAt: ms("indexed_at").notNull(),
  ctime: real("ctime"),
  vault: text("vault"),
});

/** 「整理到笔记」的草稿（原 exportDrafts）。确认后写进笔记库文件。 */
export const noteExports = sqliteTable("note_exports", {
  id: id(),
  sessionId: text("session_id").references(() => sessions.id),
  targetPath: text("target_path").notNull(),
  content: text("content").notNull(),
  status: text("status", { enum: ["draft", "written", "discarded"] }).notNull(),
  createdAt: createdAt(),
  writtenAt: ms("written_at"),
});

/* ═══════════════════════ 后台 ═══════════════════════ */

/** 后台任务：归类、评难度、墨墨同步、迁移……可以暂停、恢复。 */
export const jobs = sqliteTable(
  "jobs",
  {
    id: id(),
    kind: text("kind").notNull(),
    status: text("status", {
      enum: ["queued", "running", "paused", "done", "failed", "cancelled"],
    }).notNull(),
    done: integer("done").notNull().default(0),
    total: integer("total"),
    payload: json<unknown>("payload"),
    cursor: json<unknown>("cursor"), // 恢复时从哪里接着做
    error: text("error"),
    createdAt: createdAt(),
    updatedAt: ms("updated_at").notNull(),
  },
  (t) => [index("jobs_status").on(t.status)],
);

/** 模型用量（原 usage.jsonl），设置页里看每个槽位花了多少。 */
export const modelUsage = sqliteTable(
  "model_usage",
  {
    id: id(),
    at: ms("at").notNull(),
    slot: text("slot").notNull(), // main / cheap / vision / notes / unknown
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    inputTokens: integer("input_tokens").notNull(),
    outputTokens: integer("output_tokens").notNull(),
    cachedTokens: integer("cached_tokens"),
    sessionId: text("session_id"),
    jobId: text("job_id"),
    purpose: text("purpose").notNull().default("unknown"),
    cacheWriteTokens: integer("cache_write_tokens"),
    reasoningTokens: integer("reasoning_tokens"),
    contextTokens: integer("context_tokens"),
    contextWindow: integer("context_window"),
    breakdown: json<Record<string, number>>("breakdown"),
    ms: integer("ms"),
    stopReason: text("stop_reason"),
    ok: bool("ok"),
  },
  (t) => [index("model_usage_at").on(t.at), index("model_usage_session_at").on(t.sessionId, t.at)],
);

/** 每次「从 LearnHarness 导入」的记录：读了哪个目录、各表导入多少、跳过多少。 */
export const importRuns = sqliteTable("import_runs", {
  id: id(),
  source: text("source").notNull(),
  path: text("path").notNull(),
  counts:
    json<Record<string, { added: number; updated: number; skipped: number }>>("counts").notNull(),
  startedAt: ms("started_at").notNull(),
  finishedAt: ms("finished_at"),
  error: text("error"),
});

/** 离线学习，一次只能有一个进行中的计时。 */
export const studyLogs = sqliteTable(
  "study_logs",
  {
    id: id(),
    subject: text("subject").notNull(),
    label: text("label").notNull(),
    point: text("point"),
    startedAt: ms("started_at").notNull(),
    endedAt: ms("ended_at"),
    seconds: integer("seconds").notNull().default(0),
    status: text("status", { enum: ["running", "unverified", "verified"] }).notNull(),
    setId: text("set_id").references(() => practiceSets.id),
  },
  (t) => [
    uniqueIndex("study_logs_running").on(t.status).where(sql`${t.status} = 'running'`),
    uniqueIndex("study_logs_set").on(t.setId),
  ],
);

export const weeklyReviews = sqliteTable("weekly_reviews", {
  weekStart: text("week_start").primaryKey(),
  setId: text("set_id")
    .notNull()
    .unique()
    .references(() => practiceSets.id),
  words: json<unknown>("words"),
  applied: json<string[]>("applied"),
  appliedAt: ms("applied_at"),
  createdAt: createdAt(),
});

export const momoDays = sqliteTable("momo_days", {
  date: text("date").primaryKey(),
  finished: integer("finished").notNull(),
  total: integer("total").notNull(),
  seconds: integer("seconds").notNull(),
});
