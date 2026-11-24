/**
 * 主考缺口逐项核查：没有任何小问把它当主考点的细点，从题库找候选题，让模型判它在题库里的处境。
 * 每个细点独立判 2 次（候选顺序相反），结论一致才算；不一致记“证据不足”。
 * 漏标要两次都指向同一道题的同一小问，relabel:import 时才补成主考点。
 */
import { POINT_BY_ID, SYLLABUS_LEAVES } from "@vesper/core";
import type { BankItem } from "./core.ts";
import type { Work } from "./store.ts";

export const VERDICTS = ["漏标", "仅作方法", "仅作前置", "确实缺题", "目录待补"] as const;
export type Verdict = (typeof VERDICTS)[number];

export interface GapCandidate {
  q: BankItem;
  parts: { part: string; tested: string[]; methods: string[] }[];
  why: "方法" | "文字";
}

export const GAP_SYSTEM = `你在核查考研题库的覆盖缺口。给你一个目录细知识点（题库里没有任何小问把它标成主考点）和若干候选题，判断它的处境，只输出 JSON。

结论只能是下面之一：
- 漏标：某道候选题的某个小问要检验的正是这个细点（答错首先说明它没掌握），现在的主考点标错或漏了。hits 写出这些小问。
- 仅作方法：它只在解题中作为工具出现，没有一个小问以它为任务。
- 仅作前置：它只是做题前提（读懂题意、求出定点值之类），不单独构成步骤。
- 确实缺题：候选题都不涉及它，题库里确实没有考它的题。
- 目录待补：这一项在考研里不单独考（概念过细、超纲或已并入别的细点）。

输出：{"verdict":"仅作方法","hits":[{"id":"C1","part":"整题"}],"why":"一两句理由，指出依据的步骤"}。只有“漏标”填 hits，其余 hits 留空。`;

const clip = (s: string | null, n: number) => {
  const t = (s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

export function gapPrompt(pointId: string, candidates: readonly GapCandidate[], vote: number) {
  const p = POINT_BY_ID.get(pointId);
  const leaf = SYLLABUS_LEAVES.find((l) => l.id === p?.leaf);
  const name = (id: string) => POINT_BY_ID.get(id)?.name ?? id;
  const list = vote % 2 ? [...candidates].reverse() : candidates;
  const blocks = list.map((c, i) =>
    [
      `### C${i + 1}（${c.q.paper ?? c.q.book ?? ""}${c.q.number ? ` 第${c.q.number}题` : ""}，候选原因：${c.why === "方法" ? "解题方法里用到它" : "题面或解析提到它"}）`,
      `题干：${clip(c.q.stem, 500)}`,
      `答案：${clip(c.q.answer, 120)}`,
      `解析：${clip(c.q.analysis, 700)}`,
      `现在的标注：${c.parts.map((x) => `${x.part} 主考 ${x.tested.map(name).join("、") || "（空）"}；方法 ${x.methods.map(name).join("、") || "—"}`).join(" / ")}`,
    ].join("\n"),
  );
  return `细知识点：${p?.name ?? pointId}${p?.aliases.length ? `（别名：${p.aliases.join("、")}）` : ""}
所属：${leaf ? [...leaf.path, leaf.name].join(" › ") : ""}

${blocks.length ? blocks.join("\n\n") : "（题库里找不到候选题）"}`;
}

export interface GapVote {
  verdict: Verdict;
  hits: { questionId: string; part: string }[];
  why: string;
}

export function parseGap(raw: string, candidates: readonly GapCandidate[], vote: number): GapVote {
  const t = raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
  const o = JSON.parse(t.slice(t.indexOf("{"), t.lastIndexOf("}") + 1)) as {
    verdict?: string;
    hits?: { id?: string; part?: string }[];
    why?: string;
  };
  const verdict = VERDICTS.find((v) => v === o.verdict);
  if (!verdict) throw new Error(`结论不在范围内：${o.verdict}`);
  const list = vote % 2 ? [...candidates].reverse() : candidates;
  const hits =
    verdict === "漏标"
      ? (o.hits ?? []).flatMap((h) => {
          const c = list[Number(String(h.id ?? "").slice(1)) - 1];
          const part = String(h.part ?? "整题");
          return c?.parts.some((x) => x.part === part) ? [{ questionId: c.q.id, part }] : [];
        })
      : [];
  if (verdict === "漏标" && !hits.length) throw new Error("漏标但没给出对得上的小问");
  return { verdict, hits, why: String(o.why ?? "") };
}

/** 两次结论一致才算；漏标取两次都指到的小问，交集为空就算证据不足。 */
export function combineGap(votes: readonly GapVote[]) {
  const [a, b] = votes;
  if (!a || !b || a.verdict !== b.verdict)
    return {
      verdict: "证据不足" as const,
      hits: [],
      why: votes.map((v) => `${v.verdict}：${v.why}`).join(" / "),
    };
  const hits =
    a.verdict === "漏标"
      ? a.hits.filter((h) => b.hits.some((x) => x.questionId === h.questionId && x.part === h.part))
      : [];
  if (a.verdict === "漏标" && !hits.length)
    return {
      verdict: "证据不足" as const,
      hits: [],
      why: `两次都判漏标，但指的题不同：${a.why} / ${b.why}`,
    };
  return { verdict: a.verdict, hits, why: a.why };
}

export function ensureGapTable(work: Work) {
  work.exec(`CREATE TABLE IF NOT EXISTS gap_votes (
    point_id TEXT NOT NULL, vote INTEGER NOT NULL, verdict TEXT NOT NULL, hits TEXT NOT NULL,
    why TEXT NOT NULL, candidates TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (point_id, vote))`);
}

export function readGapVotes(work: Work) {
  ensureGapTable(work);
  const out = new Map<string, { votes: GapVote[]; candidates: { id: string; why: string }[] }>();
  for (const r of work
    .prepare(
      "SELECT point_id, verdict, hits, why, candidates FROM gap_votes ORDER BY point_id, vote",
    )
    .all() as {
    point_id: string;
    verdict: Verdict;
    hits: string;
    why: string;
    candidates: string;
  }[]) {
    const e = out.get(r.point_id) ?? {
      votes: [] as GapVote[],
      candidates: JSON.parse(r.candidates) as { id: string; why: string }[],
    };
    e.votes.push({ verdict: r.verdict, hits: JSON.parse(r.hits), why: r.why });
    out.set(r.point_id, e);
  }
  return out;
}

/** 题库里确实没有题的细点：写一组自编单步诊断题和无提示迁移题。 */
export function gapDrillSystem(subject: string) {
  const name = subject === "数学" ? "考研数学一" : `考研 ${subject}`;
  return `你在为${name}的一个细知识点写诊断练习。题库里没有考它的题，所以要自编。输出 JSON（不要别的文字）：
{"observation":"学生没掌握它时答卷上能看到的现象","probe":{"stem":"单步诊断题，只考这个细点","answer":"最简答案","analysis":"一步一行的解答","check":"可选：只用 Math 的 JS 数值表达式"},"transfer":{"stem":"换条件的无提示迁移题，仍以它为主","answer":"…","analysis":"…","check":"…"}}
要求：
- 两道题都能用一个数、一个式子或一个短词作答，不出选择题、证明题和写代码的题。
- 迁移题不能把单步题考的那一步直接写在题面上。
- 答案写最简形式：分数写 a/b，根号写 sqrt(…)，e 写 e，π 写 pi；概念题答案不超过 15 个字。
- 只考这个细点本身，不要把难点放在别的知识上。`;
}

export function gapDrillPrompt(pointId: string) {
  const p = POINT_BY_ID.get(pointId);
  const leaf = SYLLABUS_LEAVES.find((l) => l.id === p?.leaf);
  return `细知识点：${p?.name ?? pointId}${p?.aliases.length ? `（别名：${p.aliases.join("、")}）` : ""}
所属：${leaf ? [...leaf.path, leaf.name].join(" › ") : ""}`;
}
