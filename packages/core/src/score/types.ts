/**
 * 拾星计分引擎的输入。引擎本身不读库：由仓储层（@vesper/db 的 loadScoreInputs）或迁移校验脚本组装好传进来。
 * 字段名尽量沿用插件里的叫法，方便和原算法逐行对照。时间一律是 Unix 毫秒。
 */

/** 题库题（真题 / 习题 / AI 生成 / 自编）。会话里出的题不在这里，走 LooseRecord。 */
export interface BankQuestion {
  id: string;
  subject: string;
  source: string;
  paper: string | null;
  year: number | null;
  number: string | null;
  type: string;
  /** 英语：完形 / Text1–4 / 新题型 / 翻译 / 小作文 / 大作文 */
  part: string | null;
  /** 卷面分值 */
  score: number | null;
  topics: string[];
  stem: string;
  options: { key: string; text: string }[] | null;
  /** 共用材料原文（英语文章），统计真题词频用 */
  material: string | null;
  materialKey: string | null;
}

/** AI 给一道题归的细知识点（原 scoreMap.points）。 */
export interface PointClassification {
  tested?: string[];
  methods?: string[];
  /** AI 看过、判断没有可归的知识点 */
  empty?: boolean;
}

/** 题库题的一次作答（快练、模考、专项、会话里记录的原题、错题重做……）。 */
export interface BankEvent {
  at: number;
  correct: boolean | null;
  score: number | null;
  max: number | null;
  /** 来源说明，只用于显示 */
  source: string;
  /** 所在会话 */
  chatId?: string | null;
  /** 作答时评的难度（1–5），没有就按题目难度 */
  difficulty?: number | null;
  /** 这次作答实际考到的细知识点（会话里记录时 AI 给的） */
  pointIds?: string[] | undefined;
  /** 提示后才做对 */
  hinted?: boolean;
  /** 粗心错（计算失误 / 审题错误）：方法会，按 0.5 计 */
  careless?: boolean;
}

/** 错题（只用到计分相关的字段）。 */
export interface ScoreMistake {
  id: string;
  /** 题库题 id；会话里出的题为空 */
  bankId: string | null;
  subject: string;
  topic: string;
  question: string;
  errorType: string | null;
  createdAt: number;
  difficulty: number | null;
  chatId: string | null;
  source: string;
  pointIds?: string[] | undefined;
  /** 重做记录 */
  history: { at: number; correct?: boolean | null; rating?: number | null }[];
}

/** 会话里逐题记录、但不是题库题的作答（原 qlog）。 */
export interface LooseRecord {
  id: string;
  at: number;
  chatId: string | null;
  subject: string;
  topic: string;
  question: string;
  difficulty: number | null;
  /** 结果折算的得分率：独立做对 1 · 提示后做对 0.6 · 部分对 0.5 · 做错 0 */
  q: number;
  note: string;
  src: string;
  pointIds?: string[] | undefined;
}

/** 讲题批改（拍卷子判卷）里做对的题。做错的已经进了错题本。 */
export interface ReviewRecord {
  id: string;
  chatId: string | null;
  createdAt: number;
  subject: string;
  title: string;
  items: {
    number: string;
    topic: string;
    correct: boolean;
    score?: number | null;
    fullScore?: number | null;
    difficulty?: number | null;
  }[];
}

export interface SettlementItem {
  leaf: string;
  kind: string;
  result?: string;
  q: number;
  n?: number;
  level?: number;
  note?: string;
  questions?: { text?: string; q: number; d?: number }[];
}

/** 会话结算（AI 回看整段对话后给的评估）。 */
export interface ScoreSettlement {
  id: string;
  chatId: string | null;
  /** 结算覆盖到的会话时间 */
  at: number;
  title: string | null;
  by: string;
  /** 结算格式版本：1 = 旧版（练习评估里已经包含那次会话的错题） */
  v: number;
  items: SettlementItem[];
}

/** 墨墨同步下来的一个单词。 */
export interface MomoWord {
  s: string;
  first: number | null;
  last: number | null;
  next: number | null;
  resp: string | null;
  n: number;
}

/** 插件自己的生词本（没接墨墨时用）。 */
export interface LocalVocabWord {
  word: string;
  card: { last: number | null; stability: number | null; reps: number } | null;
}

export interface ScoreInputs {
  bank: BankQuestion[];
  /** 题目 → 考点（AI 归类的计分考点，原 scoreMap.map） */
  aiMap: Record<string, string[]>;
  /** 题目 → 细知识点（原 scoreMap.points） */
  pointMap: Record<string, PointClassification>;
  /** 题目难度 1–5（原 difficulty.json） */
  difficulty: Record<string, number>;
  /** 题库题的作答，按题目 id 分组；Map 的顺序 = 第一次出现的顺序，每组内按时间排好 */
  bankEvents: Map<string, BankEvent[]>;
  mistakes: ScoreMistake[];
  loose: LooseRecord[];
  reviews: ReviewRecord[];
  settlements: ScoreSettlement[];
  momo: { at: number | null; error: string; words: MomoWord[] };
  localVocab: LocalVocabWord[];
  /** 每天的词汇掌握度快照（YYYY-MM-DD → 0–1） */
  vocabHistory: Record<string, number>;
  /** vocab: false 表示用户不用墨墨背单词，英语不计词汇分（默认计） */
  settings: { vocabTarget?: number; examDate?: string; vocab?: boolean };
}
