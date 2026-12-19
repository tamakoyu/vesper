/**
 * 错题本（移植自插件 mistakes 页和 backend 的 mistakes.* 接口）：
 * 列表和筛选、今日重做（点选 / 手写 / 拍照，判分后按 FSRS 自评定下次）、讲题记录（会话里的批改表）、拍照录入纸质书上的错题。
 * 每次重做都是一条作答事件（context = redo，mistake_id 指向错题），和题库、练习、会话用同一份标注。
 */
import type { DatabaseSync } from "node:sqlite";
import { type AnswerResult, fsrs, newId } from "@vesper/core";
import { type Database, type ImportedReviewItem, MistakesRepo } from "@vesper/db";
import type { ImageRef } from "../files.ts";
import { correctedScore } from "../score-input.ts";
import { askJson } from "./llm.ts";
import {
  type Answer,
  correctChoiceOf,
  type ExamQuestion,
  GENERAL_ERRORS,
  type GradeDeps,
  gradeOne,
} from "./practice.ts";

type Row = Record<string, unknown>;
type RedoVariant = NonNullable<typeof import("@vesper/db").mistakes.$inferSelect["redoVariant"]>;
const json = <T>(v: unknown, d: T): T => {
  if (typeof v !== "string") return (v as T) ?? d;
  try {
    return JSON.parse(v) as T;
  } catch {
    return d;
  }
};

export interface MistakeItem {
  id: string;
  questionId: string;
  redoVariant?: boolean;
  subject: string;
  type: string;
  stem: string;
  options: { key: string; text: string }[] | null;
  /** 「2021 数学一 第 3 题」「张宇1000题 第 12 题」，会话里出的题没有 */
  where: string | null;
  /** 在哪里记下的：快练 / 学习模式 / 讲题 / 拍照录入 … */
  source: string | null;
  topic: string | null;
  errorType: string | null;
  diagnosis: string | null;
  learnerAnswer: string | null;
  due: number;
  reps: number;
  lapses: number;
  state: string;
  lastReview: number | null;
  archived: boolean;
  createdAt: number;
  figures: string[];
}

const whereOf = (r: Row) => {
  const n = r.number ? String(r.number) : "";
  const num = /^\d+$/.test(n) ? `第 ${n} 题` : n;
  if (r.paper) return `${r.paper} ${num}`.trim();
  if (r.book) return `${r.book} ${num}`.trim();
  return null;
};

export function listMistakes(sqlite: DatabaseSync, opts: { archived?: boolean } = {}) {
  return (
    sqlite
      .prepare(
        `SELECT m.*, q.subject, q.type, q.stem, q.options, q.paper, q.book, q.number,
           (SELECT json_group_array(path) FROM question_assets a WHERE a.question_id = q.id AND a.kind != 'page') figs
           FROM mistakes m JOIN questions q ON q.id = m.question_id
          WHERE m.archived = ? ORDER BY m.due`,
      )
      .all(opts.archived ? 1 : 0) as Row[]
  ).map((r): MistakeItem => {
    const variant = json<RedoVariant | null>(r.redo_variant, null);
    return {
      id: String(r.id),
      questionId: String(r.question_id),
      ...(variant && { redoVariant: true }),
      subject: String(r.subject),
      type: variant ? "单选" : String(r.type),
      stem: variant?.stem ?? String(r.stem),
      options: variant?.options ?? json(r.options, null),
      where: whereOf(r),
      source: (r.source as string) ?? null,
      topic: (r.topic as string) ?? null,
      errorType: (r.error_type as string) ?? null,
      diagnosis: (r.diagnosis as string) ?? null,
      learnerAnswer: (r.learner_answer as string) ?? null,
      due: Number(r.due),
      reps: Number(r.reps),
      lapses: Number(r.lapses),
      state: String(r.state),
      lastReview: r.last_review == null ? null : Number(r.last_review),
      archived: !!r.archived,
      createdAt: Number(r.created_at),
      figures: json<string[]>(r.figs, []),
    };
  });
}

function redoQuestion(sqlite: DatabaseSync, mistakeId: string) {
  const m = sqlite
    .prepare(
      `SELECT m.*, q.subject, q.type, q.stem, q.options, q.answer, q.analysis, q.score, q.paper, q.number, q.book,
         (SELECT json_group_array(path) FROM question_assets a WHERE a.question_id = q.id AND a.kind != 'page') figs
         FROM mistakes m JOIN questions q ON q.id = m.question_id WHERE m.id = ?`,
    )
    .get(mistakeId) as Row | undefined;
  if (!m) throw new Error("找不到这道错题");
  const variant = json<RedoVariant | null>(m.redo_variant, null);
  const q: ExamQuestion & { answer: string | null; analysis: string | null } = {
    id: String(m.question_id),
    subject: String(m.subject),
    paper: (m.paper as string) ?? null,
    number: (m.number as string) ?? null,
    book: (m.book as string) ?? null,
    type: variant ? "单选" : String(m.type),
    score: m.score == null ? null : Number(m.score),
    stem: variant?.stem ?? String(m.stem),
    options: variant?.options ?? json(m.options, null),
    material: null,
    figures: json<string[]>(m.figs, []),
    answer: variant?.answer ?? (m.answer as string) ?? null,
    analysis: variant ? null : ((m.analysis as string) ?? null),
  };
  return { m, q };
}

function redoReference(q: ReturnType<typeof redoQuestion>["q"]) {
  return {
    answer: q.answer,
    analysis: q.analysis,
    correctChoices: q.options?.length ? correctChoiceOf(q) : "",
  };
}

export function revealRedo(sqlite: DatabaseSync, mistakeId: string) {
  return redoReference(redoQuestion(sqlite, mistakeId).q);
}

/** 重做一道：判分、记一条作答事件（还没评分，评完才改 FSRS） */
export async function checkRedo(
  database: Database,
  deps: GradeDeps,
  mistakeId: string,
  answer: Answer,
  ink: { strokes: number[][][]; width: number; height: number } | null,
  now = Date.now(),
  signal?: AbortSignal,
) {
  const sqlite = database.sqlite;
  const { m, q } = redoQuestion(sqlite, mistakeId);
  // 上次的错因也交给判分：看这次有没有改过来
  const analysis =
    !q.options?.length && (m.error_type || m.diagnosis)
      ? `${q.analysis ?? ""}\n\n（学生上次的错因：${m.error_type ?? ""} ${m.diagnosis ?? ""}）`
      : q.analysis;
  const g = await gradeOne(deps, { ...q, analysis }, answer, signal);
  let inkId: string | null = null;
  if (ink?.strokes.length) {
    inkId = newId(now);
    sqlite
      .prepare(
        "INSERT INTO ink (id, strokes, width, height, device, created_at) VALUES (?,?,?,?,?,?)",
      )
      .run(inkId, JSON.stringify(ink.strokes), ink.width, ink.height, "desktop", now);
  }
  let eventId: string | null = null;
  if (g.result) {
    eventId = newId(now);
    sqlite
      .prepare(
        `INSERT INTO answer_events (id, question_id, at, result, score, max_score, answer_text, answer_choice, ink_id, photo_path,
           feedback, context, source_label, mistake_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        eventId,
        q.id,
        now,
        g.result,
        g.max ? g.score : null,
        g.max || null,
        answer.text?.trim() || null,
        answer.choice || null,
        inkId,
        answer.images?.[0]?.path ?? null,
        g.feedback || null,
        "redo",
        "错题重做",
        mistakeId,
      );
  }
  return {
    result: g.result,
    feedback: g.feedback,
    score: g.score,
    max: g.max,
    eventId,
    ...redoReference(q),
  };
}

/** 学生纠正重做的判分（改作答事件，没判过的补一条） */
export function correctRedo(
  sqlite: DatabaseSync,
  mistakeId: string,
  eventId: string | null,
  result: AnswerResult,
  now = Date.now(),
) {
  if (eventId) {
    const event = sqlite
      .prepare("SELECT score,max_score FROM answer_events WHERE id=? AND mistake_id=?")
      .get(eventId, mistakeId);
    if (!event) throw new Error("找不到这道错题的重做记录");
    sqlite
      .prepare("UPDATE answer_events SET result=?,score=?,note=? WHERE id=? AND mistake_id=?")
      .run(result, correctedScore(result, event), "学生纠正了判分", eventId, mistakeId);
    return eventId;
  }
  const m = sqlite.prepare("SELECT question_id FROM mistakes WHERE id = ?").get(mistakeId) as
    | { question_id: string }
    | undefined;
  if (!m) throw new Error("找不到这道错题");
  const id = newId(now);
  sqlite
    .prepare(
      "INSERT INTO answer_events (id, question_id, at, result, context, source_label, mistake_id, note) VALUES (?,?,?,?,?,?,?,?)",
    )
    .run(id, m.question_id, now, result, "redo", "错题重做", mistakeId, "学生自己判的");
  return id;
}

export interface FsrsBefore {
  state: string;
  due: number;
  stability: number;
  fsrs_difficulty: number;
  reps: number;
  lapses: number;
  last_review: number | null;
  last_rating: number | null;
}

/** 自评：没会 1 / 吃力 2 / 会了 3 / 很熟 4。返回下次时间和改动前的状态（撤销用） */
export async function rateMistake(
  database: Database,
  mistakeId: string,
  rating: number,
  eventId: string | null,
  now = Date.now(),
) {
  const before = database.sqlite
    .prepare(
      "SELECT state, due, stability, fsrs_difficulty, reps, lapses, last_review, last_rating FROM mistakes WHERE id = ?",
    )
    .get(mistakeId) as FsrsBefore | undefined;
  if (!before) throw new Error("找不到这道错题");
  const c = await new MistakesRepo(database.db).review(mistakeId, rating, { eventId, at: now });
  const review = database.sqlite
    .prepare("SELECT id FROM mistake_reviews WHERE mistake_id = ? ORDER BY at DESC LIMIT 1")
    .get(mistakeId) as { id: string };
  return { due: c.due, before, reviewId: review.id };
}

export function undoRate(
  sqlite: DatabaseSync,
  mistakeId: string,
  before: FsrsBefore,
  reviewId: string,
) {
  sqlite
    .prepare(
      `UPDATE mistakes SET state = ?, due = ?, stability = ?, fsrs_difficulty = ?, reps = ?, lapses = ?, last_review = ?, last_rating = ?
        WHERE id = ?`,
    )
    .run(
      before.state,
      before.due,
      before.stability,
      before.fsrs_difficulty,
      before.reps,
      before.lapses,
      before.last_review,
      before.last_rating,
      mistakeId,
    );
  sqlite
    .prepare("DELETE FROM mistake_reviews WHERE id = ? AND mistake_id = ?")
    .run(reviewId, mistakeId);
}

/** 按现在的状态，四种评分各会把下次排到几天后（按钮上显示） */
export function previewIntervals(sqlite: DatabaseSync, mistakeId: string, now = Date.now()) {
  const m = sqlite.prepare("SELECT * FROM mistakes WHERE id = ?").get(mistakeId) as Row | undefined;
  if (!m) return null;
  const card = {
    state: m.state as "new" | "learning" | "review" | "relearning",
    due: Number(m.due),
    stability: Number(m.stability),
    difficulty: Number(m.fsrs_difficulty),
    reps: Number(m.reps),
    lapses: Number(m.lapses),
    last: m.last_review == null ? null : Number(m.last_review),
    lastRating: m.last_rating == null ? null : Number(m.last_rating),
  };
  return [1, 2, 3, 4].map((r) => Math.max(0, fsrs.review(card, r, now).due - now));
}

export function updateMistake(
  sqlite: DatabaseSync,
  id: string,
  patch: {
    errorType?: string | null;
    diagnosis?: string | null;
    topic?: string | null;
    archived?: boolean;
  },
) {
  const cols: string[] = [];
  const args: (string | number | null)[] = [];
  if (patch.errorType !== undefined) {
    cols.push("error_type = ?");
    args.push(patch.errorType);
  }
  if (patch.diagnosis !== undefined) {
    cols.push("diagnosis = ?");
    args.push(patch.diagnosis);
  }
  if (patch.topic !== undefined) {
    cols.push("topic = ?");
    args.push(patch.topic);
  }
  if (patch.archived !== undefined) {
    cols.push("archived = ?");
    args.push(patch.archived ? 1 : 0);
  }
  if (!cols.length) return;
  sqlite.prepare(`UPDATE mistakes SET ${cols.join(", ")} WHERE id = ?`).run(...args, id);
}

/** 永久删除一道错题（题目和作答记录保留，只是不再出现在错题本里） */
export function deleteMistake(sqlite: DatabaseSync, id: string) {
  sqlite.exec("BEGIN IMMEDIATE");
  try {
    sqlite.prepare("UPDATE answer_events SET mistake_id = NULL WHERE mistake_id = ?").run(id);
    sqlite.prepare("DELETE FROM mistake_reviews WHERE mistake_id = ?").run(id);
    sqlite.prepare("DELETE FROM mistakes WHERE id = ?").run(id);
    sqlite.exec("COMMIT");
  } catch (err) {
    sqlite.exec("ROLLBACK");
    throw err;
  }
}

/* ───────── 讲题记录：会话里的批改表 ───────── */

export function gradingReports(sqlite: DatabaseSync) {
  const current = (
    sqlite
      .prepare(
        `SELECT w.id, w.session_id, w.payload, w.state, w.created_at, s.title
           FROM widgets w JOIN sessions s ON s.id = w.session_id
          WHERE w.kind = 'grading' ORDER BY w.created_at DESC LIMIT 100`,
      )
      .all() as Row[]
  ).map((w) => {
    const p = json<{
      title?: string;
      rows?: {
        no: string;
        point: string;
        answer: string;
        correct: string;
        note: string;
        questionId: string;
      }[];
    }>(w.payload, {});
    const st = json<{ rows?: { result: AnswerResult; score: number | null }[] }>(w.state, {});
    const rows = (p.rows ?? []).map((r, i) => ({
      no: r.no,
      point: r.point,
      note: r.note,
      questionId: r.questionId,
      result: st.rows?.[i]?.result ?? null,
    }));
    return {
      imported: false,
      id: String(w.id),
      sessionId: String(w.session_id),
      title: p.title || String(w.title ?? "讲题"),
      at: Number(w.created_at),
      rows,
      wrong: rows.filter((r) => r.result === "wrong" || r.result === "careless").length,
    };
  });
  const imported = (
    sqlite
      .prepare("SELECT * FROM imported_grading_reports ORDER BY created_at DESC, id LIMIT 100")
      .all() as Row[]
  ).map((r) => {
    const rows = json<ImportedReviewItem[]>(r.items, []).map((item) => ({
      no: item.number,
      point: item.topic,
      note: item.note,
      questionId: item.questionId,
      result: item.correct ? "correct" : "wrong",
      score: item.score,
      fullScore: item.fullScore,
    }));
    return {
      imported: true,
      id: String(r.id),
      sessionId: r.session_id ? String(r.session_id) : null,
      title: String(r.title),
      at: Number(r.created_at),
      rows,
      wrong: rows.filter((item) => item.result === "wrong").length,
    };
  });
  return [...current, ...imported].sort((a, b) => b.at - a.at).slice(0, 100);
}

/* ───────── 拍照录入 ───────── */

export async function ocrMistake(
  deps: GradeDeps,
  images: ImageRef[],
  source: string,
  signal?: AbortSignal,
) {
  if (!images.length) throw new Error("先拍题目照片");
  const res = await askJson(deps, {
    purpose: "ocr",
    slot: "main",
    system: `你在帮考研学生录入纸质书上做错的题。识别照片里的题目（可能多道），公式用 LaTeX（$...$）。
输出 JSON：{"items":[{"subject":"数学|408|英语|政治","topic":"考点","question":"题干 Markdown（不含选项）","options":[{"key":"A","text":"选项内容（不带字母）"}],"correctAnswer":"照片里能看到的答案或解析，没有就留空","learnerAnswer":"照片里学生的手写作答，没有就留空"}]}。
选择题的选项只放在 options 里，不要写进 question；不是选择题 options 给 []。`,
    text: `书名 / 来源：${source || "没说"}`,
    images,
    ...(signal ? { signal } : {}),
  });
  return { items: (res.items as Row[] | undefined) ?? [] };
}

export async function diagnoseMistake(
  deps: GradeDeps,
  d: { question: string; learnerAnswer: string; correctAnswer: string; images: ImageRef[] },
  signal?: AbortSignal,
) {
  const res = await askJson(deps, {
    purpose: "mistake_diagnose",
    slot: "main",
    system: `分析考研题的错因。数学式子用 $...$。输出 JSON：{"errorType":"从 ${GENERAL_ERRORS.join("、")} 中选","diagnosis":"错在哪、为什么错","correctAnswer":"没提供时给出正确答案和关键步骤"}`,
    text: `题目：${d.question}\n学生作答：${d.learnerAnswer || "（没提供）"}\n参考答案：${d.correctAnswer || "（没提供）"}`,
    images: d.images,
    ...(signal ? { signal } : {}),
  });
  return {
    errorType: typeof res.errorType === "string" ? res.errorType : "",
    diagnosis: typeof res.diagnosis === "string" ? res.diagnosis : "",
    correctAnswer: typeof res.correctAnswer === "string" ? res.correctAnswer : "",
  };
}

export interface ManualMistake {
  subject: string;
  /** 书名和题号：「660 题 第 123 题」 */
  source: string;
  type: string;
  stem: string;
  options: { key: string; text: string }[];
  answer: string;
  learnerAnswer: string;
  errorType: string;
  diagnosis: string;
  topic: string;
  /** 题目照片（原样存着，方便看原图） */
  images: ImageRef[];
}

/** 录入一道纸质书上的错题：建题目（来源「自编」，书名记在 book）、记一次做错、进错题本 */
export async function addManualMistake(database: Database, m: ManualMistake, now = Date.now()) {
  const sqlite = database.sqlite;
  if (!m.stem.trim()) throw new Error("题干不能是空的");
  if (m.subject === "英语") throw new Error("英语题不进错题本");
  const qid = newId(now);
  const options = m.options.filter((o) => o.key && o.text.trim());
  sqlite
    .prepare(
      `INSERT INTO questions (id, subject, source, book, type, stem, options, answer, answer_source, topics, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      qid,
      m.subject || "数学",
      "自编",
      m.source.trim() || "拍照录入",
      options.length ? "单选" : m.type || "解答",
      m.stem.trim(),
      options.length ? JSON.stringify(options) : null,
      m.answer.trim() || null,
      m.answer.trim() ? "手动" : null,
      m.topic.trim() ? JSON.stringify([m.topic.trim()]) : null,
      now,
    );
  m.images.forEach((img, i) => {
    sqlite
      .prepare("INSERT INTO question_assets (id, question_id, kind, path, ord) VALUES (?,?,?,?,?)")
      .run(newId(now), qid, "page", img.path, i);
  });
  const eventId = newId(now);
  sqlite
    .prepare(
      "INSERT INTO answer_events (id, question_id, at, result, answer_text, photo_path, context, source_label) VALUES (?,?,?,?,?,?,?,?)",
    )
    .run(
      eventId,
      qid,
      now,
      "wrong",
      m.learnerAnswer.trim() || null,
      m.images[0]?.path ?? null,
      "review",
      "拍照录入",
    );
  const id = await new MistakesRepo(database.db).log({
    questionId: qid,
    eventId,
    topic: m.topic.trim() || null,
    errorType: m.errorType || null,
    diagnosis: m.diagnosis.trim() || null,
    learnerAnswer: m.learnerAnswer.trim() || null,
    source: `拍照录入 · ${m.source.trim() || "纸质书"}`,
    at: now,
  });
  return { id, questionId: qid };
}
