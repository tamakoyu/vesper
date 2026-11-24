/**
 * 重标工作库：和正式库分开，跑多久都不碰正在用的 vesper.db。按题记录每一遍的结果，中断后从没做完的题接着跑。
 */
import { DatabaseSync } from "node:sqlite";
import type { PartLabel } from "./core.ts";

export type Work = DatabaseSync;

export function openWork(path: string): Work {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 10000;
    CREATE TABLE IF NOT EXISTS runs (
      id INTEGER PRIMARY KEY, subject TEXT NOT NULL, scope TEXT NOT NULL, pass INTEGER NOT NULL,
      model TEXT NOT NULL, standard INTEGER NOT NULL, started_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS labels (
      question_id TEXT NOT NULL, pass INTEGER NOT NULL, part TEXT NOT NULL, ord INTEGER NOT NULL,
      tested TEXT NOT NULL, methods TEXT NOT NULL, pattern TEXT NOT NULL, evidence TEXT NOT NULL,
      confidence TEXT NOT NULL, figure INTEGER NOT NULL, alt TEXT NOT NULL, note TEXT NOT NULL,
      run_id INTEGER NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY (question_id, pass, part)
    );
    CREATE TABLE IF NOT EXISTS done (
      question_id TEXT NOT NULL, pass INTEGER NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL,
      error TEXT, run_id INTEGER NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY (question_id, pass)
    );
    CREATE TABLE IF NOT EXISTS patterns (
      id TEXT PRIMARY KEY, subject TEXT NOT NULL, leaf TEXT NOT NULL, name TEXT NOT NULL, at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS pattern_map (
      question_id TEXT NOT NULL, part TEXT NOT NULL, pattern_id TEXT,
      PRIMARY KEY (question_id, part)
    );
    CREATE TABLE IF NOT EXISTS cards (
      pattern_id TEXT PRIMARY KEY, question_id TEXT NOT NULL, card TEXT NOT NULL, drills TEXT NOT NULL,
      status TEXT NOT NULL, at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS calls (
      run_id INTEGER NOT NULL, questions INTEGER NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL,
      ms INTEGER NOT NULL, ok INTEGER NOT NULL, error TEXT, at INTEGER NOT NULL
    );
  `);
  return db;
}

export function startRun(
  db: Work,
  r: { subject: string; scope: string; pass: number; model: string; standard: number },
) {
  const row = db
    .prepare(
      "INSERT INTO runs(subject,scope,pass,model,standard,started_at) VALUES (?,?,?,?,?,?) RETURNING id",
    )
    .get(r.subject, r.scope, r.pass, r.model, r.standard, Date.now()) as { id: number };
  return row.id;
}

/** 还没做完的题：没做过，或者失败次数还没到上限。 */
export function pending(db: Work, pass: number, ids: string[], maxAttempts = 3) {
  const state = new Map(
    (
      db.prepare("SELECT question_id, status, attempts FROM done WHERE pass = ?").all(pass) as {
        question_id: string;
        status: string;
        attempts: number;
      }[]
    ).map((r) => [r.question_id, r]),
  );
  return ids.filter((id) => {
    const s = state.get(id);
    return !s || (s.status !== "ok" && s.attempts < maxAttempts);
  });
}

export function saveLabels(db: Work, qid: string, pass: number, runId: number, parts: PartLabel[]) {
  const at = Date.now();
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM labels WHERE question_id = ? AND pass = ?").run(qid, pass);
    const ins = db.prepare("INSERT INTO labels VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
    for (const [i, p] of parts.entries())
      ins.run(
        qid,
        pass,
        p.part,
        i,
        JSON.stringify(p.tested),
        JSON.stringify(p.methods),
        p.pattern,
        p.evidence,
        p.confidence,
        p.figure ? 1 : 0,
        p.alt,
        p.note,
        runId,
        at,
      );
    db.prepare(
      `INSERT INTO done VALUES (?,?,'ok',COALESCE((SELECT attempts FROM done WHERE question_id=? AND pass=?),0)+1,NULL,?,?)
       ON CONFLICT(question_id,pass) DO UPDATE SET status='ok', attempts=excluded.attempts, error=NULL, run_id=excluded.run_id, at=excluded.at`,
    ).run(qid, pass, qid, pass, runId, at);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function saveFailure(db: Work, qid: string, pass: number, runId: number, error: string) {
  db.prepare(
    `INSERT INTO done VALUES (?,?,'failed',1,?,?,?)
     ON CONFLICT(question_id,pass) DO UPDATE SET status='failed', attempts=done.attempts+1, error=excluded.error, run_id=excluded.run_id, at=excluded.at`,
  ).run(qid, pass, error, runId, Date.now());
}

export function logCall(
  db: Work,
  c: {
    runId: number;
    questions: number;
    input: number;
    output: number;
    ms: number;
    error?: string;
  },
) {
  db.prepare("INSERT INTO calls VALUES (?,?,?,?,?,?,?,?)").run(
    c.runId,
    c.questions,
    c.input,
    c.output,
    c.ms,
    c.error ? 0 : 1,
    c.error ?? null,
    Date.now(),
  );
}

export interface StoredPart extends PartLabel {
  questionId: string;
  pass: number;
}

export function readLabels(db: Work, pass: number): StoredPart[] {
  return (
    db.prepare("SELECT * FROM labels WHERE pass = ? ORDER BY question_id, ord").all(pass) as Record<
      string,
      string | number
    >[]
  ).map((r) => ({
    questionId: String(r.question_id),
    pass: Number(r.pass),
    part: String(r.part),
    tested: JSON.parse(String(r.tested)),
    methods: JSON.parse(String(r.methods)),
    pattern: String(r.pattern),
    evidence: String(r.evidence),
    confidence: r.confidence === "high" ? "high" : "low",
    figure: !!r.figure,
    alt: String(r.alt),
    note: String(r.note),
  }));
}
