import { POINTS, POINTS_BY_LEAF, SYLLABUS_LEAVES } from "./points.ts";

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
  // 两个专题有重叠字串，按考纲的完整考点名界定，不能靠 includes("定积分")。
  if (
    subject === "数学" &&
    /^(?:不?定积分|定积分[与和、及]不定积分|不定积分[与和、及]定积分)$/.test(term)
  ) {
    const names = new Set<string>();
    if (term !== "定积分")
      for (const name of ["不定积分与原函数", "换元积分法与分部积分法", "有理函数等的积分"])
        names.add(name);
    if (term !== "不定积分")
      for (const name of ["定积分的概念与性质", "变限积分与牛顿-莱布尼茨公式", "定积分的应用"])
        names.add(name);
    selected = leaves.filter((l) => names.has(l.name));
  }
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

/** 自由开场只认完整名称。先取最长匹配，避免把「一元函数微分学」拆成「函数」。 */
export function studyTopics(subject: string, text: string) {
  const source = text.replaceAll("，", "、").replace(/\s+/g, "");
  const catalog = SYLLABUS_LEAVES.filter((l) => l.subject === subject);
  const topics = new Set(catalog.flatMap((l) => [l.name, ...l.path]));
  if (subject === "数学")
    for (const name of ["函数基础", "极限计算", "不定积分", "定积分", "函数"]) topics.add(name);
  const points = POINTS.filter((p) => p.subject === subject);
  const terms = new Set([
    ...topics,
    ...points.flatMap((p) => [p.name, ...p.aliases]),
    ...catalog.flatMap((l) => l.kw),
  ]);
  const found: { term: string; start: number; end: number }[] = [];
  for (const term of [...terms].filter((t) => t.length >= 2).sort((a, b) => b.length - a.length)) {
    for (
      let start = source.indexOf(term);
      start >= 0;
      start = source.indexOf(term, start + term.length)
    ) {
      const end = start + term.length;
      if (found.some((m) => m.start < end && m.end > start)) continue;
      found.push({ term, start, end });
    }
  }
  const included = found
    .sort((a, b) => a.start - b.start)
    .filter(
      (m) =>
        !/(?:不要|先不|不想|不|别)(?:学|讲|复习|练|测)$|(?:排除|跳过)$/.test(
          source.slice(0, m.start),
        ),
    );
  return [...new Set(included.map((m) => m.term))].map((term) => {
    const exact = points.filter((p) => p.name === term || p.aliases.includes(term));
    if (!topics.has(term) && exact.length)
      return exact.length === 1
        ? { term, choices: [], points: exact }
        : { term, choices: exact.map((p) => p.id), points: [] };
    const scope = topicScope(subject, term);
    return { term, choices: scope.choices, points: scope.points };
  });
}
