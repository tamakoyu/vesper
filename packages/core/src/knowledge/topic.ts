import { POINTS_BY_LEAF, SYLLABUS_LEAVES } from "./points.ts";

/** 在明确请求整块摸底或确认范围时，保留学生选定的命名专题。 */
export function requestedTopic(subject: string, text: string) {
  if (subject !== "数学" || !/摸底|测底|全面|整章|确认问题/.test(text)) return undefined;
  const terms = ["函数基础", "函数、极限、连续", "极限计算"].filter((term) =>
    text.replaceAll("，", "、").includes(term),
  );
  return terms.length === 1 && !/排除|不要测|不测|只测|改为/.test(text) ? terms[0] : undefined;
}

/** 专题由明确的考纲子树或命名的叶子集合组成，关键词只用于提示可选范围。 */
export function topicScope(subject: string, query: string) {
  const term = query.trim().replaceAll("，", "、");
  const leaves = SYLLABUS_LEAVES.filter((leaf) => leaf.subject === subject);
  const chapter = "函数、极限、连续";
  if (subject === "数学" && term === "函数")
    return { choices: ["函数基础", chapter], leaves: [], points: [] };
  let selected = leaves.filter(
    (leaf) =>
      leaf.id === term ||
      leaf.name === term ||
      leaf.path.includes(term) ||
      leaf.id.startsWith(`${term}/`),
  );
  if (subject === "数学" && term === "函数基础")
    selected = leaves.filter(
      (leaf) =>
        leaf.path.includes(chapter) &&
        ["函数的概念与性质", "基本初等函数与初等函数"].includes(leaf.name),
    );
  if (subject === "数学" && term === "极限计算")
    selected = leaves.filter((leaf) =>
      [
        "数列极限与函数极限",
        "极限存在准则",
        "两个重要极限",
        "无穷小与无穷大",
        "洛必达法则",
        "泰勒公式",
      ].includes(leaf.name),
    );
  // 「不定积分」说的是求原函数的整套方法，不只是概念那一节
  if (subject === "数学" && term === "不定积分")
    selected = leaves.filter((leaf) =>
      ["不定积分与原函数", "换元积分法与分部积分法", "有理函数等的积分"].includes(leaf.name),
    );
  const choices =
    !selected.length && term
      ? [
          ...new Set(
            leaves.filter((l) => l.kw.includes(term) || l.name.includes(term)).map((l) => l.id),
          ),
        ]
      : [];
  // 只对得上一个范围，不用再问
  if (choices.length === 1) selected = leaves.filter((leaf) => leaf.id === choices[0]);
  return {
    choices: selected.length ? [] : choices,
    leaves: selected,
    points: selected.flatMap((l) => POINTS_BY_LEAF.get(l.id) ?? []),
  };
}
