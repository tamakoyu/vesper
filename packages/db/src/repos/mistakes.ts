import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { type FsrsCard, fsrs, newId } from "@vesper/core";
import { and, asc, eq, lte } from "drizzle-orm";
import type { Db } from "../client.ts";
import { mistakeReviews, mistakes } from "../schema.ts";

type MistakeRow = typeof mistakes.$inferSelect;

const cardOf = (m: MistakeRow): FsrsCard => ({
  state: m.state,
  due: m.due.getTime(),
  stability: m.stability,
  difficulty: m.fsrsDifficulty,
  reps: m.reps,
  lapses: m.lapses,
  last: m.lastReview?.getTime() ?? null,
  lastRating: m.lastRating,
});

export interface LogMistakeInput {
  questionId: string;
  /** 做错的那次作答 */
  eventId: string;
  topic?: string | null;
  errorType?: string | null;
  diagnosis?: string | null;
  learnerAnswer?: string | null;
  source?: string | null;
  at?: number;
}

/** 错题本：一道题一条，带 FSRS 复习状态。 */
export class MistakesRepo {
  constructor(db: Db) {
    this.db = db;
  }
  private readonly db: Db;

  get(id: string) {
    return this.db.select().from(mistakes).where(eq(mistakes.id, id)).get();
  }

  /** 记错题。这道题已经在错题本里就返回原来那条（重新打开归档的）。 */
  async log(input: LogMistakeInput): Promise<string> {
    const at = input.at ?? Date.now();
    const hit = await this.db
      .select()
      .from(mistakes)
      .where(eq(mistakes.questionId, input.questionId))
      .get();
    if (hit) {
      if (hit.archived)
        await this.db
          .update(mistakes)
          .set({ archived: false })
          .where(eq(mistakes.id, hit.id))
          .run();
      return hit.id;
    }
    const id = newId(at);
    await this.insertMistake(input, at, id).run();
    return id;
  }

  /** 交卷和纠正要与作答事件在同一同步事务内完成，沿用同一份建卡逻辑。 */
  logSync(sqlite: DatabaseSync, input: LogMistakeInput) {
    const hit = sqlite
      .prepare("SELECT id, archived FROM mistakes WHERE question_id=?")
      .get(input.questionId);
    if (hit) {
      if (hit.archived)
        sqlite.prepare("UPDATE mistakes SET archived=0 WHERE id=?").run(String(hit.id));
      return String(hit.id);
    }
    const at = input.at ?? Date.now();
    const id = newId(at);
    const { sql, params } = this.insertMistake(input, at, id).toSQL();
    sqlite.prepare(sql).run(...(params as SQLInputValue[]));
    return id;
  }

  private insertMistake(input: LogMistakeInput, at: number, id: string) {
    const card = fsrs.newCard(at);
    return this.db.insert(mistakes).values({
      id,
      questionId: input.questionId,
      firstEventId: input.eventId,
      topic: input.topic ?? null,
      learnerAnswer: input.learnerAnswer ?? null,
      errorType: input.errorType ?? null,
      source: input.source ?? null,
      diagnosis: input.diagnosis ?? null,
      state: card.state,
      due: new Date(card.due),
      stability: card.stability,
      fsrsDifficulty: card.difficulty,
      reps: 0,
      lapses: 0,
      createdAt: new Date(at),
    });
  }

  /** 到期该复习的（没归档的、due ≤ now），最早到期的在前。 */
  due(now: number = Date.now()) {
    return this.db
      .select()
      .from(mistakes)
      .where(and(eq(mistakes.archived, false), lte(mistakes.due, new Date(now))))
      .orderBy(asc(mistakes.due))
      .all();
  }

  /** 复习一次：按 FSRS 评分（1 再来 / 2 困难 / 3 良好 / 4 简单）更新，记一条复习记录。 */
  async review(id: string, rating: number, opts: { eventId?: string | null; at?: number } = {}) {
    const m = await this.get(id);
    if (!m) throw new Error("找不到这道错题");
    const at = opts.at ?? Date.now();
    const c = fsrs.review(cardOf(m), rating, at);
    await this.db
      .update(mistakes)
      .set({
        state: c.state,
        due: new Date(c.due),
        stability: c.stability,
        fsrsDifficulty: c.difficulty,
        reps: c.reps,
        lapses: c.lapses,
        lastReview: c.last ? new Date(c.last) : null,
        lastRating: c.lastRating ?? null,
      })
      .where(eq(mistakes.id, id))
      .run();
    await this.db
      .insert(mistakeReviews)
      .values({
        id: newId(at),
        mistakeId: id,
        eventId: opts.eventId ?? null,
        rating: c.lastRating ?? rating,
        at: new Date(at),
      })
      .run();
    return c;
  }
}
