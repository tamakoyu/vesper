import type { DatabaseSync } from "node:sqlite";
import { type AnswerResult, newId } from "@vesper/core";
import { asc, eq } from "drizzle-orm";
import { type Db, runSync } from "../client.ts";
import { type ANSWER_CONTEXTS, answerEvents } from "../schema.ts";

export interface RecordAnswerInput {
  questionId: string;
  result: AnswerResult;
  context: (typeof ANSWER_CONTEXTS)[number];
  at?: number;
  score?: number | null;
  maxScore?: number | null;
  answerText?: string | null;
  answerChoice?: string | null;
  inkId?: string | null;
  photoPath?: string | null;
  feedback?: string | null;
  sourceLabel?: string | null;
  setId?: string | null;
  sessionId?: string | null;
  messageId?: string | null;
  mistakeId?: string | null;
  durationMs?: number | null;
  difficulty?: number | null;
  pointIds?: string[] | null;
  note?: string | null;
}

/** 作答事件：「做过一道题」只写这一张表（快练、模考、专项、会话控件、错题重做、讲题）。 */
export class AnswersRepo {
  constructor(db: Db) {
    this.db = db;
  }
  private readonly db: Db;

  /** 记一次作答，返回事件 id。 */
  async record(input: RecordAnswerInput): Promise<string> {
    const at = input.at ?? Date.now();
    const id = newId(at);
    await this.insert(input, at, id).run();
    return id;
  }

  recordSync(sqlite: DatabaseSync, input: RecordAnswerInput) {
    const at = input.at ?? Date.now();
    const id = newId(at);
    runSync(sqlite, this.insert(input, at, id));
    return id;
  }

  private insert(input: RecordAnswerInput, at: number, id: string) {
    return this.db.insert(answerEvents).values({
      id,
      questionId: input.questionId,
      at: new Date(at),
      result: input.result,
      context: input.context,
      score: input.score ?? null,
      maxScore: input.maxScore ?? null,
      answerText: input.answerText ?? null,
      answerChoice: input.answerChoice ?? null,
      inkId: input.inkId ?? null,
      photoPath: input.photoPath ?? null,
      feedback: input.feedback ?? null,
      sourceLabel: input.sourceLabel ?? null,
      setId: input.setId ?? null,
      sessionId: input.sessionId ?? null,
      messageId: input.messageId ?? null,
      mistakeId: input.mistakeId ?? null,
      durationMs: input.durationMs ?? null,
      difficulty: input.difficulty ?? null,
      pointIds: input.pointIds ?? null,
      note: input.note ?? null,
    });
  }

  /** 一道题的全部作答，按时间。 */
  byQuestion(questionId: string) {
    return this.db
      .select()
      .from(answerEvents)
      .where(eq(answerEvents.questionId, questionId))
      .orderBy(asc(answerEvents.at))
      .all();
  }
}
