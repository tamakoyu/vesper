import type { ToolContext, WidgetKind } from "./types.ts";

export const repeatStepNotice =
  "【换题】这道小步和最近答对的题几乎只差数字，未发卡。换成需要自己选方法、辨错或写关键一行的题，已有合适正式题就直接出正式题。";

// 只认同一份题面。保留正负号、零的位置、编号、上下标和幂次。
// 数字本身可能决定结论或操作路线时，宁可交给老师判断。
function template(stem: string) {
  const text = stem
    .replace(/\$|\\(?:left|right)\b/g, "")
    .replace(/(?<=\d)\s+(?=\d)/g, "，")
    .replace(/\s+/g, "")
    .replace(/^请(?=求|计算|写出|填)/, "")
    .replace(/,/g, "，")
    .replace(/[。.!！?？]+$/, "");
  if (
    /[<>≤≥≠]|\\(?:le|ge|ne|lt|gt)|奇偶|奇数|偶数|逆序|排列|进制|位宽|溢出|年份|判零|为零|奇异|可逆|极限|收敛|比较|大小|范围|条件|符号|正负|下标|相等|倍数|成比例|是否|能否|成立|哪一|最[多少]|选[择哪]|对错|正误/.test(
      text,
    )
  )
    return;
  if (text.includes("#")) return;
  // 矩阵里 1 的位置常影响造零，重复的数可能意味着两行相同，保留这种结构。
  const matrix = /matrix|行列式|矩阵/.test(text);
  const values = new Map<string, number>();
  return text.replace(
    /[_^](?:\{[^{}]*\}|\d+)|第\d+|\d+(?:行|列|阶|次|号|年|位|维|步|[×x]\d+(?:矩阵|行列式))|\d+(?:\.\d+)?/g,
    (token) => {
      if (!/^[1-9]\d*(?:\.\d+)?$/.test(token)) return token;
      if (!matrix) return "#";
      if (token === "1") return token;
      if (!values.has(token)) values.set(token, values.size);
      return `#${values.get(token)}#`;
    },
  );
}

export function sameNumericStep(stem: string, previous: string) {
  const key = template(stem);
  return !!key?.includes("#") && key === template(previous);
}

/** 先看上一张卡，再比较最近五张的题面快照。不能先筛 correct，否则会越过刚刚的求助或错误。 */
export function repeatsSolvedStep(
  ctx: ToolContext,
  arrangementId: string | null,
  kind: WidgetKind,
  q: { subject: string; stem: string; options?: { key: string; text: string }[] },
) {
  const recent = ctx.database.sqlite
    .prepare(`SELECT w.kind, q.subject, w.payload->>'$.stem' AS stem, w.payload->>'$.options' AS options,
        w.state->>'$.result'='correct' AND w.state->>'$.unknown' IS NOT 1
        AND w.state->>'$.stepAction' IS NULL AND w.state->>'$.pending' IS NOT 1 AS solved
      FROM widgets w JOIN questions q ON q.id=w.question_id
      WHERE w.session_id=? AND w.status='answered' AND (w.payload->>'$.arrangementId') IS ?
        AND w.payload->>'$.priorAttempt' IS NOT 1
      ORDER BY w.answered_at DESC, w.rowid DESC LIMIT 5`)
    .all(ctx.sessionId, arrangementId);
  if (!recent[0]?.solved) return false;
  return recent.some(
    (row) =>
      row.solved &&
      row.subject === q.subject &&
      row.kind === kind &&
      row.options === (q.options?.length ? JSON.stringify(q.options) : null) &&
      typeof row.stem === "string" &&
      sameNumericStep(q.stem, row.stem),
  );
}
