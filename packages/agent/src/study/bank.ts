/**
 * 题库页：完成情况格子、按考点 / 考法 / 方法筛题、题目详情（按小问的标注、来源、复核）、题面勘误。
 * 标注统一由 readQuestionKnowledge 读（和计分、会话、练习同一份），这里只负责组装给页面。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { type AnswerResult, POINT_BY_ID, SYLLABUS_LEAVES } from "@vesper/core";
import {
  applyDecision,
  type Decision,
  type LabelRow,
  passParts,
  readQuestionKnowledge,
  replaceRows,
  rowsOf,
} from "@vesper/db";

/* ───────── 公用 ───────── */

/** 一次作答的结果在格子里怎么显示：对 / 部分对 / 错 */
export type Mark = "ok" | "half" | "bad";
export const markOf = (r: AnswerResult): Mark =>
  r === "correct" ? "ok" : r === "hinted" || r === "partial" ? "half" : "bad";

const LEAF_BY_ID = new Map(SYLLABUS_LEAVES.map((l) => [l.id, l]));

/** 细点的显示信息：名字、所属考点、章 */
export function pointInfo(id: string) {
  const p = POINT_BY_ID.get(id);
  const leaf = p ? LEAF_BY_ID.get(p.leaf) : undefined;
  return {
    id,
    name: p?.name ?? id.split("#").pop() ?? id,
    leaf: leaf?.name ?? "",
    chapter: leaf?.path.at(-1) ?? "",
  };
}

const json = <T>(v: unknown, d: T): T => {
  if (typeof v !== "string") return d;
  try {
    return JSON.parse(v) as T;
  } catch {
    return d;
  }
};

/** 卷内题号排序：「12」「第一(2)题」都按出现的第一个数排 */
export const numKey = (n: string | null) => {
  const m = /\d+/.exec(String(n ?? ""));
  return m ? Number(m[0]) : 9999;
};

/* ───────── 勘误清单 ───────── */

export interface TypoItem {
  questionId: string;
  paper: string;
  part: string;
  notes: string[];
}
export interface TypoState {
  status: "fixed" | "dismissed";
  at: number;
  fixId?: string;
  before?: {
    stem: string;
    answer: string | null;
    analysis: string | null;
    options?: string | null;
    score?: number | null;
  };
}
export interface QuestionEdit {
  stem?: string;
  answer?: string | null;
  analysis?: string | null;
  options?: { key: string; text: string }[];
  score?: number | null;
}
export { TYPO_SETTING } from "@vesper/db";

/** 数据目录 relabel/typos.json：模型复核时提到的题面笔误（一题可能有几个小问，合并成一条） */
export function readTypos(dataDir: string | undefined): TypoItem[] {
  if (!dataDir) return [];
  const file = join(dataDir, "relabel", "typos.json");
  if (!existsSync(file)) return [];
  const raw = json<TypoItem[]>(readFileSync(file, "utf8"), []);
  const byQ = new Map<string, TypoItem>();
  for (const t of raw) {
    const hit = byQ.get(t.questionId);
    if (hit) {
      hit.part = hit.part === t.part ? hit.part : `${hit.part}、${t.part}`;
      hit.notes.push(...t.notes);
    } else byQ.set(t.questionId, { ...t, notes: [...t.notes] });
  }
  return [...byQ.values()];
}

/* ───────── 题库索引（格子图和筛选用） ───────── */

export interface BankQuestionRow {
  id: string;
  source: string;
  paper: string | null;
  year: number | null;
  number: string | null;
  book: string | null;
  type: string;
  score: number | null;
  /** 下标指向 points */
  tested: number[];
  methods: number[];
  /** 下标指向 patterns */
  patterns: number[];
  /** 做过几次 */
  count: number;
  last: Mark | null;
  lastAt: number | null;
  /** 在错题本里（没归档） */
  mistake: boolean;
  /** 错题到期 */
  due: boolean;
  /** 有需复核的小问 */
  review: boolean;
  /** 有待勘误的笔误 */
  typo: boolean;
}

export interface BankIndex {
  subject: string;
  questions: BankQuestionRow[];
  points: { id: string; name: string; leaf: string; chapter: string }[];
  patterns: { id: string; name: string }[];
  counts: { review: number; typo: number };
}

export function bankIndex(
  sqlite: DatabaseSync,
  subject: string,
  opts: { typos: TypoItem[]; typoState: Record<string, TypoState>; now?: number },
): BankIndex {
  const now = opts.now ?? Date.now();
  const rows = sqlite
    .prepare(
      `SELECT id, source, paper, year, number, book, type, score FROM questions
        WHERE subject = ? AND source IN ('真题','习题') ORDER BY rowid`,
    )
    .all(subject) as {
    id: string;
    source: string;
    paper: string | null;
    year: number | null;
    number: string | null;
    book: string | null;
    type: string;
    score: number | null;
  }[];
  const know = new Map(readQuestionKnowledge(sqlite, { subject }).map((k) => [k.id, k]));
  const events = new Map<string, { count: number; last: AnswerResult; at: number }>();
  for (const e of sqlite
    .prepare(
      `SELECT e.question_id q, e.result r, e.at FROM answer_events e JOIN questions q ON q.id = e.question_id
        WHERE q.subject = ? ORDER BY e.at`,
    )
    .all(subject) as { q: string; r: AnswerResult; at: number }[]) {
    const x = events.get(e.q);
    events.set(e.q, { count: (x?.count ?? 0) + 1, last: e.r, at: e.at });
  }
  const mistakes = new Map(
    (
      sqlite.prepare("SELECT question_id q, due FROM mistakes WHERE archived = 0").all() as {
        q: string;
        due: number;
      }[]
    ).map((m) => [m.q, m.due]),
  );
  const typoIds = new Set(
    opts.typos.filter((t) => !opts.typoState[t.questionId]).map((t) => t.questionId),
  );

  const pointIdx = new Map<string, number>();
  const points: BankIndex["points"] = [];
  const pi = (id: string) => {
    let i = pointIdx.get(id);
    if (i === undefined) {
      i = points.length;
      pointIdx.set(id, i);
      points.push(pointInfo(id));
    }
    return i;
  };
  // 考法：同一个 patternId 下出现最多的那句说法当名字
  const patText = new Map<string, Map<string, number>>();
  const patIdx = new Map<string, number>();
  const patIds: string[] = [];
  const pt = (id: string, text: string | null) => {
    let i = patIdx.get(id);
    if (i === undefined) {
      i = patIds.length;
      patIdx.set(id, i);
      patIds.push(id);
    }
    if (text) {
      const m = patText.get(id) ?? new Map<string, number>();
      patText.set(id, m);
      m.set(text, (m.get(text) ?? 0) + 1);
    }
    return i;
  };

  let review = 0;
  const questions = rows.map((r): BankQuestionRow => {
    const k = know.get(r.id);
    const ev = events.get(r.id);
    const due = mistakes.get(r.id);
    const isReview = !!k?.parts.some((p) => p.status === "需复核");
    if (isReview) review++;
    const patterns = new Set<number>();
    for (const p of k?.parts ?? [])
      if (p.status !== "需复核" && p.patternId) patterns.add(pt(p.patternId, p.pattern));
    return {
      ...r,
      tested: (k?.tested ?? []).map(pi),
      methods: (k?.methods ?? []).map(pi),
      patterns: [...patterns],
      count: ev?.count ?? 0,
      last: ev ? markOf(ev.last) : null,
      lastAt: ev?.at ?? null,
      mistake: due !== undefined,
      due: due !== undefined && due <= now,
      review: isReview,
      typo: typoIds.has(r.id),
    };
  });
  const patterns = patIds.map((id) => {
    const m = patText.get(id);
    const name = m ? [...m.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] : undefined;
    return { id, name: name ?? id };
  });
  const typo = questions.filter((q) => q.typo).length;
  return { subject, questions, points, patterns, counts: { review, typo } };
}

/* ───────── 题目详情 ───────── */

export interface LabelCandidate {
  /** 给出这个结果的几遍：甲 = 第 1 遍，乙 = 第 2 遍，裁决 = 第 3 遍（结果相同的合成一条） */
  who: ("甲" | "乙" | "裁决")[];
  tested: { id: string; name: string }[];
  methods: { id: string; name: string }[];
  pattern: string;
  /** 模型复核（第 6–11 遍）里有几次给出同样的主考点 */
  votes: number;
  /** 模型复核一共判了几次 */
  of: number;
}

export interface QuestionDetail {
  id: string;
  subject: string;
  source: string;
  paper: string | null;
  year: number | null;
  number: string | null;
  book: string | null;
  part: string | null;
  type: string;
  score: number | null;
  stem: string;
  options: { key: string; text: string }[] | null;
  answer: string | null;
  analysis: string | null;
  answerSource: string | null;
  analysisSource: string | null;
  material: { key: string; kind: string; body: string } | null;
  figures: { kind: string; path: string }[];
  figureMissing: boolean;
  /** 计分和教学实际用的归类来源：已核对 / 重标 / AI归类 … */
  knowledgeStatus: string;
  labels: {
    part: string;
    tested: { id: string; name: string; leaf: string }[];
    methods: { id: string; name: string }[];
    pattern: string | null;
    status: "草稿" | "已复核" | "需复核";
    /** 来源说明，如「两遍一致」「裁决」「模型复核」「人工采用甲」 */
    source: string;
    reason: string | null;
    candidates: LabelCandidate[];
  }[];
  /** 没有按小问重标时，用旧归类 */
  legacy: { tested: { id: string; name: string }[]; methods: { id: string; name: string }[] };
  typo: (TypoItem & { state?: TypoState }) | null;
  history: {
    at: number;
    result: AnswerResult;
    context: string;
    label: string | null;
    sessionId: string | null;
    score: number | null;
    maxScore: number | null;
  }[];
  mistake: { id: string; due: number; reps: number; errorType: string | null } | null;
}

/** 标注来源的说法：从 reason / model 推出来，给人看 */
export function labelSource(status: string, reason: string | null, model: string | null) {
  const r = reason ?? "";
  if (model === "人工") return r.replace(/^人工复核：/, "人工") || "人工复核";
  if (r.startsWith("模型复核")) return status === "需复核" ? "模型复核未定" : "模型复核";
  if (r.includes("缺口核查")) return "缺口核查补主考";
  if (r.startsWith("两遍分歧，已裁决")) return "裁决";
  if (r.startsWith("冲突组特征判定")) return "冲突组特征判定";
  if (status === "需复核") {
    if (r.startsWith("低把握")) return "低把握";
    if (r.includes("看图")) return "要看图";
    if (r.startsWith("两遍")) return "两遍不一致";
    if (r.includes("特征判定")) return "特征判定不一致";
    return "需复核";
  }
  return r ? r.split("；")[0] || "两遍一致" : "两遍一致";
}

const named = (ids: readonly string[]) => ids.map((id) => ({ id, name: pointInfo(id).name }));

export function questionDetail(
  sqlite: DatabaseSync,
  id: string,
  opts: {
    work?: DatabaseSync | undefined;
    typos: TypoItem[];
    typoState: Record<string, TypoState>;
  },
): QuestionDetail | null {
  const q = sqlite
    .prepare(
      `SELECT q.*, m.key m_key, m.kind m_kind, m.body m_body FROM questions q
         LEFT JOIN materials m ON m.id = q.material_id WHERE q.id = ?`,
    )
    .get(id) as Record<string, unknown> | undefined;
  if (!q) return null;
  const k = readQuestionKnowledge(sqlite, { questionId: id })[0];
  const rows = rowsOf(sqlite, id);
  const pass = (n: number) => (opts.work ? passParts(opts.work, n, id) : []);
  const passes = { 甲: pass(1), 乙: pass(2), 裁决: pass(3) };
  const reviews = [6, 7, 8, 9, 10, 11].map(pass);
  const setKey = (ids: readonly string[]) => [...ids].sort().join("|");
  const labels = rows.map((r) => {
    const tested = json<string[]>(r.tested, []);
    const candidates: LabelCandidate[] = [];
    if (r.status === "需复核") {
      const votes = reviews.flatMap((ps) => ps.filter((x) => x.part === r.part));
      for (const who of ["甲", "乙", "裁决"] as const) {
        const p = passes[who].find((x) => x.part === r.part);
        if (!p) continue;
        const key = setKey(p.tested);
        const hit = candidates.find((c) => setKey(c.tested.map((t) => t.id)) === key);
        if (hit) hit.who.push(who);
        else
          candidates.push({
            who: [who],
            tested: named(p.tested),
            methods: named(p.methods),
            pattern: p.pattern,
            votes: votes.filter((v) => setKey(v.tested) === key).length,
            of: votes.length,
          });
      }
    }
    return {
      part: r.part,
      tested: tested.map((t) => {
        const i = pointInfo(t);
        return { id: t, name: i.name, leaf: i.leaf };
      }),
      methods: named(json<string[]>(r.methods, [])),
      pattern: r.pattern,
      status: r.status as "草稿" | "已复核" | "需复核",
      source: labelSource(r.status, r.reason, r.model),
      reason: r.reason,
      candidates,
    };
  });
  const typo = opts.typos.find((t) => t.questionId === id);
  const history = (
    sqlite
      .prepare(
        `SELECT at, result, context, source_label, session_id, score, max_score FROM answer_events
          WHERE question_id = ? ORDER BY at DESC`,
      )
      .all(id) as Record<string, unknown>[]
  ).map((e) => ({
    at: Number(e.at),
    result: e.result as AnswerResult,
    context: String(e.context),
    label: (e.source_label as string | null) ?? null,
    sessionId: (e.session_id as string | null) ?? null,
    score: e.score == null ? null : Number(e.score),
    maxScore: e.max_score == null ? null : Number(e.max_score),
  }));
  const m = sqlite
    .prepare(
      "SELECT id, due, reps, error_type FROM mistakes WHERE question_id = ? AND archived = 0",
    )
    .get(id) as { id: string; due: number; reps: number; error_type: string | null } | undefined;
  return {
    id,
    subject: String(q.subject),
    source: String(q.source),
    paper: (q.paper as string | null) ?? null,
    year: q.year == null ? null : Number(q.year),
    number: (q.number as string | null) ?? null,
    book: (q.book as string | null) ?? null,
    part: (q.part as string | null) ?? null,
    type: String(q.type),
    score: q.score == null ? null : Number(q.score),
    stem: String(q.stem ?? ""),
    options: json<{ key: string; text: string }[] | null>(q.options, null),
    answer: (q.answer as string | null) ?? null,
    analysis: (q.analysis as string | null) ?? null,
    answerSource: (q.answer_source as string | null) ?? null,
    analysisSource: (q.analysis_source as string | null) ?? null,
    material: q.m_body
      ? { key: String(q.m_key), kind: String(q.m_kind), body: String(q.m_body) }
      : null,
    figures: (
      sqlite
        .prepare(
          "SELECT kind, path FROM question_assets WHERE question_id = ? AND kind != 'page' ORDER BY ord",
        )
        .all(id) as { kind: string; path: string }[]
    ).map((f) => ({ kind: f.kind, path: f.path })),
    figureMissing: !!q.figure_missing,
    knowledgeStatus: k?.status ?? "待核对",
    labels,
    legacy: { tested: named(k?.tested ?? []), methods: named(k?.methods ?? []) },
    typo:
      typo || opts.typoState[id]
        ? {
            ...(typo ?? { questionId: id, paper: "", part: "整题", notes: [] }),
            ...(opts.typoState[id] ? { state: opts.typoState[id] } : {}),
          }
        : null,
    history,
    mistake: m ? { id: m.id, due: m.due, reps: m.reps, errorType: m.error_type } : null,
  };
}

/* ───────── 复核：采用甲 / 乙 / 改成其他细点 ───────── */

/** 应用一条复核决定，记进 relabel/review-decisions.jsonl（和命令行复核页同一份），返回改动前的行供撤销。 */
export function reviewLabel(
  sqlite: DatabaseSync,
  work: DatabaseSync | undefined,
  dataDir: string | undefined,
  d: Decision,
  now = Date.now(),
): LabelRow[] {
  if (d.take !== "改" && !work) throw new Error("找不到这科的重标工作库，只能改成其他细点");
  // “改成其他细点”不读工作库，给一个空库对象也不会用到
  const { before, after } = applyDecision(sqlite, work ?? sqlite, d, now);
  logDecision(dataDir, { at: now, decision: d, before, after });
  return before;
}

export function undoReview(
  sqlite: DatabaseSync,
  dataDir: string | undefined,
  questionId: string,
  before: LabelRow[],
) {
  replaceRows(sqlite, questionId, before);
  logDecision(dataDir, { at: Date.now(), undo: questionId });
}

function logDecision(dataDir: string | undefined, entry: unknown) {
  if (!dataDir) return;
  const dir = join(dataDir, "relabel");
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, "review-decisions.jsonl"), `${JSON.stringify(entry)}\n`);
}

/* ───────── 编辑题目：保留上次修改前的内容 ───────── */

export function fixTypo(
  sqlite: DatabaseSync,
  dataDir: string | undefined,
  id: string,
  patch: QuestionEdit,
  now = Date.now(),
  ai?: { source: "ai"; reason: string; fixId: string },
): TypoState {
  const q = sqlite
    .prepare("SELECT stem, answer, analysis, options, score FROM questions WHERE id = ?")
    .get(id) as Required<NonNullable<TypoState["before"]>> | undefined;
  if (!q) throw new Error("找不到这道题");
  if (patch.stem !== undefined && typeof patch.stem !== "string") throw new Error("题干必须是文本");
  if ([patch.answer, patch.analysis].some((text) => text != null && typeof text !== "string"))
    throw new Error("答案和解析必须是文本或留空");
  if (patch.score != null && (!Number.isFinite(patch.score) || patch.score < 0))
    throw new Error("分值必须是非负数");
  if (patch.options !== undefined) {
    const original = json<QuestionEdit["options"]>(q.options, []) ?? [];
    if (
      !Array.isArray(patch.options) ||
      patch.options.length !== original.length ||
      patch.options.some(
        (o, i) => o?.key !== original[i]?.key || typeof o?.text !== "string" || !o.text.trim(),
      )
    )
      throw new Error("请保留原有选项编号并填完整各项内容");
  }
  const next = {
    stem: patch.stem ?? q.stem,
    answer: patch.answer === undefined ? q.answer : patch.answer,
    analysis: patch.analysis === undefined ? q.analysis : patch.analysis,
    options: patch.options === undefined ? q.options : JSON.stringify(patch.options),
    score: patch.score === undefined ? q.score : patch.score,
  };
  if (!next.stem.trim()) throw new Error("题干不能是空的");
  sqlite
    .prepare(
      "UPDATE questions SET stem = ?, answer = ?, analysis = ?, options = ?, score = ?, updated_at = ? WHERE id = ?",
    )
    .run(next.stem, next.answer, next.analysis, next.options, next.score, now, id);
  if (dataDir) {
    const dir = join(dataDir, "relabel");
    mkdirSync(dir, { recursive: true });
    appendFileSync(
      join(dir, "typo-fixes.jsonl"),
      `${JSON.stringify({ at: now, questionId: id, before: q, after: next, ...ai })}\n`,
    );
  }
  return { status: "fixed", at: now, before: q, ...(ai && { fixId: ai.fixId }) };
}

/** 撤销勘误：恢复原文 */
export function restoreText(
  sqlite: DatabaseSync,
  id: string,
  before: NonNullable<TypoState["before"]>,
) {
  sqlite
    .prepare(`UPDATE questions SET stem = ?, answer = ?, analysis = ?,
      options = CASE WHEN ? THEN ? ELSE options END,
      score = CASE WHEN ? THEN ? ELSE score END,
      updated_at = ? WHERE id = ?`)
    .run(
      before.stem,
      before.answer,
      before.analysis,
      Number("options" in before),
      before.options ?? null,
      Number("score" in before),
      before.score ?? null,
      Date.now(),
      id,
    );
}

/** 题库页筛选候选：本科目的全部细点（改成其他细点时用） */
export function subjectPoints(subject: string) {
  return [...POINT_BY_ID.values()]
    .filter((p) => p.subject === subject)
    .map((p) => ({ ...pointInfo(p.id), aliases: p.aliases }));
}
