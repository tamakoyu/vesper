/** 把新引擎的评估结果和插件原引擎的结果逐个考点对比。 */
import type { Evaluation } from "@vesper/core";
import type { OriginalResult } from "./original.ts";

export interface ScoreDiff {
  totalA: number;
  totalB: number;
  /** |总分差| */
  totalDelta: number;
  /** 分值或得分对不上的考点（差 ≥ 0.01） */
  leaves: { id: string; a: number; b: number; pointsA: number; pointsB: number }[];
  missing: string[];
}

export function compareScores(original: OriginalResult, mine: Evaluation): ScoreDiff {
  const mineLeaves = new Map<string, { score: number; points: number }>();
  for (const s of mine.subjects)
    for (const m of s.modules)
      for (const c of m.chapters)
        for (const l of c.leaves) mineLeaves.set(l.id, { score: l.score, points: l.points });
  const leaves: ScoreDiff["leaves"] = [];
  const missing: string[] = [];
  for (const l of original.leaves) {
    const b = mineLeaves.get(l.id);
    if (!b) {
      missing.push(l.id);
      continue;
    }
    if (Math.abs(b.score - l.score) >= 0.01 || Math.abs(b.points - l.points) >= 0.01)
      leaves.push({ id: l.id, a: l.score, b: b.score, pointsA: l.points, pointsB: b.points });
  }
  for (const id of mineLeaves.keys())
    if (!original.leaves.some((l) => l.id === id)) missing.push(`（多出）${id}`);
  return {
    totalA: original.total,
    totalB: mine.total,
    totalDelta: Math.abs(original.total - mine.total),
    leaves,
    missing,
  };
}
