/**
 * 计分切换评估：同一时刻、同一批作答，分别用旧归类和重标结果算拾星，列出差异最大的考点并按题说明原因。
 * 只读，不切换计分。
 * pnpm --filter @vesper/tools score:diff --db <vesper.db> [--top 15]
 */
import { DatabaseSync } from "node:sqlite";
import {
  createScoreEngine,
  POINT_BY_ID,
  type PointClassification,
  questionKnowledge,
} from "@vesper/core";
import { loadScoreInputs } from "@vesper/db";
import { parseArgs } from "./args.ts";

const args = parseArgs(process.argv.slice(2));
if (typeof args.db !== "string") throw new Error("需要 --db <vesper.db>");
const top = Number(args.top ?? 15);
const sqlite = new DatabaseSync(args.db, { readOnly: true });
const now = Date.now();
const legacy = loadScoreInputs(sqlite);

// 重标结果：每题把非需复核小问的主考点、方法合并，替换旧的逐题归类
const labels = sqlite
  .prepare("SELECT question_id, tested, methods, status FROM question_labels")
  .all() as { question_id: string; tested: string; methods: string; status: string }[];
const relabeled: Record<string, PointClassification> = { ...legacy.pointMap };
const touched = new Set<string>();
for (const r of labels) {
  if (r.status === "需复核") continue;
  const prev = touched.has(r.question_id) ? relabeled[r.question_id] : undefined;
  const tested = [...new Set([...(prev?.tested ?? []), ...JSON.parse(r.tested)])];
  const methods = [...new Set([...(prev?.methods ?? []), ...JSON.parse(r.methods)])].filter(
    (id) => !tested.includes(id),
  );
  relabeled[r.question_id] = { tested, methods, empty: !tested.length };
  touched.add(r.question_id);
}

type Leaf = { id: string; name: string; points: number; score: number; n: number };
const leaves = (pointMap: Record<string, PointClassification>) => {
  const e = createScoreEngine({ ...legacy, pointMap }, { now: () => now }).evaluate();
  const out = new Map<string, Leaf>();
  for (const s of e.subjects)
    for (const m of s.modules)
      for (const c of m.chapters)
        for (const l of c.leaves)
          out.set(l.id, { id: l.id, name: l.name, points: l.points, score: l.score, n: l.n });
  return { total: e.total, out };
};
const before = leaves(legacy.pointMap);
const after = leaves(relabeled);

const leafOf = (ids: readonly string[] | undefined) =>
  [...new Set((ids ?? []).map((id) => POINT_BY_ID.get(id)?.leaf).filter(Boolean))] as string[];
const answered = new Map(
  (
    sqlite
      .prepare("SELECT question_id, count(*) n FROM answer_events GROUP BY question_id")
      .all() as { question_id: string; n: number }[]
  ).map((r) => [r.question_id, r.n]),
);
const info = sqlite.prepare("SELECT source, paper, book, number FROM questions WHERE id = ?");

const rows = [...before.out.values()]
  .map((b) => {
    const a = after.out.get(b.id) as Leaf;
    return { ...b, scoreAfter: a.score, pointsAfter: a.points, nAfter: a.n, d: a.score - b.score };
  })
  .sort(
    (x, y) =>
      Math.abs(y.d) - Math.abs(x.d) ||
      Math.abs(y.pointsAfter - y.points) - Math.abs(x.pointsAfter - x.points),
  );

// 和计分一样解析归类：逐题核对表优先，否则用逐题归类
const bankById = new Map(legacy.bank.map((q) => [q.id, q]));
const testedWith = (qid: string, map: Record<string, PointClassification>) => {
  const q = bankById.get(qid);
  return q ? questionKnowledge(q, map).tested : [];
};
const realCount = (leaf: string, map: Record<string, PointClassification>) =>
  legacy.bank.filter(
    (q) =>
      q.source === "真题" &&
      (q.subject === "数学" || q.subject === "408") &&
      leafOf(testedWith(q.id, map)).includes(leaf),
  ).length;

const explain = (leaf: string) => {
  const moved: string[] = [];
  for (const qid of touched) {
    const was = leafOf(testedWith(qid, legacy.pointMap));
    const now2 = leafOf(testedWith(qid, relabeled));
    const inBefore = was.includes(leaf);
    const inAfter = now2.includes(leaf);
    if (inBefore === inAfter || !answered.has(qid)) continue;
    const q = info.get(qid) as Record<string, string> | undefined;
    const short = (ls: string[]) => ls.map((l) => l.split("/").pop()).join("、") || "（无）";
    moved.push(
      `${q?.paper ?? q?.book ?? ""} 第${q?.number ?? "?"}题（作答 ${answered.get(qid)} 次）：${short(was)} → ${short(now2)}`,
    );
  }
  return moved.slice(0, 6);
};

const round = (x: number) => Math.round(x * 100) / 100;
console.log(
  JSON.stringify(
    {
      拾星总分: {
        旧归类: round(before.total),
        重标: round(after.total),
        差: round(after.total - before.total),
      },
      分数变化的考点数: rows.filter((r) => Math.abs(r.d) >= 0.01).length,
      分值变化超过一分的考点数: rows.filter((r) => Math.abs(r.pointsAfter - r.points) >= 1).length,
      变化最大的考点: rows.slice(0, top).map((r) => ({
        考点: r.id.split("/").slice(-2).join(" · "),
        分数: `${round(r.score)} → ${round(r.scoreAfter)}`,
        分值: `${round(r.points)} → ${round(r.pointsAfter)}`,
        计入作答: `${r.n} → ${r.nAfter}`,
        主考它的真题: `${realCount(r.id, legacy.pointMap)} → ${realCount(r.id, relabeled)}`,
        归类变了的已做题: explain(r.id),
      })),
    },
    null,
    1,
  ),
);
