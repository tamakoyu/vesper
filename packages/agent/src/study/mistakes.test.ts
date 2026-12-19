import { MistakesRepo, migrate, openDatabase, SettingsRepo } from "@vesper/db";
import type { ModelService } from "@vesper/models";
import { describe, expect, it } from "vitest";
import {
  addManualMistake,
  checkRedo,
  correctRedo,
  deleteMistake,
  listMistakes,
  previewIntervals,
  rateMistake,
  revealRedo,
  undoRate,
} from "./mistakes.ts";

const NOW = Date.UTC(2030, 0, 10);
const DAY = 86_400_000;

async function setup() {
  const database = openDatabase(":memory:");
  migrate(database.sqlite);
  database.sqlite
    .prepare(
      "INSERT INTO questions (id, subject, source, paper, number, type, stem, options, answer, score, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
    )
    .run(
      "c1",
      "数学",
      "真题",
      "2030 数学一",
      "3",
      "单选",
      "合成选择题",
      JSON.stringify([
        { key: "A", text: "1" },
        { key: "B", text: "2" },
      ]),
      "B",
      5,
      1,
    );
  database.sqlite
    .prepare(
      "INSERT INTO answer_events (id, question_id, at, result, context) VALUES ('e0','c1',?,'wrong','quick')",
    )
    .run(NOW - 5 * DAY);
  const id = await new MistakesRepo(database.db).log({
    questionId: "c1",
    eventId: "e0",
    errorType: "计算失误",
    source: "快练",
    at: NOW - 5 * DAY,
  });
  const deps = { models: {} as ModelService, settings: new SettingsRepo(database.db) };
  return { database, sqlite: database.sqlite, deps, id };
}

describe("错题本", () => {
  it("重做选择题本地判，记一条 redo 作答；自评改下次时间，可撤销", async () => {
    const { database, sqlite, deps, id } = await setup();
    const list = listMistakes(sqlite);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ where: "2030 数学一 第 3 题", errorType: "计算失误" });

    const r = await checkRedo(database, deps, id, { choice: "B" }, null, NOW);
    expect(r.result).toBe("correct");
    expect(
      sqlite.prepare("SELECT context, mistake_id FROM answer_events WHERE id = ?").get(r.eventId),
    ).toEqual({
      context: "redo",
      mistake_id: id,
    });

    const iv = previewIntervals(sqlite, id, NOW) as number[];
    expect(iv).toHaveLength(4);
    expect(iv[3]).toBeGreaterThan(iv[0] as number);

    const due0 = (
      sqlite.prepare("SELECT due FROM mistakes WHERE id = ?").get(id) as { due: number }
    ).due;
    const rated = await rateMistake(database, id, 3, r.eventId, NOW);
    expect(rated.due).toBeGreaterThan(NOW);
    expect(sqlite.prepare("SELECT count(*) n FROM mistake_reviews").get()).toEqual({ n: 1 });
    undoRate(sqlite, id, rated.before, rated.reviewId);
    expect(sqlite.prepare("SELECT due, reps FROM mistakes WHERE id = ?").get(id)).toEqual({
      due: due0,
      reps: 0,
    });
    expect(sqlite.prepare("SELECT count(*) n FROM mistake_reviews").get()).toEqual({ n: 0 });

    // 纠正：判对改成错
    correctRedo(sqlite, id, r.eventId, "wrong");
    expect(
      sqlite.prepare("SELECT score FROM answer_events WHERE id=?").get(r.eventId)?.score,
    ).toBeNull();
    expect(sqlite.prepare("SELECT result FROM answer_events WHERE id = ?").get(r.eventId)).toEqual({
      result: "wrong",
    });
  });

  it("同一题库填空题的错题选择版，预览和提交都用该版本，历史仍指向原题", async () => {
    const { database, sqlite, deps, id } = await setup();
    sqlite.exec(`UPDATE questions SET type = '填空', options = NULL, answer = '2' WHERE id = 'c1'`);
    const options = [
      { key: "A", text: "1" },
      { key: "B", text: "2" },
    ];
    const variant = { stem: "选择正确的数", options, answer: "选 B。计算结果为 2。" };
    sqlite
      .prepare("UPDATE mistakes SET redo_variant = ? WHERE id = ?")
      .run(JSON.stringify(variant), id);

    const [mistake] = listMistakes(sqlite);
    expect(mistake).toMatchObject({ questionId: "c1", type: "单选", stem: variant.stem, options });
    expect(mistake).not.toHaveProperty("answer");
    expect(revealRedo(sqlite, id)).toMatchObject({ answer: variant.answer, correctChoices: "B" });
    const checked = await checkRedo(database, deps, id, { choice: "B" }, null, NOW);
    expect(checked).toMatchObject({ result: "correct", correctChoices: "B" });
    expect(
      sqlite
        .prepare("SELECT question_id, answer_choice FROM answer_events WHERE id = ?")
        .get(checked.eventId),
    ).toEqual({ question_id: "c1", answer_choice: "B" });
    database.close();
  });

  it("拍照录入：建题、记一次做错、进错题本；删除只删错题", async () => {
    const { database, sqlite } = await setup();
    const r = await addManualMistake(
      database,
      {
        subject: "数学",
        source: "某习题集 第 1 题",
        type: "解答",
        stem: "合成录入题",
        options: [],
        answer: "略",
        learnerAnswer: "我的错解",
        errorType: "方法选择",
        diagnosis: "没想到构造辅助函数",
        topic: "罗尔定理",
        images: [],
      },
      NOW,
    );
    const m = listMistakes(sqlite).find((x) => x.id === r.id);
    expect(m).toMatchObject({
      where: "某习题集 第 1 题",
      source: "拍照录入 · 某习题集 第 1 题",
      errorType: "方法选择",
    });
    await expect(
      addManualMistake(database, {
        subject: "英语",
        stem: "x",
        source: "",
        type: "",
        options: [],
        answer: "",
        learnerAnswer: "",
        errorType: "",
        diagnosis: "",
        topic: "",
        images: [],
      }),
    ).rejects.toThrow(/英语/);
    deleteMistake(sqlite, r.id);
    expect(listMistakes(sqlite).some((x) => x.id === r.id)).toBe(false);
    expect(
      sqlite.prepare("SELECT count(*) n FROM questions WHERE id = ?").get(r.questionId),
    ).toEqual({ n: 1 });
  });
});
