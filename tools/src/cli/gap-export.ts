/**
 * 主考缺口核查结论导出：把工作库里的两次判定合并（一致才算，不一致记证据不足），写进 subject-packs/data/gap-review.json。
 * 人工核查过的条目（没有 by 字段的）保留不动。漏标的小问由 relabel:import 补成主考点。
 * pnpm --filter @vesper/tools gap:export --work <relabel.db> --subject 数学 [--db <vesper.db>]
 */
import { readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { POINT_BY_ID, SYLLABUS_LEAVES } from "@vesper/core";
import { combineGap, readGapVotes } from "../relabel/gap-review.ts";
import { openWork } from "../relabel/store.ts";
import { parseArgs } from "./args.ts";

const args = parseArgs(process.argv.slice(2));
if (typeof args.work !== "string") throw new Error("需要 --work <relabel.db>");
const subject = typeof args.subject === "string" ? args.subject : "数学";
const work = openWork(args.work);
const main =
  typeof args.db === "string" ? new DatabaseSync(args.db, { readOnly: true }) : undefined;
const ref = (id: string) => {
  const q = main?.prepare("SELECT paper, book, number FROM questions WHERE id = ?").get(id) as
    | Record<string, string | null>
    | undefined;
  return q ? `${q.paper ?? q.book ?? ""}/${q.number ?? "?"}` : id;
};
const file = new URL("../../../packages/subject-packs/data/gap-review.json", import.meta.url);
const data = JSON.parse(readFileSync(file, "utf8")) as {
  version: number;
  items: Record<string, unknown>[];
  adjacent: Record<string, unknown>[];
};
const ACTION: Record<string, string> = {
  漏标: "已把指到的小问补成主考点（relabel:import）。",
  仅作方法: "按方法检索能找到用到它的题；摸底时看这些题里对应的步骤。",
  仅作前置: "作为前置在相关题的步骤里取证。",
  确实缺题: "写自编单步诊断题补测（gap-drills.json）。",
  目录待补: "考研里不单独考，摸底时可以标 skip 并写明原因。",
  证据不足: "两次判定不一致，摸底时按未测处理。",
};
const leafName = new Map(SYLLABUS_LEAVES.map((l) => [l.id, l.name]));
const keep = data.items.filter((i) => !i.by || i.subject !== subject);
const added: Record<string, unknown>[] = [];
const tally: Record<string, number> = {};
for (const [pointId, e] of readGapVotes(work)) {
  const p = POINT_BY_ID.get(pointId);
  if (!p || p.subject !== subject) continue;
  if (keep.some((i) => i.point === p.name && (i.subject ?? "数学") === subject)) continue;
  const c = combineGap(e.votes);
  tally[c.verdict] = (tally[c.verdict] ?? 0) + 1;
  added.push({
    subject,
    point: p.name,
    topic: leafName.get(p.leaf) ?? "",
    verdict: c.verdict,
    reason: c.why,
    candidates: e.candidates.map((x) => ({
      ref: ref(x.id),
      id: x.id,
      step: x.why === "方法" ? "解题方法里用到它" : "题面或解析提到它",
      use: c.hits.some((h) => h.questionId === x.id) ? "主考" : "候选",
    })),
    action: ACTION[c.verdict] ?? "",
    by: "模型核查",
    hits: c.hits,
  });
}
data.items = [...keep, ...added];
data.version = Math.max(data.version, 2);
writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
console.log(JSON.stringify({ 科目: subject, 写入: added.length, 结论: tally }, null, 1));
