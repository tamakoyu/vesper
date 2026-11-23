import { createScoreEngine, type ProgressQuestion, paperProgress } from "@vesper/core";
import type { Database } from "../client.ts";
import { scoreSnapshots } from "../schema.ts";
import { loadScoreInputs } from "../score-inputs.ts";

/** 拾星：从库里读证据、算分；当天的词汇快照顺手存进 score_snapshots。 */
export class ScoreRepo {
  constructor(database: Database) {
    this.database = database;
  }
  private readonly database: Database;

  /** 按库里现在的数据建一个计分引擎（数据变了要重新建）。 */
  engine(now: () => number = () => Date.now()) {
    return createScoreEngine(loadScoreInputs(this.database.sqlite), { now });
  }

  /** 拾星页要的全部数据。 */
  async overview(now: () => number = () => Date.now()) {
    const o = this.engine(now).overview();
    if (o.vocabSnapshot) {
      const { date, value } = o.vocabSnapshot;
      await this.database.db
        .insert(scoreSnapshots)
        .values({ date, scope: "vocab", value, low: null, high: null })
        .onConflictDoUpdate({ target: [scoreSnapshots.date, scoreSnapshots.scope], set: { value } })
        .run();
    }
    return o;
  }

  /** 题库完成情况格子：某一科每套真题每道题做过几次、最近一次对错。 */
  paperProgress(subject: string) {
    const inputs = loadScoreInputs(this.database.sqlite);
    const answered = new Set(
      (
        this.database.sqlite
          .prepare("SELECT id FROM questions WHERE answer IS NOT NULL AND answer != ''")
          .all() as { id: string }[]
      ).map((r) => r.id),
    );
    const bank: ProgressQuestion[] = inputs.bank.map((q) => ({
      ...q,
      hasAnswer: answered.has(q.id),
    }));
    const open = new Set(inputs.mistakes.filter((m) => m.bankId).map((m) => m.bankId as string));
    const archived = new Set(
      (
        this.database.sqlite
          .prepare("SELECT question_id FROM mistakes WHERE archived = 1")
          .all() as {
          question_id: string;
        }[]
      ).map((r) => r.question_id),
    );
    for (const id of archived) open.delete(id);
    return paperProgress(subject, bank, inputs.bankEvents, open);
  }
}
