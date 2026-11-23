/**
 * 词汇分（移植自插件 vocablist.cjs 和 momo.cjs 的计算部分）。
 * 考研词表里的每个词按真题词频固定分四档（核心高频 / 常考 / 偶见 / 大纲其余），四颗词汇星永远都在，越学越亮。
 */
import { WORDLIST } from "@vesper/subject-packs";
import type { BankQuestion, MomoWord } from "./types.ts";

const DAY = 86400000;

export const WORDS: readonly string[] = WORDLIST.words;
const SET = new Set(WORDS);
/** 考研词表里属于初中词汇的部分（time、social、science…）：墨墨的考研词书里一般没有，默认按已掌握计 */
export const BASIC: ReadonlySet<string> = new Set(WORDLIST.basic);
export const BASIC_R = 0.95;

export const BANDS = [
  {
    key: "core",
    name: "核心高频词",
    min: 8,
    weight: 3,
    desc: "在历年英语一真题里出现 8 次以上，阅读、完形、翻译里反复出现，最值得先拿下。",
  },
  {
    key: "common",
    name: "常考词",
    min: 3,
    weight: 2,
    desc: "真题里出现 3–7 次，常考但不算最高频。",
  },
  { key: "rare", name: "偶见词", min: 1, weight: 1.2, desc: "真题里只出现过 1–2 次。" },
  {
    key: "other",
    name: "大纲其余词",
    min: 0,
    weight: 0.6,
    desc: "考研大纲里有、但历年真题原文里还没出现过的词。",
  },
] as const;
export type BandKey = (typeof BANDS)[number]["key"];

const RULES: [string, string][] = [
  ["ies", "y"],
  ["ied", "y"],
  ["ier", "y"],
  ["iest", "y"],
  ["ves", "f"],
  ["ves", "fe"],
  ["es", ""],
  ["s", ""],
  ["ed", ""],
  ["ed", "e"],
  ["d", ""],
  ["ing", ""],
  ["ing", "e"],
  ["er", ""],
  ["er", "e"],
  ["est", ""],
  ["ly", ""],
  ["ily", "y"],
];

/** 把真题里的词形还原到词表里的词（复数、过去式、-ing、比较级、-ly、双写辅音）。不在词表里返回 null。 */
export function baseWord(word: string): string | null {
  const w = String(word || "").toLowerCase();
  if (SET.has(w)) return w;
  for (const [suf, rep] of RULES) {
    if (w.endsWith(suf) && w.length - suf.length >= 2) {
      const b = w.slice(0, -suf.length) + rep;
      if (SET.has(b)) return b;
    }
  }
  for (const suf of ["ed", "ing", "er", "est"]) {
    if (
      w.endsWith(suf) &&
      w.length > suf.length + 2 &&
      w[w.length - suf.length - 1] === w[w.length - suf.length - 2]
    ) {
      const b = w.slice(0, -suf.length - 1);
      if (SET.has(b)) return b;
    }
  }
  return null;
}

export interface WordFreq {
  freq: Record<string, number>;
  bandOf: Map<string, BandKey>;
  members: Record<BandKey, string[]>;
  /** 词频是按题库统计的（英语真题 ≥ 10 套），否则用打包的默认值 */
  fromBank: boolean;
  papers: number;
}

/** 每个词的真题出现次数（按题库里的英语真题统计；不足 10 套时用打包的默认值）。 */
export function wordFreq(bankItems: readonly BankQuestion[]): WordFreq {
  const eng = bankItems.filter((q) => q.subject === "英语" && q.source !== "AI 生成");
  const papers = new Set(eng.map((q) => q.paper).filter(Boolean));
  let freq: Record<string, number>;
  if (papers.size >= 10) {
    const mats = new Map<string, string>();
    for (const q of eng) if (q.material) mats.set(q.materialKey || q.id, q.material);
    const texts = [
      ...mats.values(),
      ...eng.map((q) => q.stem || ""),
      ...eng.flatMap((q) => (q.options || []).map((o) => o.text || "")),
    ];
    freq = {};
    for (const t of texts.join(" ").match(/[A-Za-z]+/g) || []) {
      const b = baseWord(t);
      if (b) freq[b] = (freq[b] || 0) + 1;
    }
  } else freq = WORDLIST.freq;
  const bandOf = new Map<string, BandKey>();
  const members = Object.fromEntries(BANDS.map((b) => [b.key, [] as string[]])) as Record<
    BandKey,
    string[]
  >;
  for (const w of WORDS) {
    const f = freq[w] || 0;
    const b = BANDS.find((x) => f >= x.min) as (typeof BANDS)[number];
    bandOf.set(w, b.key);
    members[b.key].push(w);
  }
  for (const k of Object.keys(members) as BandKey[])
    members[k].sort((a, b) => (freq[b] || 0) - (freq[a] || 0));
  return { freq, bandOf, members, fromBank: papers.size >= 10, papers: papers.size };
}

/** 墨墨里一个词现在还记得的概率：按墨墨排的复习间隔当记忆稳定度，上次反馈「忘记 / 模糊」再打折。 */
export function momoRetention(w: MomoWord, now: number = Date.now()): number {
  if (!w.last) return 0;
  const last = w.last;
  const next = w.next ? w.next : last + DAY;
  const S = Math.max(1, (next - last) / DAY);
  const t = Math.max(0, (now - last) / DAY);
  let R = 1 / (1 + t / (9 * S));
  if (w.resp === "FORGET") R *= 0.6;
  else if (w.resp === "VAGUE") R *= 0.85;
  return R;
}

export interface MomoVocabState {
  at: number | null;
  error: string;
  target: number;
  total: number;
  learned: number;
  strong: number;
  weak: number;
  due: number;
  effective: number;
  mastery: number;
}

/** 墨墨同步下来的词的整体状态（原 momo.vocabState，去掉了只给界面用的分档样本）。 */
export function momoVocabState(
  momo: { at: number | null; error: string; words: readonly MomoWord[] },
  target = 5500,
  now: number = Date.now(),
): MomoVocabState {
  let sumR = 0;
  let learned = 0;
  let strong = 0;
  let weak = 0;
  let due = 0;
  const endOfDay = new Date(now);
  endOfDay.setHours(23, 59, 59, 999);
  for (const w of momo.words) {
    if (!w.last) continue;
    learned++;
    const R = momoRetention(w, now);
    sumR += R;
    if (R >= 0.9) strong++;
    else if (R < 0.7) weak++;
    if (w.next && w.next <= endOfDay.getTime()) due++;
  }
  return {
    at: momo.at,
    error: momo.error,
    target,
    total: momo.words.length,
    learned,
    strong,
    weak,
    due,
    effective: Math.round(sumR),
    mastery: Math.min(1, sumR / target),
  };
}
