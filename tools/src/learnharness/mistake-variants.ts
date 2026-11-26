import type { DatabaseSync } from "node:sqlite";
import type { LhMistake } from "./read.ts";

/** 恢复错题的选择版，保留原题 ID、历史作答和复习状态。导入和补迁都可重复执行。 */
export function restoreMistakeVariants(sqlite: DatabaseSync, items: LhMistake[]) {
  const update = sqlite.prepare(
    `UPDATE mistakes SET redo_variant = ?
      WHERE origin = 'mistakes.json' AND origin_id = ? AND question_id = ?
      AND redo_variant IS NULL
      AND EXISTS (
        SELECT 1 FROM questions q WHERE q.id = mistakes.question_id
        AND coalesce(json_array_length(q.options), 0) = 0
      )`,
  );
  let restored = 0;
  for (const m of items) {
    if (!m.bankId || !m.options?.length || !m.question?.trim() || !m.correctAnswer?.trim())
      continue;
    const variant = { stem: m.question, options: m.options, answer: m.correctAnswer };
    restored += Number(update.run(JSON.stringify(variant), m.id, m.bankId).changes);
  }
  return restored;
}
