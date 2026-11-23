import { SYLLABUS_LEAVES } from "@vesper/core";
import { afterEach, describe, expect, it } from "vitest";
import { type Database, migrate, openDatabase } from "../client.ts";
import { questions } from "../schema.ts";
import { AnswersRepo } from "./answers.ts";
import { MistakesRepo } from "./mistakes.ts";
import { ScoreRepo } from "./score.ts";

const T = Date.parse("2026-11-01T02:00:00Z");
let d: Database;
afterEach(() => d?.close());

async function setup() {
  d = openDatabase(":memory:");
  migrate(d.sqlite);
  const leaf = SYLLABUS_LEAVES[0] as (typeof SYLLABUS_LEAVES)[number];
  await d.db
    .insert(questions)
    .values({
      id: "q1",
      subject: "数学",
      source: "真题",
      paper: "2024 数学一",
      year: 2024,
      number: "1",
      type: "单选",
      stem: "题",
      answer: "A",
      score: 5,
    })
    .run();
  d.sqlite
    .prepare(
      "INSERT INTO question_points (question_id, point_id, relation, at, by) VALUES ('q1', ?, 'scored', 0, 'ai')",
    )
    .run(leaf.id);
  return leaf;
}

describe("仓储层", () => {
  it("记作答 → 记错题 → 复习", async () => {
    await setup();
    const answers = new AnswersRepo(d.db);
    const mistakes = new MistakesRepo(d.db);
    const ev = await answers.record({ questionId: "q1", result: "wrong", context: "quick", at: T });
    const id = await mistakes.log({ questionId: "q1", eventId: ev, errorType: "计算失误", at: T });
    expect(await mistakes.log({ questionId: "q1", eventId: ev })).toBe(id); // 同一道题只有一条
    expect((await mistakes.due(T)).map((m) => m.id)).toEqual([id]);
    const redo = await answers.record({
      questionId: "q1",
      result: "correct",
      context: "redo",
      mistakeId: id,
      at: T + 86400000,
    });
    const c = await mistakes.review(id, 3, { eventId: redo, at: T + 86400000 });
    expect(c.reps).toBe(1);
    expect(await mistakes.due(T + 86400000)).toEqual([]);
    expect((await answers.byQuestion("q1")).map((e) => e.result)).toEqual(["wrong", "correct"]);
  });

  it("拾星：库里的作答算进分数，完成情况格子", async () => {
    const leaf = await setup();
    const answers = new AnswersRepo(d.db);
    await answers.record({
      questionId: "q1",
      result: "correct",
      context: "exam",
      score: 5,
      maxScore: 5,
      at: T,
    });
    const score = new ScoreRepo(d);
    const e = score.engine(() => T + 1000).evaluate(T + 1000);
    const l = e.subjects
      .flatMap((s) => s.modules.flatMap((m) => m.chapters.flatMap((c) => c.leaves)))
      .find((x) => x.id === leaf.id);
    expect(l?.score).toBeGreaterThan(0);
    const grid = score.paperProgress("数学");
    expect(grid.papers[0]?.questions[0]).toMatchObject({
      id: "q1",
      count: 1,
      hasAnswer: true,
      mistake: false,
    });
    await score.overview(() => T + 1000); // 没接墨墨也没生词：不存快照，不报错
  });
});
