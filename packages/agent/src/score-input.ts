import type { AnswerResult } from "@vesper/core";

export function scoreProblem(result: AnswerResult, score?: number | null, max?: number | null) {
  if (max != null && (!Number.isFinite(max) || max <= 0))
    return `maxScore 期望大于 0 的有限数，实际为 ${max}`;
  if (score == null) return;
  if (max == null) return "题目没有满分，请同时填写 maxScore，无法确定时省略 score";
  if (!Number.isFinite(score) || score < 0 || score > max)
    return `score 应为 0 到 ${max} 的有限数，实际为 ${score}`;
  if (
    (score === 0 && (result === "correct" || result === "hinted")) ||
    (score === max && (result === "wrong" || result === "careless"))
  )
    return `result 为 ${result} 与 score 为 ${score}/${max} 矛盾，请核对判分`;
}

// 只改判定的入口不能沿用与新结果矛盾的得分，也没有依据推算步骤分。
export function correctedScore(result: AnswerResult, event: Record<string, unknown>) {
  const score = event.score as number | null;
  return scoreProblem(result, score, event.max_score as number | null) ? null : score;
}
