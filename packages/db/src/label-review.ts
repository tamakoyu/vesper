/**
 * 需复核小问的人工复核（题库页和命令行复核页共用）：把“采用甲 / 采用乙 / 改成其他细点”写回 question_labels，状态改为已复核。
 * 甲是重标工作库的第 1 遍、乙是第 2 遍。
 */
import type { DatabaseSync } from "node:sqlite";
import { POINT_BY_ID } from "@vesper/core";

/** 重标工作库（数据目录 relabel/relabel.db、relabel-408.db） */
type Work = DatabaseSync;

export interface LabelRow {
  question_id: string;
  part: string;
  ord: number;
  tested: string;
  methods: string;
  pattern: string | null;
  pattern_id: string | null;
  evidence: string | null;
  status: string;
  reason: string | null;
  version: number;
  model: string | null;
  at: number;
}

export type Decision =
  | { questionId: string; part: string; take: "甲" | "乙" }
  | { questionId: string; take: "甲" | "乙"; whole: true }
  | { questionId: string; part: string; take: "改"; tested: string[] };

const PASS = { 甲: 1, 乙: 2 } as const;
export const REVIEWER = "人工";

export const rowsOf = (main: DatabaseSync, qid: string) =>
  main
    .prepare("SELECT * FROM question_labels WHERE question_id = ? ORDER BY ord")
    .all(qid) as unknown as LabelRow[];

export const passParts = (work: Work, pass: number, qid: string) =>
  (
    work
      .prepare("SELECT * FROM labels WHERE pass = ? AND question_id = ? ORDER BY ord")
      .all(pass, qid) as Record<string, string | number>[]
  ).map((r) => ({
    part: String(r.part),
    ord: Number(r.ord),
    tested: JSON.parse(String(r.tested)) as string[],
    methods: JSON.parse(String(r.methods)) as string[],
    pattern: String(r.pattern),
    evidence: String(r.evidence),
  }));

const names = (ids: readonly string[]) =>
  ids.map((id) => POINT_BY_ID.get(id)?.name ?? id).join("、") || "（空）";

const insert = (main: DatabaseSync, r: LabelRow) =>
  main
    .prepare(
      "INSERT INTO question_labels (question_id, part, ord, tested, methods, pattern, pattern_id, evidence, status, reason, version, model, at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
    )
    .run(
      r.question_id,
      r.part,
      r.ord,
      r.tested,
      r.methods,
      r.pattern,
      r.pattern_id,
      r.evidence,
      r.status,
      r.reason,
      r.version,
      r.model,
      r.at,
    );

/** 应用一条决定，返回改动前后的该题全部小问（撤销时用改动前的恢复）。 */
export function applyDecision(main: DatabaseSync, work: Work, d: Decision, now = Date.now()) {
  const before = rowsOf(main, d.questionId);
  if (!before.length) throw new Error("正式库里没有这道题的重标结果");
  const subject = (
    main.prepare("SELECT subject FROM questions WHERE id = ?").get(d.questionId) as
      | { subject: string }
      | undefined
  )?.subject;
  const reviewed = (r: LabelRow, patch: Partial<LabelRow>): LabelRow => ({
    ...r,
    ...patch,
    status: "已复核",
    model: REVIEWER,
    at: now,
  });
  let after: LabelRow[];
  if ("whole" in d) {
    const parts = passParts(work, PASS[d.take], d.questionId);
    if (!parts.length) throw new Error(`${d.take}没有这道题的标注`);
    const keep = new Map(before.map((r) => [r.part, r]));
    const version = before[0]?.version ?? 1;
    after = parts.map((p, i) => ({
      question_id: d.questionId,
      part: p.part,
      ord: i,
      tested: JSON.stringify(p.tested),
      methods: JSON.stringify(p.methods),
      pattern: p.pattern || null,
      pattern_id: keep.get(p.part)?.pattern_id ?? null,
      evidence: p.evidence || null,
      status: "已复核",
      reason: `人工复核：整题采用${d.take}的小问划分`,
      version,
      model: REVIEWER,
      at: now,
    }));
  } else {
    const row = before.find((r) => r.part === d.part);
    if (!row) throw new Error(`这道题没有小问 ${d.part}`);
    let patch: Partial<LabelRow>;
    if (d.take === "改") {
      const tested = [...new Set(d.tested)];
      if (!tested.length || tested.length > 2) throw new Error("主考点写 1 到 2 个细点");
      const bad = tested.filter((id) => POINT_BY_ID.get(id)?.subject !== subject);
      if (bad.length) throw new Error(`不是本科目的细点：${bad.join("、")}`);
      const methods = (JSON.parse(row.methods) as string[]).filter((id) => !tested.includes(id));
      patch = {
        tested: JSON.stringify(tested),
        methods: JSON.stringify(methods),
        reason: `人工复核：改成${names(tested)}`,
      };
    } else {
      const src = passParts(work, PASS[d.take], d.questionId).find((p) => p.part === d.part);
      if (!src) throw new Error(`${d.take}没有小问 ${d.part}，用整题采用`);
      patch = {
        tested: JSON.stringify(src.tested),
        methods: JSON.stringify(src.methods),
        pattern: src.pattern || null,
        evidence: src.evidence || null,
        reason: `人工复核：采用${d.take}`,
      };
    }
    after = before.map((r) => (r.part === d.part ? reviewed(r, patch) : r));
  }
  replaceRows(main, d.questionId, after);
  return { before, after };
}

/** 把一题的小问整体换成给定的行（撤销时传改动前的行）。 */
export function replaceRows(main: DatabaseSync, qid: string, rows: readonly LabelRow[]) {
  main.exec("BEGIN IMMEDIATE");
  try {
    main.prepare("DELETE FROM question_labels WHERE question_id = ?").run(qid);
    for (const r of rows) insert(main, r);
    main.exec("COMMIT");
  } catch (err) {
    main.exec("ROLLBACK");
    throw err;
  }
}
