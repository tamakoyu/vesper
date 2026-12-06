/** 题库「AI 改过的」列表用的题目名。 */
export function bankQuestionTitle(q: {
  id: string;
  source: string;
  paper: string | null;
  book: string | null;
  number: string | null;
}) {
  if (q.source === "真题") {
    const number = q.number ? `第 ${q.number} 题` : "";
    return [q.paper, number].filter(Boolean).join(" ") || q.id;
  }
  return [q.book ?? q.paper, q.number].filter(Boolean).join(" ") || q.id;
}
