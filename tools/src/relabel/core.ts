/**
 * 整库重标的纯逻辑：目录编号、提示词、输出校验。调用模型和读写库在 runner / store 里。
 * 规范正文来自 packages/subject-packs/LABELING.md，改规则只改那里。
 */
import { readFileSync } from "node:fs";
import { POINTS, SYLLABUS_LEAVES } from "@vesper/core";

export const STANDARD_PATH = new URL(
  "../../../packages/subject-packs/LABELING.md",
  import.meta.url,
);

export function standardText(path: URL | string = STANDARD_PATH) {
  const md = readFileSync(path, "utf8");
  const version = /版本\s*(\d+)/.exec(md)?.[1] ?? "0";
  const start = md.indexOf("## 标注规则");
  const end = md.indexOf("## 校验与入库");
  if (start < 0 || end < start) throw new Error("规范里找不到“标注规则”一节");
  return { version: Number(version), rules: md.slice(start, end).trim() };
}

/** 目录编号：按考纲顺序给每个细点一个短编号，提示词里只用编号，入库时换回细点 id。 */
export function catalog(
  subject: string,
  opts: { definition?: (pointId: string) => string | undefined } = {},
) {
  const points = POINTS.filter((p) => p.subject === subject);
  const codes = new Map<string, string>();
  const ids = new Map<string, string>();
  points.forEach((p, i) => {
    const code = `P${String(i + 1).padStart(3, "0")}`;
    codes.set(code, p.id);
    ids.set(p.id, code);
  });
  const lines: string[] = [];
  for (const leaf of SYLLABUS_LEAVES.filter((l) => l.subject === subject)) {
    const own = points.filter((p) => p.leaf === leaf.id);
    if (!own.length) continue;
    lines.push(
      `【${[...leaf.path.slice(-1), leaf.name].join(" › ")}】${own
        .map((p) => {
          const def = opts.definition?.(p.id);
          return `${ids.get(p.id)} ${p.name}${p.aliases.length ? `（${p.aliases.join("、")}）` : ""}${def ? `〔判定：${def}〕` : ""}`;
        })
        .join("；")}`,
    );
  }
  return { codes, ids, text: lines.join("\n") };
}

export interface BankItem {
  id: string;
  subject: string;
  source: string;
  paper: string | null;
  book: string | null;
  number: string | null;
  type: string;
  stem: string;
  options: string | null;
  answer: string | null;
  analysis: string | null;
  figures: string[];
}

export function systemPrompt(subject: string, rules: string, catalogText: string) {
  const name = subject === "数学" ? "考研数学一" : `考研${subject}`;
  return `你是${name}题库的标注员。按下面的规范给每道题逐小问标注，只输出 JSON。

${rules}

## 目录（只能用这里的编号）

${catalogText}`;
}

/** 一批题的用户消息。题目用 Q1、Q2… 代号，省输出也避免抄错长 id。 */
export function batchPrompt(items: BankItem[], extra?: (q: BankItem) => string) {
  const blocks = items.map((q, i) => {
    const options = q.options ? (JSON.parse(q.options) as { key: string; text: string }[]) : [];
    return [
      `### Q${i + 1}`,
      `出处：${q.source} · ${q.paper ?? q.book ?? ""}${q.number ? ` 第${q.number}题` : ""} · ${q.type}${q.figures.length ? ` · 附图 ${q.figures.length} 张（按顺序在消息末尾）` : ""}`,
      `题干：${q.stem}`,
      ...(options.length ? [`选项：${options.map((o) => `${o.key}. ${o.text}`).join("  ")}`] : []),
      `答案：${q.answer ?? "（无）"}`,
      `解析：${q.analysis ?? "（无）"}`,
      ...(extra ? [extra(q)] : []),
    ].join("\n");
  });
  return `下面 ${items.length} 道题，"id" 填 Q1…Q${items.length}。\n\n${blocks.join("\n\n")}`;
}

/** 裁决：两遍结果不一致的题，把两份标注（换回目录编号）附在题后，按规范给出最终标注。 */
export function adjudicatePrompt(
  items: BankItem[],
  candidates: ReadonlyMap<string, [PartLabel[], PartLabel[]]>,
  codeOf: ReadonlyMap<string, string>,
) {
  const show = (parts: PartLabel[]) =>
    parts
      .map(
        (p) =>
          `${p.part}：主考 ${p.tested.map((id) => codeOf.get(id)).join("、") || "（空）"}；方法 ${p.methods.map((id) => codeOf.get(id)).join("、") || "—"}；考法 ${p.pattern || "—"}`,
      )
      .join(" / ");
  return `以下每道题附有两位标注者的结果，两者不一致。逐题对照规范（尤其“主考点怎么取舍”）判定，输出最终标注：可以采用其中一份、合并，或另给；依据仍须从原文摘。拿不准就把 confidence 写 low，并在 note 里说明分歧所在。\n\n${batchPrompt(
    items,
    (q) => {
      const [a, b] = candidates.get(q.id) ?? [[], []];
      return `标注甲：${show(a)}\n标注乙：${show(b)}`;
    },
  )}`;
}

export interface PartLabel {
  part: string;
  tested: string[];
  methods: string[];
  pattern: string;
  evidence: string;
  confidence: "high" | "low";
  figure: boolean;
  alt: string;
  note: string;
}

const norm = (s: string) =>
  s
    .replace(/[\s$]/g, "")
    .replace(/\\(?:,|;|!|quad|qquad)/g, "")
    .replace(/，/g, ",")
    .replace(/（/g, "(")
    .replace(/）/g, ")");

const parseJson = (raw: string) => {
  const t = raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
  const i = t.indexOf("{");
  const j = t.lastIndexOf("}");
  return JSON.parse(i >= 0 && j > i ? t.slice(i, j + 1) : t) as { items?: unknown };
};

/** 逐题校验一批输出：合格的换回细点 id，不合格的写明原因、下一批重来。 */
export function validateBatch(
  raw: string,
  items: BankItem[],
  codes: ReadonlyMap<string, string>,
): { accepted: Map<string, PartLabel[]>; rejected: Map<string, string> } {
  const accepted = new Map<string, PartLabel[]>();
  const rejected = new Map<string, string>();
  let parsed: { items?: unknown };
  try {
    parsed = parseJson(raw);
  } catch {
    for (const q of items) rejected.set(q.id, "输出不是 JSON");
    return { accepted, rejected };
  }
  const list = Array.isArray(parsed.items) ? (parsed.items as Record<string, unknown>[]) : [];
  const byCode = new Map(list.map((it) => [String(it.id ?? "").trim(), it]));
  const check = (q: BankItem, it: Record<string, unknown> | undefined): PartLabel[] | string => {
    if (!it) return "漏了这道题";
    const parts = Array.isArray(it.parts) ? (it.parts as Record<string, unknown>[]) : [];
    if (!parts.length) return "没有小问";
    const source = norm([q.stem, q.analysis ?? "", q.answer ?? "", q.options ?? ""].join(" "));
    const out: PartLabel[] = [];
    const seen = new Set<string>();
    for (const p of parts) {
      const part = String(p.part ?? "").trim() || "整题";
      if (seen.has(part)) return `小问重复：${part}`;
      seen.add(part);
      const list = (v: unknown) =>
        (Array.isArray(v) ? v : []).map((x) => String(x).trim()).filter(Boolean);
      const tested = list(p.tested);
      const methods = list(p.methods).filter((c) => !tested.includes(c));
      const bad = [...tested, ...methods].filter((c) => !codes.has(c));
      if (bad.length) return `目录里没有：${bad.join("、")}`;
      if (tested.length > 2) return `${part} 主考点超过 2 个`;
      if (methods.length > 4) return `${part} 方法超过 4 个`;
      const evidence = String(p.evidence ?? "").trim();
      if (evidence && !source.includes(norm(evidence))) return `${part} 的依据在原文里找不到`;
      if (!evidence && tested.length) return `${part} 没有依据`;
      const figure = p.figure === true;
      out.push({
        part,
        tested: tested.map((c) => codes.get(c) as string),
        methods: methods.map((c) => codes.get(c) as string),
        pattern: String(p.pattern ?? "")
          .trim()
          .slice(0, 60),
        evidence,
        confidence: p.confidence === "high" && !figure ? "high" : "low",
        figure,
        alt: String(p.alt ?? "").trim(),
        note: String(p.note ?? "").trim(),
      });
    }
    return out;
  };
  for (const [i, q] of items.entries()) {
    const result = check(q, byCode.get(`Q${i + 1}`));
    if (typeof result === "string") rejected.set(q.id, result);
    else accepted.set(q.id, result);
  }
  // 多出来、不在这一批里的代号直接忽略，不影响其余结果
  return { accepted, rejected };
}
