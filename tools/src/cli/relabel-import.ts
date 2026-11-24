/**
 * 把重标工作库的结果导入正式库的 question_labels。导入前先备份正式库；已复核的小问不覆盖。
 * 两遍都做过且主考点不一致、低把握、要看图的小问记为需复核，其余为草稿。
 * 需复核的小问若有模型复核（第 6–8 遍）多数一致的结果，就采用它，记为草稿、理由写“模型复核”。
 * pnpm --filter @vesper/tools relabel:import --db <vesper.db> --work <relabel.db> [--subject 数学]
 * 先关掉夕星再导入。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { migrate } from "@vesper/db";
import { combineGap, readGapVotes } from "../relabel/gap-review.ts";
import { majority, unanimous, VOTE_ROUNDS } from "../relabel/model-review.ts";
import { openWork, readLabels } from "../relabel/store.ts";
import { parseArgs } from "./args.ts";

const args = parseArgs(process.argv.slice(2));
if (typeof args.db !== "string" || typeof args.work !== "string")
  throw new Error("需要 --db <vesper.db> --work <relabel.db>");
const main = new DatabaseSync(args.db);
main.exec(`VACUUM INTO '${args.db.replace(/'/g, "''")}.before-relabel-${Date.now()}'`);
migrate(main);
const work = openWork(args.work);
const run = (id: number) =>
  work.prepare("SELECT model, standard FROM runs WHERE id = ?").get(id) as
    | { model: string; standard: number }
    | undefined;
const runOf = new Map(
  (
    work.prepare("SELECT question_id, pass, run_id FROM done WHERE status='ok'").all() as {
      question_id: string;
      pass: number;
      run_id: number;
    }[]
  ).map((r) => [`${r.question_id}/${r.pass}`, r.run_id]),
);
const second = new Map(readLabels(work, 2).map((p) => [`${p.questionId}/${p.part}`, p]));
const third = new Map<string, ReturnType<typeof readLabels>>();
for (const p of readLabels(work, 3))
  third.set(p.questionId, [...(third.get(p.questionId) ?? []), p]);
const secondDone = new Set(readLabels(work, 2).map((p) => p.questionId));
// 冲突组特征判定跑两次（第 4、5 遍）：两次一致才采用，不一致的小问需复核
const featured = new Map(readLabels(work, 4).map((p) => [`${p.questionId}/${p.part}`, p]));
const featuredAgain = new Map(readLabels(work, 5).map((p) => [`${p.questionId}/${p.part}`, p]));
// 模型复核（第 6–8 遍）：需复核的小问 3 次独立判定，多数一致且不是低把握才采用，理由标“模型复核”
const rounds = VOTE_ROUNDS.map((ps) =>
  ps.map((n) => new Map(readLabels(work, n).map((p) => [`${p.questionId}/${p.part}`, p]))),
);
// 第一轮多数一致 → 第一轮 3 次主考点全同（含低把握，多因题面笔误、不影响考点）→ 第二轮多数一致。
// 要看图的小问第一轮没看到图，只认第二轮（附图）的结果
const reviewVote = (key: string, figure: boolean) => {
  const [r1, r2] = rounds.map((r) => r.map((m) => m.get(key)));
  const b = majority(r2 ?? []);
  if (figure)
    return b ? { label: b.label, note: `看图 ${b.of} 次判定 ${b.agree} 次一致` } : undefined;
  const a = majority(r1 ?? []);
  if (a) return { label: a.label, note: `${a.of} 次判定 ${a.agree} 次一致` };
  const u = unanimous(r1 ?? []);
  if (u) return { label: u, note: "3 次主考点相同，含低把握" };
  if (b) return { label: b.label, note: `第二轮 ${b.of} 次判定 ${b.agree} 次一致` };
  return undefined;
};
let modelReviewed = 0;
// 缺口核查：两次都判漏标、都指到同一小问的，导入时把那个细点补成主考点
const gapHits = new Map<string, string[]>();
for (const [pointId, e] of readGapVotes(work)) {
  const c = combineGap(e.votes);
  for (const h of c.hits) {
    const key = `${h.questionId}/${h.part}`;
    gapHits.set(key, [...(gapHits.get(key) ?? []), pointId]);
  }
}
let gapAdded = 0;
const patternIds = new Map(
  (
    work
      .prepare("SELECT question_id, part, pattern_id FROM pattern_map WHERE pattern_id IS NOT NULL")
      .all() as { question_id: string; part: string; pattern_id: string }[]
  ).map((r) => [`${r.question_id}/${r.part}`, r.pattern_id]),
);
const reviewed = new Set(
  (
    main.prepare("SELECT question_id FROM question_labels WHERE status = '已复核'").all() as {
      question_id: string;
    }[]
  ).map((r) => r.question_id),
);
const exists = main.prepare("SELECT 1 FROM questions WHERE id = ?");
const same = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

let imported = 0;
let review = 0;
let skipped = 0;
main.exec("BEGIN");
try {
  const byQuestion = new Map<string, ReturnType<typeof readLabels>>();
  for (const p of readLabels(work, 1))
    byQuestion.set(p.questionId, [...(byQuestion.get(p.questionId) ?? []), p]);
  const del = main.prepare("DELETE FROM question_labels WHERE question_id = ?");
  const ins = main.prepare(
    "INSERT INTO question_labels (question_id, part, ord, tested, methods, pattern, pattern_id, evidence, status, reason, version, model, at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
  );
  for (const [qid, parts] of byQuestion) {
    if (reviewed.has(qid) || !exists.get(qid)) {
      skipped++;
      continue;
    }
    const judged = third.get(qid);
    const info = run(runOf.get(`${qid}/${judged ? 3 : 1}`) ?? 0);
    const otherParts = [...second.values()].filter((p) => p.questionId === qid).map((p) => p.part);
    const splitDiffers =
      secondDone.has(qid) &&
      !same(
        parts.map((p) => p.part),
        otherParts,
      );
    del.run(qid);
    // 两遍不一致且做过裁决的题，以裁决结果为准；裁决仍低把握的才需复核
    for (const [ord, base] of (judged ?? parts).entries()) {
      const f = featured.get(`${qid}/${base.part}`);
      const again = featuredAgain.get(`${qid}/${base.part}`);
      const p = f ?? base;
      const other = second.get(`${qid}/${p.part}`);
      const reasons = [
        !judged && splitDiffers ? "两遍小问划分不同" : "",
        f && again && !same(f.tested, again.tested) ? "特征判定两次不一致" : "",
        f && !again ? "特征判定只跑成一次" : "",
        !f && !judged && other && !same(p.tested, other.tested) ? "两遍主考点不同" : "",
        p.confidence === "low" ? `低把握${p.note ? `：${p.note}` : ""}` : "",
        p.figure ? "要看图" : "",
      ].filter(Boolean);
      const voted = reasons.length
        ? reviewVote(
            `${qid}/${p.part}`,
            reasons.some((r) => r.includes("要看图")),
          )
        : undefined;
      const final = voted
        ? {
            ...p,
            tested: voted.label.tested,
            methods: voted.label.methods,
            pattern: voted.label.pattern || p.pattern,
          }
        : p;
      const missing = (gapHits.get(`${qid}/${p.part}`) ?? []).filter(
        (id) => !final.tested.includes(id),
      );
      const room = missing.slice(0, Math.max(0, 2 - final.tested.length));
      if (room.length) {
        final.tested = [...final.tested, ...room];
        final.methods = final.methods.filter((id) => !room.includes(id));
        gapAdded += room.length;
      }
      if (voted) modelReviewed++;
      else if (reasons.length) review++;
      ins.run(
        qid,
        p.part,
        ord,
        JSON.stringify(final.tested),
        JSON.stringify(final.methods),
        final.pattern || null,
        patternIds.get(`${qid}/${p.part}`) ?? null,
        final.evidence || null,
        reasons.length && !voted ? "需复核" : "草稿",
        [
          voted
            ? `模型复核（${voted.note}）；原因：${reasons.join("；")}`
            : reasons.join("；") || (f ? "冲突组特征判定" : judged ? "两遍分歧，已裁决" : ""),
          room.length ? `缺口核查补主考：${room.map((id) => id.split("#").pop()).join("、")}` : "",
        ]
          .filter(Boolean)
          .join("；") || null,
        info?.standard ?? 1,
        info?.model ?? null,
        Date.now(),
      );
      imported++;
    }
  }
  main.exec("COMMIT");
} catch (err) {
  main.exec("ROLLBACK");
  throw err;
}
// 模型复核时提到的题面或解析笔误，记进清单留给 M4 题库页勘误，不改题库原文
const typos = new Map<
  string,
  { questionId: string; paper: string; part: string; notes: string[] }
>();
const info = main.prepare("SELECT paper, book, number FROM questions WHERE id = ?");
for (const round of rounds)
  for (const m of round)
    for (const v of m.values())
      if (/笔误|有误|错位|对不上|不一致|疑为|应为/.test(v.note)) {
        const key = `${v.questionId}/${v.part}`;
        const q = info.get(v.questionId) as Record<string, string | null> | undefined;
        const e = typos.get(key) ?? {
          questionId: v.questionId,
          paper: `${q?.paper ?? q?.book ?? ""} 第${q?.number ?? "?"}题`,
          part: v.part,
          notes: [],
        };
        e.notes.push(v.note);
        typos.set(key, e);
      }
if (typos.size) {
  const file = join(dirname(args.work), "typos.json");
  const old = existsSync(file)
    ? (JSON.parse(readFileSync(file, "utf8")) as { questionId: string; part: string }[])
    : [];
  const merged = [...old.filter((o) => !typos.has(`${o.questionId}/${o.part}`)), ...typos.values()];
  writeFileSync(file, `${JSON.stringify(merged, null, 1)}\n`);
}
console.log(
  JSON.stringify(
    {
      导入小问: imported,
      模型复核采用: modelReviewed,
      其中需复核: review,
      跳过题: skipped,
      笔误清单: typos.size,
      缺口补主考: gapAdded,
    },
    null,
    1,
  ),
);
