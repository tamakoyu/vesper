/**
 * 从库里组装拾星计分引擎的输入（@vesper/core 的 ScoreInputs）。
 *
 * 顺序要紧：同一时刻的几条证据（比如一次交卷的几道题）谁先谁后，会影响能力模型的起点估计，
 * 所以题目、作答、归类都按插入顺序（rowid）读，迁移时也按插件里的顺序写。
 */
import type { DatabaseSync } from "node:sqlite";
import {
  type AnswerResult,
  type BankEvent,
  type BankQuestion,
  type LooseRecord,
  type PointClassification,
  RESULT_Q,
  resultCorrect,
  type ScoreInputs,
  type ScoreMistake,
} from "@vesper/core";

/** 计分用到的设置键。 */
export const SCORE_SETTING_KEYS = {
  examDate: "exam.date",
  vocabTarget: "vocab.target",
  /** 墨墨同步状态：{ at, checkedAt, progress, error } */
  momoSync: "momo.sync",
  /** 用不用墨墨背单词（false = 不用：不同步，拾星不计词汇分）；没设过算用 */
  momoEnabled: "momo.enabled",
} as const;

type Row = Record<string, unknown>;
const all = (sqlite: DatabaseSync, sql: string, ...args: (string | number)[]) =>
  sqlite.prepare(sql).all(...args) as Row[];
const json = <T>(v: unknown, dflt: T): T => (typeof v === "string" ? (JSON.parse(v) as T) : dflt);
const num = (v: unknown) => (v == null ? null : Number(v));
const str = (v: unknown) => (v == null ? null : String(v));

function setting<T>(sqlite: DatabaseSync, key: string): T | undefined {
  const row = sqlite.prepare("SELECT value FROM settings WHERE key = ?").get(key) as
    | { value: string }
    | undefined;
  return row ? (JSON.parse(row.value) as T) : undefined;
}

/** 一条作答事件的得分率：按分值判过的用得分比，否则按结果折算。 */
const qualityOf = (r: Row) => {
  const score = num(r.score);
  const max = num(r.max_score);
  if (score != null && max) return Math.max(0, Math.min(1, score / max));
  return RESULT_Q[r.result as AnswerResult];
};

/**
 * 计分用的归类：默认用重标结果（question_labels 里不需复核的小问，按题合并主考点和方法），
 * 没有重标结果的题沿用旧的逐题归类。legacy 只用旧归类（M2 回放、与原插件对照时用）。
 */
export function loadScoreInputs(
  sqlite: DatabaseSync,
  opts: { legacy?: boolean } = {},
): ScoreInputs {
  // 题库题（会话里出的题不算题库，走 loose）
  const bankRows = all(
    sqlite,
    `SELECT q.*, m.body AS material_body, m.key AS material_key
       FROM questions q LEFT JOIN materials m ON m.id = q.material_id
      WHERE q.source != '会话' ORDER BY q.rowid`,
  );
  const bank: BankQuestion[] = bankRows.map((r) => ({
    id: String(r.id),
    subject: String(r.subject),
    source: String(r.source),
    paper: str(r.paper),
    year: num(r.year),
    number: str(r.number),
    type: String(r.type),
    part: str(r.part),
    score: num(r.score),
    topics: json<string[]>(r.topics, []),
    stem: String(r.stem ?? ""),
    options: json<BankQuestion["options"]>(r.options, null),
    material: str(r.material_body),
    materialKey: str(r.material_key),
  }));

  const aiMap: Record<string, string[]> = {};
  const pointMap: Record<string, PointClassification> = {};
  const classOf = (qid: string) => {
    const p = pointMap[qid] ?? {};
    pointMap[qid] = p;
    return p;
  };
  for (const r of all(
    sqlite,
    "SELECT question_id, point_id, relation FROM question_points ORDER BY rowid",
  )) {
    const qid = String(r.question_id);
    if (r.relation === "scored") {
      const list = aiMap[qid] ?? [];
      aiMap[qid] = list;
      list.push(String(r.point_id));
    } else {
      const p = classOf(qid);
      p.tested = [...(p.tested ?? []), String(r.point_id)];
    }
  }
  for (const r of all(
    sqlite,
    "SELECT question_id, value FROM question_tags WHERE kind = 'method' ORDER BY rowid",
  )) {
    const p = classOf(String(r.question_id));
    p.methods = [...(p.methods ?? []), String(r.value)];
  }
  for (const r of all(sqlite, "SELECT id FROM questions WHERE points_empty = 1"))
    classOf(String(r.id)).empty = true;
  if (!opts.legacy) applyQuestionLabels(sqlite, pointMap);

  const difficulty: Record<string, number> = {};
  for (const r of all(sqlite, "SELECT question_id, level FROM question_difficulty"))
    difficulty[String(r.question_id)] = Number(r.level);

  // 题库题的作答：按题目分组（组的顺序 = 第一次出现的顺序），组内按时间
  const bankEvents = new Map<string, BankEvent[]>();
  for (const r of all(
    sqlite,
    `SELECT e.* FROM answer_events e JOIN questions q ON q.id = e.question_id
      WHERE q.source != '会话' ORDER BY e.rowid`,
  )) {
    const qid = String(r.question_id);
    const list = bankEvents.get(qid) ?? [];
    bankEvents.set(qid, list);
    const result = r.result as AnswerResult;
    list.push({
      at: Number(r.at),
      correct: resultCorrect(result),
      score: num(r.score),
      max: num(r.max_score),
      source: String(r.source_label ?? r.context),
      chatId: str(r.session_id),
      difficulty: num(r.difficulty),
      pointIds: json<string[] | undefined>(r.point_ids, undefined),
      hinted: result === "hinted",
      careless: result === "careless",
    });
  }
  for (const list of bankEvents.values()) list.sort((x, y) => (x.at < y.at ? -1 : 1));

  // 错题：会话里出的题（不在题库）带上题目的文字和细知识点，计分时按文字归考点
  // 重做记录 = 指向这道错题的作答事件（评分从复习记录里取）
  const reviews = new Map<string, ScoreMistake["history"]>();
  for (const r of all(
    sqlite,
    `SELECT e.mistake_id, e.at, e.result, r.rating FROM answer_events e
       LEFT JOIN mistake_reviews r ON r.event_id = e.id
      WHERE e.mistake_id IS NOT NULL ORDER BY e.rowid`,
  )) {
    const id = String(r.mistake_id);
    const list = reviews.get(id) ?? [];
    reviews.set(id, list);
    list.push({
      at: Number(r.at),
      correct: r.result ? resultCorrect(r.result as AnswerResult) : null,
      rating: num(r.rating),
    });
  }
  const testedOf = (qid: string) => pointMap[qid]?.tested;
  // 只处理学生动过的批改行。改回原判时 corrected 为假，但中途改错建的错题仍可能存在。
  const corrections = new Map(
    all(
      sqlite,
      `SELECT r.value->>'$.eventId' AS id, r.value->>'$.corrected' AS corrected,
              r.value->>'$.ai.result' AS original
         FROM widgets w, json_each(w.state,'$.rows') r
        WHERE w.kind='grading' AND (r.value->>'$.corrected'=1 OR r.value->>'$.ai.result' IS NOT NULL)`,
    ).map((r) => [String(r.id), r]),
  );
  const revised = new Set<string>();
  const mistakes: ScoreMistake[] = all(
    sqlite,
    `SELECT m.*, q.subject, q.source AS q_source, q.topics, q.stem, q.session_id AS q_session,
            d.level AS q_level, e.session_id AS e_session, e.result, e.score, e.max_score
       FROM mistakes m JOIN questions q ON q.id = m.question_id
       LEFT JOIN question_difficulty d ON d.question_id = q.id
       LEFT JOIN answer_events e ON e.id = m.first_event_id
      ORDER BY m.rowid`,
  ).map((r) => {
    const qid = String(r.question_id);
    const loose = r.q_source === "会话";
    const first = String(r.first_event_id);
    const correction = loose && corrections.get(first);
    if (correction) {
      // 仍判错时沿用首错证据。学生补了可折算的分数才改用得分率，包括单独把分数改为零。
      const wrong = r.result === "wrong" || r.result === "careless";
      const rescored =
        correction.corrected &&
        r.max_score &&
        r.score != null &&
        (Number(r.score) > 0 || correction.original === r.result);
      if (!wrong || rescored) revised.add(first);
    }
    return {
      id: String(r.origin_id ?? r.id),
      bankId: loose ? null : qid,
      subject: String(r.subject),
      topic: String(r.topic ?? json<string[]>(r.topics, [])[0] ?? ""),
      question: String(r.stem ?? ""),
      errorType: str(r.error_type),
      // 拾星用零时间表示没有首错证据，history 里的独立重做仍逐次读取。
      createdAt: revised.has(first) ? 0 : Number(r.created_at),
      difficulty: loose ? num(r.q_level) : null,
      chatId: str(r.q_session ?? r.e_session),
      source: String(r.source ?? ""),
      pointIds: loose ? testedOf(qid) : undefined,
      history: reviews.get(String(r.id)) ?? [],
    };
  });

  // 会话里逐题记录、不在题库里的题（原 qlog）：首错由错题本计入，只有改判或补分替换的证据回到这里
  const loose: LooseRecord[] = all(
    sqlite,
    `SELECT e.*, q.subject, q.topics, q.stem FROM answer_events e
       JOIN questions q ON q.id = e.question_id
      WHERE q.source = '会话' AND e.mistake_id IS NULL
        AND (e.id NOT IN (SELECT first_event_id FROM mistakes WHERE first_event_id IS NOT NULL)
             OR e.id IN (SELECT value FROM json_each(?)))
      ORDER BY e.rowid`,
    JSON.stringify([...revised]),
  ).map((r) => ({
    id: String(r.origin_id ?? r.id),
    at: Number(r.at),
    chatId: str(r.session_id),
    subject: String(r.subject),
    topic: json<string[]>(r.topics, [])[0] ?? "",
    question: String(r.stem ?? ""),
    difficulty: num(r.difficulty),
    q: qualityOf(r),
    note: String(r.note ?? ""),
    src: String(r.source_label ?? "会话"),
    pointIds: json<string[] | undefined>(r.point_ids, undefined),
  }));

  const settlements = all(sqlite, "SELECT * FROM settlements ORDER BY rowid").map((r) => ({
    id: String(r.id),
    chatId: str(r.session_id),
    at: Number(r.covers_up_to),
    title: str(r.title),
    by: String(r.by),
    v: Number(r.version),
    items: json<ScoreInputs["settlements"][number]["items"]>(r.items, []),
  }));

  const sync = setting<{ at?: number | null; error?: string }>(sqlite, SCORE_SETTING_KEYS.momoSync);
  const momo = {
    at: sync?.at ?? null,
    error: sync?.error ?? "",
    words: all(sqlite, "SELECT * FROM momo_words ORDER BY rowid").map((r) => ({
      s: String(r.spelling),
      first: num(r.first_study),
      last: num(r.last_study),
      next: num(r.next_study),
      resp: str(r.last_response),
      n: Number(r.study_count),
    })),
  };
  const localVocab = all(
    sqlite,
    "SELECT word, last_review, stability, reps FROM vocab ORDER BY rowid",
  ).map((r) => ({
    word: String(r.word),
    card: { last: num(r.last_review), stability: num(r.stability), reps: Number(r.reps) },
  }));
  const vocabHistory: Record<string, number> = {};
  for (const r of all(sqlite, "SELECT date, value FROM score_snapshots WHERE scope = 'vocab'"))
    vocabHistory[String(r.date)] = Number(r.value);

  // score:diff 也能只读打开 A2 之前的备份，这些库还没有旧讲题表。
  const hasReports = sqlite
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'imported_grading_reports'",
    )
    .get();
  const importedReviews = hasReports
    ? all(sqlite, "SELECT * FROM imported_grading_reports ORDER BY rowid").map((r) => ({
        id: String(r.id),
        chatId: str(r.session_id),
        subject: String(r.subject),
        title: String(r.title),
        createdAt: Number(r.created_at),
        items: json<ScoreInputs["reviews"][number]["items"]>(r.items, []),
      }))
    : [];

  const examDate = setting<string>(sqlite, SCORE_SETTING_KEYS.examDate);
  const vocabTarget = setting<number>(sqlite, SCORE_SETTING_KEYS.vocabTarget);
  const momoEnabled = setting<boolean>(sqlite, SCORE_SETTING_KEYS.momoEnabled);
  return {
    bank,
    aiMap,
    pointMap,
    difficulty,
    bankEvents,
    mistakes,
    loose,
    reviews: importedReviews,
    settlements,
    momo,
    localVocab,
    vocabHistory,
    settings: {
      ...(examDate ? { examDate } : {}),
      ...(vocabTarget != null ? { vocabTarget } : {}),
      ...(momoEnabled === false ? { vocab: false } : {}),
    },
  };
}

/** 把重标结果合进逐题归类：每题取不需复核的小问，主考点、方法各自合并去重，方法里去掉已是主考点的。 */
export function applyQuestionLabels(
  sqlite: DatabaseSync,
  pointMap: Record<string, PointClassification>,
) {
  const has = sqlite
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='question_labels'")
    .get();
  if (!has) return pointMap;
  const merged = new Map<string, { tested: string[]; methods: string[] }>();
  for (const r of all(
    sqlite,
    "SELECT question_id, tested, methods FROM question_labels WHERE status != '需复核' ORDER BY question_id, ord",
  )) {
    const qid = String(r.question_id);
    const m = merged.get(qid) ?? { tested: [], methods: [] };
    m.tested.push(...json<string[]>(r.tested, []));
    m.methods.push(...json<string[]>(r.methods, []));
    merged.set(qid, m);
  }
  for (const [qid, m] of merged) {
    const tested = [...new Set(m.tested)];
    pointMap[qid] = {
      tested,
      methods: [...new Set(m.methods)].filter((id) => !tested.includes(id)),
      empty: !tested.length,
    };
  }
  return pointMap;
}
