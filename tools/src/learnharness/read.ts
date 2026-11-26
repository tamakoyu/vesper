/**
 * 读 LearnHarness 考研插件的数据目录（只读）。这里只描述用到的字段，其余字段原样留在对象里。
 * 默认位置：~/Library/Application Support/LearnHarness/data/plugins/kaoyan/data/
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_LH_ROOT = join(homedir(), "Library/Application Support/LearnHarness/data");
export const pluginDataDir = (root: string) => join(root, "plugins/kaoyan/data");

export interface LhQuestion {
  id: string;
  subject: string;
  paper: string;
  year: number | null;
  number: string;
  type: string;
  stem: string;
  options: { key: string; text: string }[];
  answer: string;
  analysis: string;
  answerSource?: string;
  analysisSource?: string;
  score: number | null;
  topics: string[];
  material: string;
  materialKey: string;
  part?: string;
  book?: string;
  hasFigure: boolean;
  figureMissing?: boolean;
  images: string[];
  figures?: string[];
  source: string;
  createdAt: string;
}

export interface LhEngUnit {
  id: string;
  paper: string;
  year: number;
  key: string;
  directions: string;
  translation: string;
  bookVocab: unknown[];
}

export interface LhAttempt {
  id: string;
  mode: string;
  subject: string;
  paper: string;
  title: string;
  questionIds: string[];
  minutes: number;
  startedAt: string;
  status: string;
  finishedAt?: string;
  elapsedSec?: number;
  results?: Record<
    string,
    {
      correct?: boolean | null;
      score?: number | null;
      max?: number | null;
      feedback?: string;
      errorType?: string;
      diagnosis?: string;
    }
  >;
  total?: number;
  got?: number;
  unitTimes?: Record<string, number>;
  answers?: Record<string, { choice?: string; text?: string; hasImages?: boolean }>;
  review?: unknown;
}

export interface LhBankLog {
  id: string;
  qid: string;
  at: string;
  correct: boolean | null;
  score: number | null;
  max: number | null;
  source: string;
  chatId: string | null;
  answer: string;
  difficulty?: number | null;
  pointIds?: string[];
  hinted?: boolean;
}

export interface LhQlog {
  id: string;
  at: string;
  chatId: string | null;
  subject: string;
  topic: string;
  question: string;
  difficulty: number;
  result: string;
  q: number;
  note: string;
  src: string;
  pointIds?: string[];
}

export interface LhCard {
  state: string;
  due: string;
  stability: number;
  difficulty: number;
  reps: number;
  lapses: number;
  last: string | null;
  lastRating?: number;
}

export interface LhMistake {
  id: string;
  subject: string;
  topic: string;
  source: string;
  question: string;
  options: { key: string; text: string }[];
  learnerAnswer: string;
  correctAnswer: string;
  errorType: string;
  diagnosis: string;
  images: string[];
  chatId: string | null;
  bankId: string | null;
  card: LhCard | null;
  history: {
    at: string;
    rating?: number;
    correct?: boolean | null;
    answer?: string;
    feedback?: string;
  }[];
  archived: boolean;
  createdAt: string;
  difficulty?: number;
  optionsChecked?: boolean;
  stemChecked?: boolean;
  pointIds?: string[];
}

export interface LhSettlement {
  id: string;
  chatId: string;
  at: string;
  settledAt: string;
  by: string;
  title: string;
  subject: string;
  items: {
    leaf: string;
    kind: string;
    result?: string;
    q: number;
    n?: number;
    level?: number;
    note?: string;
    questions?: { text?: string; q: number; d?: number }[];
  }[];
  summary: string;
  v?: number;
}

export interface LhCoverage {
  pointId: string;
  status: string;
  question: string;
  chatId: string | null;
  bankId?: string;
  at: string;
}

export interface LhVocab {
  id: string;
  word: string;
  phonetic: string;
  pos: string;
  meaning: string;
  otherMeanings: string;
  collocations: string;
  contexts: { sentence: string; source?: string; meaning?: string; at: string }[];
  card: LhCard | null;
  createdAt: string;
}

export interface LhMomo {
  at: string | null;
  checkedAt?: string | null;
  words: {
    s: string;
    first: string | null;
    last: string | null;
    next: string | null;
    resp: string | null;
    n: number;
    stick?: boolean;
  }[];
  progress: unknown;
  error: string;
}

export interface LhReview {
  id?: string;
  chatId?: string;
  createdAt: string;
  subject: string;
  title?: string;
  items?: {
    number: string;
    topic: string;
    correct: boolean;
    score?: number | null;
    fullScore?: number | null;
    mistakeId?: string | null;
    errorType?: string;
    difficulty?: number | null;
  }[];
}

export interface LhSettings {
  vaultPath?: string;
  papersPath?: string;
  examDate?: string;
  vocabTarget?: number;
  momoToken?: string;
  [k: string]: unknown;
}

/** 插件数据目录里的全部内容（缺的文件给空值）。 */
export interface LhData {
  dir: string;
  bank: LhQuestion[];
  engUnits: LhEngUnit[];
  scoreMap: {
    map: Record<string, string[]>;
    points: Record<string, { tested?: string[]; methods?: string[]; empty?: boolean; at?: string }>;
    at: string | null;
  };
  difficulty: { map: Record<string, number>; ver?: Record<string, number>; at: string | null };
  attempts: LhAttempt[];
  bankLog: LhBankLog[];
  qlog: LhQlog[];
  mistakes: LhMistake[];
  reviews: LhReview[];
  settlements: LhSettlement[];
  coverage: LhCoverage[];
  scoreHistory: { vocab: Record<string, number> };
  vocab: LhVocab[];
  momo: LhMomo;
  dailyDone: Record<string, string[]>;
  activity: { at: string; subject: string; minutes: number; kind: string }[];
  exportDrafts: Record<string, unknown>;
  settings: LhSettings;
}

function readStore(dir: string, name: string): { items?: unknown[]; value?: unknown } | null {
  const file = join(dir, `${name}.json`);
  if (!existsSync(file)) return null;
  const data = JSON.parse(readFileSync(file, "utf8"));
  if (data.version > 1) throw new Error(`${name}.json 是更新版本的格式，不认识`);
  return data;
}
const list = <T>(dir: string, name: string): T[] => (readStore(dir, name)?.items as T[]) ?? [];
export const readLhMistakes = (dir: string) => list<LhMistake>(dir, "mistakes");
const value = <T>(dir: string, name: string, defaults: T): T => ({
  ...defaults,
  ...((readStore(dir, name)?.value as object) ?? {}),
});

/** 读插件数据目录。dir 是 `.../plugins/kaoyan/data`。 */
export function readLhData(dir: string): LhData {
  if (!existsSync(join(dir, "bank.json")))
    throw new Error(`${dir} 里没有 bank.json，不像 LearnHarness 考研插件的数据目录`);
  return {
    dir,
    bank: list(dir, "bank"),
    engUnits: list(dir, "engUnits"),
    scoreMap: value(dir, "scoreMap", { map: {}, points: {}, at: null }),
    difficulty: value(dir, "difficulty", { map: {}, at: null }),
    attempts: list(dir, "attempts"),
    bankLog: list(dir, "bankLog"),
    qlog: list(dir, "qlog"),
    mistakes: readLhMistakes(dir),
    reviews: list(dir, "reviews"),
    settlements: list(dir, "settlements"),
    coverage: list(dir, "coverage"),
    scoreHistory: value(dir, "scoreHistory", { vocab: {} }),
    vocab: list(dir, "vocab"),
    momo: value(dir, "momo", { at: null, words: [], progress: null, error: "" }),
    dailyDone: value(dir, "dailyDone", {}),
    activity: list(dir, "activity"),
    exportDrafts: value(dir, "exportDrafts", {}),
    settings: value(dir, "settings", {}),
  };
}

/** ISO 时间 → 毫秒；解析不了返回 0（和插件里 `Date.parse(x) || 0` 的用法一致）。 */
export const ms = (iso: string | null | undefined): number => (iso ? Date.parse(iso) || 0 : 0);
