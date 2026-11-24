/**
 * 相邻细点的边界：冲突组的判定定义、是非特征和固定决策规则，以及算一致时视为相同的近邻组。
 * 两遍主考点只在同一冲突组内不同的小问，不再让模型直接挑名字，改问几条是非特征，由程序按规则映射到细点。
 */
import { BOUNDARIES, exactPoints } from "@vesper/core";
import type { BankItem } from "./core.ts";

const idOf = (subject: string, name: string) => {
  const [p] = exactPoints(subject, [name]);
  if (!p) throw new Error(`边界定义引用的细点无效：${name}`);
  return p.id;
};

export const FAMILIES = BOUNDARIES.families.map((f) => ({
  ...f,
  ids: f.points.map((n) => idOf(f.subject, n)),
  rules: f.rules.map((r) => ({
    when: ("if" in r ? r.if : {}) as Record<string, boolean>,
    point: idOf(f.subject, r.then),
  })),
  definitionsById: new Map(
    Object.entries(f.definitions).map(([n, d]) => [idOf(f.subject, n), d as string]),
  ),
}));
export type Family = (typeof FAMILIES)[number];

const NEIGHBORS = BOUNDARIES.neighbors.map((g) => new Set(g.points.map((n) => idOf(g.subject, n))));

/** 近邻组里的两个细点互换不算分歧。 */
export function neighborSame(a: readonly string[], b: readonly string[]) {
  if (a.length !== b.length) return false;
  const left = a.filter((x) => !b.includes(x));
  const right = b.filter((x) => !a.includes(x));
  return left.every((x) => right.some((y) => NEIGHBORS.some((g) => g.has(x) && g.has(y))));
}

/** 两份主考点的差异是否全落在同一个冲突组里；是就返回那个组。 */
export function familyOf(a: readonly string[], b: readonly string[]) {
  const diff = [...a.filter((x) => !b.includes(x)), ...b.filter((x) => !a.includes(x))];
  if (!diff.length) return undefined;
  return FAMILIES.find((f) => diff.every((id) => f.ids.includes(id)));
}

/** 提示词目录里附在细点旁的边界定义。 */
export function definitionOf(pointId: string) {
  for (const f of FAMILIES) {
    const d = f.definitionsById.get(pointId);
    if (d) return d;
  }
  return undefined;
}

export const FEATURE_SYSTEM =
  '你在核对考研题目的几个是非特征。逐题、逐小问只回答给出的问题，每个问题答 true 或 false，不解释。只输出 JSON：{"items":[{"id":"Q1","part":"整题","answers":{"特征id":true}}]}。';

export function featurePrompt(family: Family, items: { q: BankItem; part: string }[]) {
  const questions = family.features.map((f) => `${f.id}：${f.question}`).join("\n");
  const blocks = items.map(({ q, part }, i) =>
    [
      `### Q${i + 1}（小问：${part}）`,
      `题干：${q.stem}`,
      `答案：${q.answer ?? "（无）"}`,
      `解析：${q.analysis ?? "（无）"}`,
    ].join("\n"),
  );
  return `对每道题的指定小问回答下面的问题：\n${questions}\n\n${blocks.join("\n\n")}`;
}

/** 按规则顺序取第一条满足的；缺答案的特征按 false 处理。 */
export function decide(family: Family, answers: Record<string, unknown>) {
  for (const r of family.rules)
    if (Object.entries(r.when).every(([k, v]) => (answers[k] === true) === v)) return r.point;
  return family.rules.at(-1)?.point as string;
}

export function parseFeatures(raw: string, family: Family, count: number) {
  const t = raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
  const parsed = JSON.parse(t.slice(t.indexOf("{"), t.lastIndexOf("}") + 1)) as {
    items?: { id?: string; answers?: Record<string, unknown> }[];
  };
  const out = new Map<number, Record<string, boolean>>();
  for (const it of parsed.items ?? []) {
    const n = Number(String(it.id ?? "").slice(1));
    if (!(n >= 1 && n <= count) || !it.answers) continue;
    const answers: Record<string, boolean> = {};
    for (const f of family.features) answers[f.id] = it.answers[f.id] === true;
    out.set(n - 1, answers);
  }
  return out;
}
