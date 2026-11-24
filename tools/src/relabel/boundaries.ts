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
  // 判例（复核过的题）接在对应细点的定义后面，一起进提示词
  definitionsById: new Map(
    Object.entries(f.definitions).map(([n, d]) => {
      const cases = (
        "cases" in f ? (f.cases as { question: string; point: string; why: string }[]) : []
      )
        .filter((c) => c.point === n)
        .map((c) => `${c.question}：${c.why}`);
      return [idOf(f.subject, n), cases.length ? `${d}判例：${cases.join("；")}。` : (d as string)];
    }),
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

/**
 * 408 真题按题号分科目段：选择 1–11 数据结构、12–22 组成原理、23–32 操作系统、33–40 网络；
 * 综合 41–42、43–44、45–46、47 依次同上。组原和操作系统里同名的细点（中断、页表、磁盘、DMA）按这个定。
 */
const SECTIONS_408: [number, number, string][] = [
  [1, 11, "数据结构"],
  [12, 22, "计算机组成原理"],
  [23, 32, "操作系统"],
  [33, 40, "计算机网络"],
  [41, 42, "数据结构"],
  [43, 44, "计算机组成原理"],
  [45, 46, "操作系统"],
  [47, 47, "计算机网络"],
];
export function sectionOf(q: Pick<BankItem, "subject" | "number">) {
  if (q.subject !== "408") return undefined;
  const n = Number.parseInt(String(q.number ?? ""), 10);
  return SECTIONS_408.find(([a, b]) => n >= a && n <= b)?.[2];
}

type Feature = Family["features"][number];
/** 带 section 的特征不问模型，由题号所在科目段决定。 */
const computed = (f: Feature) => ("section" in f ? (f.section as string) : undefined);
export const askedFeatures = (family: Family) => family.features.filter((f) => !computed(f));

export function featurePrompt(family: Family, items: { q: BankItem; part: string }[]) {
  const questions = askedFeatures(family)
    .map((f) => `${f.id}：${(f as { question: string }).question}`)
    .join("\n");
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

export function parseFeatures(raw: string, family: Family, items: readonly BankItem[]) {
  const count = items.length;
  const t = raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
  const parsed = JSON.parse(t.slice(t.indexOf("{"), t.lastIndexOf("}") + 1)) as {
    items?: { id?: string; answers?: Record<string, unknown> }[];
  };
  const out = new Map<number, Record<string, boolean>>();
  for (const it of parsed.items ?? []) {
    const n = Number(String(it.id ?? "").slice(1));
    if (!(n >= 1 && n <= count) || !it.answers) continue;
    const answers: Record<string, boolean> = {};
    for (const f of family.features) {
      const section = computed(f);
      answers[f.id] =
        section !== undefined
          ? sectionOf(items[n - 1] as BankItem) === section
          : it.answers[f.id] === true;
    }
    out.set(n - 1, answers);
  }
  return out;
}
