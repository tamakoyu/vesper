/**
 * 需复核小问的人工复核：读出每题的各遍标注供对照，把“采用甲 / 采用乙 / 改成其他细点”写回正式库 question_labels，状态改为已复核。
 * 甲是第 1 遍、乙是第 2 遍；裁决是第 3 遍，特征判定是第 4、5 遍，只供参考。
 */
import type { DatabaseSync } from "node:sqlite";
import { POINTS, SYLLABUS_LEAVES } from "@vesper/core";
import { REVIEWER, readQuestionKnowledge, rowsOf } from "@vesper/db";
import { readLabels, type StoredPart, type Work } from "./store.ts";

export { applyDecision, type Decision, type LabelRow, REVIEWER, replaceRows } from "@vesper/db";

/** 复核页的数据：有需复核小问或人工复核过的题，附各遍标注、旧归类和本科目的细点目录。 */
export function reviewData(main: DatabaseSync, work: Work | undefined, subject: string) {
  const ids = (
    main
      .prepare(
        `SELECT DISTINCT l.question_id id FROM question_labels l JOIN questions q ON q.id = l.question_id
          WHERE q.subject = ? AND (l.status = '需复核' OR l.model = ? OR l.reason LIKE '模型复核%') ORDER BY q.year DESC, q.paper, CAST(q.number AS INTEGER), q.number`,
      )
      .all(subject, REVIEWER) as { id: string }[]
  ).map((r) => r.id);
  const pass = (n: number) => {
    const m = new Map<string, StoredPart[]>();
    for (const p of work ? readLabels(work, n) : [])
      m.set(p.questionId, [...(m.get(p.questionId) ?? []), p]);
    return m;
  };
  const passes = [1, 2, 3, 4, 5].map(pass);
  const old = new Map(
    readQuestionKnowledge(main, { subject, legacy: true }).map((q) => [q.id, q.tested]),
  );
  const q = main.prepare(
    "SELECT id, paper, book, number, type, stem, options, answer, analysis, has_figure FROM questions WHERE id = ?",
  );
  const slim = (ps: StoredPart[] | undefined) =>
    (ps ?? []).map((p) => ({
      part: p.part,
      tested: p.tested,
      methods: p.methods,
      pattern: p.pattern,
      evidence: p.evidence,
      low: p.confidence === "low",
      note: p.note,
    }));
  const items = ids.map((id) => {
    const r = q.get(id) as Record<string, string | number | null>;
    return {
      id,
      label: `${r.paper ?? r.book ?? ""} 第${r.number ?? "?"}题`,
      type: r.type,
      stem: r.stem,
      options: r.options ? JSON.parse(String(r.options)) : null,
      answer: r.answer,
      analysis: r.analysis,
      figure: !!r.has_figure,
      parts: rowsOf(main, id).map((x) => ({
        part: x.part,
        tested: JSON.parse(x.tested) as string[],
        methods: JSON.parse(x.methods) as string[],
        pattern: x.pattern,
        status: x.status,
        reason: x.reason,
        reviewed: x.model === REVIEWER,
        modelReviewed: x.model !== REVIEWER && !!x.reason?.startsWith("模型复核"),
      })),
      passes: {
        甲: slim(passes[0]?.get(id)),
        乙: slim(passes[1]?.get(id)),
        裁决: slim(passes[2]?.get(id)),
        特征: slim(passes[3]?.get(id)),
      },
      old: old.get(id) ?? [],
    };
  });
  const leafName = new Map(
    SYLLABUS_LEAVES.map((l) => [l.id, [...l.path.slice(-1), l.name].join(" › ")]),
  );
  const points = POINTS.filter((p) => p.subject === subject).map((p) => ({
    id: p.id,
    name: p.name,
    aliases: p.aliases,
    leaf: leafName.get(p.leaf) ?? "",
  }));
  return { subject, items, points };
}
