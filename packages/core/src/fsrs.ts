/** FSRS-4.5 默认参数的精简实现（移植自插件 fsrs.cjs）。评分：1 再来 / 2 困难 / 3 良好 / 4 简单。 */
const W = [
  0.4072, 1.1829, 3.1262, 15.4722, 7.2102, 0.5316, 1.0651, 0.0234, 1.616, 0.1544, 1.0824, 1.9813,
  0.0953, 0.2975, 2.2042, 0.2407, 2.9466, 0.5034, 0.6567,
] as const;
const w = (i: number) => W[i] as number;
const DECAY = -0.5;
const FACTOR = 19 / 81;
const RETENTION = 0.9;
const DAY = 86400000;

export type FsrsState = "new" | "learning" | "review" | "relearning";

export interface FsrsCard {
  state: FsrsState;
  /** 下次复习时间（毫秒） */
  due: number;
  stability: number;
  difficulty: number;
  reps: number;
  lapses: number;
  /** 上次复习时间 */
  last: number | null;
  lastRating?: number | null;
}

const clampD = (d: number) => Math.min(10, Math.max(1, d));
const initD = (g: number) => clampD(w(4) - Math.exp(w(5) * (g - 1)) + 1);
/** 隔了 t 天还记得的概率。 */
export const retrievability = (t: number, s: number) => (1 + (FACTOR * t) / s) ** DECAY;
const interval = (s: number) =>
  Math.max(1, Math.round((s / FACTOR) * (RETENTION ** (1 / DECAY) - 1)));

export function newCard(now: number = Date.now()): FsrsCard {
  return { state: "new", due: now, stability: 0, difficulty: 0, reps: 0, lapses: 0, last: null };
}

/** 按评分更新卡片，返回新卡片（不改原对象）。 */
export function review(card: FsrsCard | null, rating: number, now: number = Date.now()): FsrsCard {
  const g = Math.min(4, Math.max(1, Math.round(Number(rating))));
  const c: FsrsCard = { ...(card ?? newCard(now)) };
  if (c.state === "new" || !c.stability) {
    c.stability = w(g - 1);
    c.difficulty = initD(g);
  } else {
    const elapsed = Math.max(0, (now - (c.last ?? c.due)) / DAY);
    const r = retrievability(elapsed, c.stability);
    const d = clampD(w(7) * initD(4) + (1 - w(7)) * (c.difficulty - w(6) * (g - 3)));
    if (g === 1) {
      c.stability = Math.min(
        c.stability,
        w(11) *
          c.difficulty ** -w(12) *
          ((c.stability + 1) ** w(13) - 1) *
          Math.exp(w(14) * (1 - r)),
      );
      c.lapses += 1;
    } else {
      const hard = g === 2 ? w(15) : 1;
      const easy = g === 4 ? w(16) : 1;
      c.stability =
        c.stability *
        (Math.exp(w(8)) *
          (11 - c.difficulty) *
          c.stability ** -w(9) *
          (Math.exp(w(10) * (1 - r)) - 1) *
          hard *
          easy +
          1);
    }
    c.difficulty = d;
  }
  // 答错：明天再来一次
  const days = g === 1 ? 1 : interval(c.stability);
  c.state = "review";
  c.reps += 1;
  c.last = now;
  c.due = now + days * DAY;
  c.lastRating = g;
  return c;
}

export const isDue = (card: FsrsCard | null | undefined, now: number = Date.now()) =>
  !!card && card.due <= now;
