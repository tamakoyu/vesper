/** 两遍标注的一致率、与旧归类的差异，以及本机复核页。 */
import { POINT_BY_ID } from "@vesper/core";
import { neighborSame } from "./boundaries.ts";
import type { StoredPart } from "./store.ts";

const leaf = (id: string) => POINT_BY_ID.get(id)?.leaf ?? id;
const same = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((x) => b.includes(x));
const group = (parts: StoredPart[]) => {
  const m = new Map<string, StoredPart[]>();
  for (const p of parts) m.set(p.questionId, [...(m.get(p.questionId) ?? []), p]);
  return m;
};

export type Disagreement =
  | "小问划分不同"
  | "主考点不同但同一考点"
  | "主考点不同"
  | "近邻一致"
  | "一致";

/** 逐题比较两遍：先看小问划分，再逐小问比主考点（细点完全一致 / 只在同一考点下一致）。 */
export function compare(first: StoredPart[], second: StoredPart[]) {
  const a = group(first);
  const b = group(second);
  const rows: { questionId: string; kind: Disagreement; parts: number }[] = [];
  let parts = 0;
  let exact = 0;
  let sameLeaf = 0;
  let neighbor = 0;
  for (const [qid, pa] of a) {
    const pb = b.get(qid);
    if (!pb) continue;
    const names = (ps: StoredPart[]) => ps.map((p) => p.part).sort();
    if (!same(names(pa), names(pb))) {
      rows.push({ questionId: qid, kind: "小问划分不同", parts: pa.length });
      parts += pa.length;
      continue;
    }
    let kind: Disagreement = "一致";
    for (const p of pa) {
      const q = pb.find((x) => x.part === p.part) as StoredPart;
      parts++;
      if (same(p.tested, q.tested)) {
        exact++;
        sameLeaf++;
      } else if (neighborSame(p.tested, q.tested)) {
        neighbor++;
        sameLeaf++;
        if (kind === "一致") kind = "近邻一致";
      } else if (same([...new Set(p.tested.map(leaf))], [...new Set(q.tested.map(leaf))])) {
        sameLeaf++;
        if (kind === "一致") kind = "主考点不同但同一考点";
      } else kind = "主考点不同";
    }
    rows.push({ questionId: qid, kind, parts: pa.length });
  }
  const count = (k: Disagreement) => rows.filter((r) => r.kind === k).length;
  return {
    questions: rows.length,
    parts,
    exactRate: parts ? exact / parts : 0,
    neighborRate: parts ? (exact + neighbor) / parts : 0,
    leafRate: parts ? sameLeaf / parts : 0,
    byKind: {
      一致: count("一致"),
      近邻一致: count("近邻一致"),
      主考点不同但同一考点: count("主考点不同但同一考点"),
      主考点不同: count("主考点不同"),
      小问划分不同: count("小问划分不同"),
    },
    rows,
  };
}

/** 新标注（整题合并各小问）和旧归类的差别。 */
export function diffOld(labels: StoredPart[], old: Map<string, string[]>) {
  const rows: { questionId: string; kind: "相同" | "新增细点" | "换了细点" | "旧的没有" }[] = [];
  for (const [qid, ps] of group(labels)) {
    const now = [...new Set(ps.flatMap((p) => p.tested))];
    const before = old.get(qid) ?? [];
    rows.push({
      questionId: qid,
      kind: !before.length
        ? "旧的没有"
        : same(now, before)
          ? "相同"
          : before.every((x) => now.includes(x))
            ? "新增细点"
            : "换了细点",
    });
  }
  const tally: Record<string, number> = {};
  for (const r of rows) tally[r.kind] = (tally[r.kind] ?? 0) + 1;
  return { tally, rows };
}

const esc = (s: string) =>
  s.replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] as string,
  );
const names = (ids: readonly string[]) =>
  ids.map((id) => POINT_BY_ID.get(id)?.name ?? id).join("、") || "—";

/** 本机复核页：逐题列出题面、两遍标注和旧归类，公式用 KaTeX 渲染。只放在数据目录，不进仓库。 */
export function reviewPage(
  title: string,
  items: {
    id: string;
    label: string;
    stem: string;
    analysis: string;
    kind: string;
    old: string[];
    passes: StoredPart[][];
  }[],
) {
  const body = items
    .map(
      (q) => `<section data-kind="${esc(q.kind)}">
  <h3>${esc(q.label)} <small>${esc(q.kind)}</small></h3>
  <p class="stem">${esc(q.stem)}</p>
  <details><summary>解析</summary><p>${esc(q.analysis)}</p></details>
  <table><tr><th></th><th>小问</th><th>主考点</th><th>方法</th><th>考法</th><th>依据</th></tr>
  ${q.passes
    .flatMap((ps, i) =>
      ps.map(
        (p) =>
          `<tr><td>${i === 2 ? "裁决" : `第 ${i + 1} 遍`}</td><td>${esc(p.part)}</td><td>${esc(names(p.tested))}</td><td>${esc(names(p.methods))}</td><td>${esc(p.pattern)}</td><td>${esc(p.evidence)}${p.confidence === "low" ? " · 低把握" : ""}${p.note ? ` · ${esc(p.note)}` : ""}</td></tr>`,
      ),
    )
    .join("\n  ")}
  <tr><td>旧归类</td><td></td><td>${esc(names(q.old))}</td><td colspan="3"></td></tr></table>
</section>`,
    )
    .join("\n");
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.css">
<script defer src="https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.js"></script>
<script defer src="https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/contrib/auto-render.min.js" onload="renderMathInElement(document.body,{delimiters:[{left:'$$',right:'$$',display:true},{left:'$',right:'$',display:false}]})"></script>
<style>
:root{--ink:#1d1d1f;--ink2:#55555a;--rule:#e3e1dc;--bg:#faf9f6}
@media (prefers-color-scheme:dark){:root{--ink:#e8e6e1;--ink2:#a5a29b;--rule:#34332f;--bg:#191917}}
body{margin:0 auto;max-width:960px;padding:24px 16px;font:14px/1.6 -apple-system,"PingFang SC",sans-serif;color:var(--ink);background:var(--bg)}
section{border-top:1px solid var(--rule);padding:16px 0}h3{margin:0 0 6px;font-size:15px}small{color:var(--ink2);font-weight:400;margin-left:8px}
table{border-collapse:collapse;width:100%;font-size:13px}td,th{border-bottom:1px solid var(--rule);padding:4px 6px;text-align:left;vertical-align:top}th{color:var(--ink2);font-weight:500}
.stem{white-space:pre-wrap}details{color:var(--ink2);margin:4px 0 8px}
</style></head><body><h1 style="font-size:18px">${esc(title)}</h1>
${body}
</body></html>`;
}

/** 分歧表：两遍主考点不同的小问里，差异落在哪两个细点之间、各几次。按次数排，供补冲突组。 */
export function confusionPairs(first: StoredPart[], second: StoredPart[]) {
  const b = new Map(second.map((p) => [`${p.questionId}/${p.part}`, p]));
  const pairs = new Map<string, number>();
  const name = (id: string) => POINT_BY_ID.get(id)?.name ?? "（空）";
  for (const p of first) {
    const q = b.get(`${p.questionId}/${p.part}`);
    if (!q || same(p.tested, q.tested)) continue;
    const left = p.tested.filter((x) => !q.tested.includes(x));
    const right = q.tested.filter((x) => !p.tested.includes(x));
    for (const x of left.length ? left : [""])
      for (const y of right.length ? right : [""]) {
        const key = [name(x), name(y)].sort().join(" ↔ ");
        pairs.set(key, (pairs.get(key) ?? 0) + 1);
      }
  }
  return [...pairs].sort((x, y) => y[1] - x[1]).map(([pair, n]) => ({ pair, n }));
}
