/**
 * 重标报告：两遍一致率、与旧归类的差异、复核页。只读，复核页写到数据目录下 relabel/。
 * pnpm --filter @vesper/tools relabel:report --db <vesper.db> --work <relabel.db> [--chapter <章前缀>] [--sample 30]
 */
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadBank } from "../relabel/bank.ts";
import { compare, confusionPairs, diffOld, reviewPage } from "../relabel/report.ts";
import { openWork, readLabels } from "../relabel/store.ts";
import { parseArgs } from "./args.ts";

const args = parseArgs(process.argv.slice(2));
if (typeof args.db !== "string" || typeof args.work !== "string")
  throw new Error("需要 --db <vesper.db> --work <relabel.db>");
const subject = typeof args.subject === "string" ? args.subject : "数学";
const chapter = typeof args.chapter === "string" ? args.chapter : "";
const sample = Number(args.sample ?? 30);
const main = new DatabaseSync(args.db, { readOnly: true });
const work = openWork(args.work);
const bank = loadBank(main, subject).filter((q) => q.chapter.startsWith(chapter));
const ids = new Set(bank.map((q) => q.id));
const pass = (n: number) => readLabels(work, n).filter((p) => ids.has(p.questionId));
const first = pass(1);
const second = pass(2);
const judged = pass(3);
const agreement = second.length ? compare(first, second) : undefined;
const old = diffOld(first, new Map(bank.map((q) => [q.id, q.oldTested])));
const low = new Set(first.filter((p) => p.confidence === "low").map((p) => p.questionId));
const failed = (
  work.prepare("SELECT question_id, error FROM done WHERE pass = 1 AND status != 'ok'").all() as {
    question_id: string;
    error: string;
  }[]
).filter((r) => ids.has(r.question_id));

const summary = {
  范围: chapter || `${subject}全部`,
  题数: bank.length,
  第一遍完成: new Set(first.map((p) => p.questionId)).size,
  第一遍小问: first.length,
  未通过: failed.length,
  低把握题: low.size,
  ...(agreement
    ? {
        两遍比较题数: agreement.questions,
        小问主考点完全一致率: Number(agreement.exactRate.toFixed(3)),
        小问同一考点一致率: Number(agreement.leafRate.toFixed(3)),
        小问近邻组算一致: Number(agreement.neighborRate.toFixed(3)),
        分歧类型: agreement.byKind,
        分歧最多的细点对: confusionPairs(first, second).slice(0, Number(args.pairs ?? 15)),
      }
    : {}),
  与旧归类: old.tally,
};
console.log(JSON.stringify(summary, null, 1));

// 复核页：全部分歧、低把握题，再随机抽一致的题供人工抽查
const byId = new Map(bank.map((q) => [q.id, q]));
const kinds = new Map(agreement?.rows.map((r) => [r.questionId, r.kind]) ?? []);
const disputed = [...kinds].filter(([, k]) => k !== "一致").map(([id]) => id);
const agreed = [...kinds].filter(([, k]) => k === "一致").map(([id]) => id);
const picked = agreed
  .map((id) => ({ id, r: Math.sin(id.length * 9301 + id.charCodeAt(0) * 49297) }))
  .sort((a, b) => a.r - b.r)
  .slice(0, sample)
  .map((x) => x.id);
// --pending：只列正式库里标为需复核的题（导入后用）
const pendingIds = args.pending
  ? new Set(
      (
        main
          .prepare("SELECT DISTINCT question_id FROM question_labels WHERE status = '需复核'")
          .all() as { question_id: string }[]
      ).map((r) => r.question_id),
    )
  : undefined;
const show = (pendingIds ? [...pendingIds] : [...new Set([...disputed, ...low, ...picked])]).filter(
  (id) => byId.has(id),
);
const html = reviewPage(
  `重标复核 · ${summary.范围}`,
  show.map((id) => {
    const q = byId.get(id) as (typeof bank)[number];
    return {
      id,
      label: `${q.paper ?? q.book ?? ""} 第${q.number ?? "?"}题`,
      stem: q.stem,
      analysis: q.analysis ?? "",
      kind: low.has(id) && kinds.get(id) === "一致" ? "低把握" : (kinds.get(id) ?? "单遍"),
      old: q.oldTested,
      passes: [first, second, judged].map((ps) => ps.filter((p) => p.questionId === id)),
    };
  }),
);
const out = join(
  dirname(args.work),
  `review-${args.pending ? "需复核-" : ""}${(chapter.split("/").pop() || subject).replace(/[、/]/g, "-")}.html`,
);
writeFileSync(out, html);
console.log(`复核页：${out}（${show.length} 题）`);
