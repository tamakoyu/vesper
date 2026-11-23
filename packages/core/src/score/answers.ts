/** 作答结果（answer_events.result）和计分用的「得分率」之间的换算。 */

export const ANSWER_RESULTS = ["correct", "hinted", "partial", "careless", "wrong"] as const;
export type AnswerResult = (typeof ANSWER_RESULTS)[number];

/** 没有按分值判分时，各结果折算的得分率（和插件 qlog 的 RECORD_Q 一致；粗心错按 0.5）。 */
export const RESULT_Q: Record<AnswerResult, number> = {
  correct: 1,
  hinted: 0.6,
  partial: 0.5,
  careless: 0.5,
  wrong: 0,
};

/** 对 / 错 / 说不清（部分对）。 */
export function resultCorrect(result: AnswerResult): boolean | null {
  if (result === "correct" || result === "hinted") return true;
  if (result === "wrong" || result === "careless") return false;
  return null;
}

/**
 * 旧格式（对错 + 得分 / 满分 + 是否提示 + 是否粗心）→ 结果。按得分判过的以得分为准。
 * 对错和得分都没有的（没判分）返回 null。
 */
export function resultOf(e: {
  correct: boolean | null | undefined;
  score?: number | null | undefined;
  max?: number | null | undefined;
  hinted?: boolean | undefined;
  careless?: boolean | undefined;
}): AnswerResult | null {
  let ok: boolean | null;
  if (e.score != null && e.max) {
    const r = e.score / e.max;
    ok = r >= 1 ? true : r <= 0 ? false : null;
  } else ok = e.correct ?? null;
  if (ok === true) return e.hinted ? "hinted" : "correct";
  if (ok === false) return e.careless ? "careless" : "wrong";
  return e.score != null && e.max ? "partial" : null;
}

/** 会话里逐题记录的中文结果 → 结果（原 qlog.result）。认不出的返回 null，不猜。 */
export function resultFromLabel(label: string): AnswerResult | null {
  switch (label) {
    case "独立做对":
      return "correct";
    case "提示后做对":
      return "hinted";
    case "部分对":
    case "部分做对":
      return "partial";
    case "粗心错":
      return "careless";
    case "做错":
    case "答错":
      return "wrong";
    default:
      return null;
  }
}
