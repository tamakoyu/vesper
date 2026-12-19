import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { migrate, openDatabase, SettingsRepo } from "@vesper/db";
import { MemorySecretStore, ModelService } from "@vesper/models";
import { describe, expect, it } from "vitest";
import {
  choiceOf,
  correctChoiceOf,
  correctItem,
  createSet,
  getSet,
  saveDraft,
  selectQuestions,
  submitSet,
} from "./practice.ts";

const NOW = Date.UTC(2030, 0, 10);

function setup() {
  const database = openDatabase(":memory:");
  migrate(database.sqlite);
  const q = database.sqlite.prepare(
    "INSERT INTO questions (id, subject, source, paper, year, number, type, stem, options, answer, score, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
  );
  const opts = JSON.stringify([
    { key: "A", text: "1" },
    { key: "B", text: "2" },
    { key: "C", text: "3" },
    { key: "D", text: "4" },
  ]);
  q.run("c1", "数学", "真题", "2030 数学一", 2030, "1", "单选", "合成选择题", opts, "B", 5, 1);
  q.run("f1", "数学", "真题", "2030 数学一", 2030, "11", "填空", "合成填空题", null, "$2$", 5, 1);
  q.run("e1", "数学", "真题", "2030 数学一", 2030, "17", "解答", "合成解答题", null, "略", 10, 1);
  q.run("old", "数学", "真题", "2029 数学一", 2029, "1", "单选", "刚做过的题", opts, "A", 5, 1);
  database.sqlite
    .prepare(
      "INSERT INTO answer_events (id, question_id, at, result, context) VALUES ('ev0','old',?, 'correct', 'quick')",
    )
    .run(NOW - 3600_000);
  const deps = {
    // 没设模型：解答题判不了，留给学生自己判
    models: {} as ModelService,
    settings: new SettingsRepo(database.db),
  };
  return { database, sqlite: database.sqlite, deps };
}

describe("选题", () => {
  it("没做过的优先，三天内刚做过的排最后；只出没做过的会去掉做过的", () => {
    const { sqlite } = setup();
    const r = selectQuestions(sqlite, { subject: "数学", count: 4, pick: "prefer" }, NOW);
    expect(r.ids.at(-1)).toBe("old");
    expect(r).toMatchObject({ fresh: 3, recent: 1 });
    const only = selectQuestions(sqlite, { subject: "数学", count: 10, pick: "only" }, NOW);
    expect(only.ids).not.toContain("old");
    const types = selectQuestions(
      sqlite,
      { subject: "数学", count: 10, pick: "prefer", types: ["填空"] },
      NOW,
    );
    expect(types.ids).toEqual(["f1"]);
  });

  it("选择题答案规整", () => {
    expect(choiceOf("B")).toBe("B");
    expect(choiceOf("(C)")).toBe("C");
    expect(choiceOf("A。0<t<π 时 0<sin t<t")).toBe("A");
    expect(choiceOf("选 C：合成解析。")).toBe("C");
    expect(choiceOf("用定义验证。正确选项 B。")).toBe("B");
    expect(choiceOf("选 C：合成解析。", [{ key: "B", text: "2" }])).toBe("");
    expect(choiceOf("C, A")).toBe("AC");
    expect(choiceOf("2", [{ key: "B", text: "2" }])).toBe("B");
    expect(choiceOf("")).toBe("");
  });

  it("只从有明确标签的解析回退，选项讨论和未列出的字母不用于判分", () => {
    const options = [
      { key: "A", text: "1" },
      { key: "B", text: "2" },
    ];
    expect(correctChoiceOf({ options, analysis: "正确答案：B。由定义可得。" })).toBe("B");
    expect(correctChoiceOf({ options, analysis: "逐项比较。正确选项 B。" })).toBe("B");
    expect(correctChoiceOf({ options, analysis: "A。选项 A 的论证缺条件。" })).toBe("");
    expect(correctChoiceOf({ options, analysis: "逐项比较。故选 C。" })).toBe("");
    expect(correctChoiceOf({ options, answer: "A", analysis: "正确答案：B。" })).toBe("A");
  });
});

describe("交卷与纠正", () => {
  it("本地判选择和填空，解答题没模型时不记；做错的进错题本，纠正后跟着改", async () => {
    const { database, sqlite, deps } = setup();
    const id = createSet(
      sqlite,
      { mode: "quick", subject: "数学", title: "快练", minutes: 0, ids: ["c1", "f1", "e1"] },
      NOW,
    );
    saveDraft(sqlite, id, { answers: { c1: { choice: "A" } }, ink: {}, elapsedSec: 10 });
    expect(getSet(sqlite, id).draft?.answers.c1?.choice).toBe("A");
    // 做题中拿不到答案
    expect(getSet(sqlite, id).questions[0]?.answer).toBeUndefined();

    const res = await submitSet(
      database,
      deps,
      id,
      {
        answers: { c1: { choice: "A" }, f1: { text: "2" }, e1: { text: "证明见下" } },
        ink: {
          e1: [
            [
              [1, 2, 0.5],
              [3, 4, 0.5],
            ],
          ],
        },
        inkSize: { width: 300, height: 400 },
        elapsedSec: 600,
      },
      { now: () => NOW },
    );
    expect(res.items.c1).toMatchObject({ result: "wrong", score: 0, feedback: "正确答案：B" });
    expect(res.items.f1).toMatchObject({ result: "correct", score: 5 });
    expect(res.items.e1?.result).toBeNull();
    expect(res.added).toBe(1);
    expect(res.got).toBe(5);
    const events = sqlite
      .prepare(
        "SELECT question_id q, result, ink_id FROM answer_events WHERE set_id = ? ORDER BY question_id",
      )
      .all(id);
    expect(events).toEqual([
      { q: "c1", result: "wrong", ink_id: null },
      { q: "f1", result: "correct", ink_id: null },
    ]);
    const view = getSet(sqlite, id);
    expect(view.status).toBe("submitted");
    expect(view.questions[0]?.answer).toBe("B");
    expect(sqlite.prepare("SELECT count(*) n FROM ink").get()).toEqual({ n: 1 });

    // 解答题自己判成部分对：补一条作答
    const r1 = await correctItem(database, id, "e1", "partial", NOW + 1);
    expect(r1.got).toBe(10);
    expect(
      sqlite.prepare("SELECT result FROM answer_events WHERE question_id = 'e1'").get(),
    ).toEqual({ result: "partial" });
    // 部分对也进错题本（和插件一样：没全对就进）
    expect(sqlite.prepare("SELECT archived FROM mistakes WHERE question_id = 'e1'").get()).toEqual({
      archived: 0,
    });
    // 选择题纠正成对：这套题记的错题归档
    await correctItem(database, id, "c1", "correct", NOW + 2);
    expect(sqlite.prepare("SELECT archived FROM mistakes WHERE question_id = 'c1'").get()).toEqual({
      archived: 1,
    });
    // 再改回错：错题回来
    await correctItem(database, id, "c1", "wrong", NOW + 3);
    expect(sqlite.prepare("SELECT archived FROM mistakes WHERE question_id = 'c1'").get()).toEqual({
      archived: 0,
    });
  });
});

it("解答题模型越界或非数字得分保留待判，不能截为满分或零分", async () => {
  const { database, sqlite, deps } = setup();
  const models = new ModelService({
    secrets: new MemorySecretStore(),
    withFaux: { tokensPerSecond: 0 },
  });
  await deps.settings.set("models.slots", { main: { provider: "faux", model: "faux-echo" } });
  try {
    for (const score of [11, "三", -1, null, "0x5", 0]) {
      const id = createSet(
        sqlite,
        { mode: "quick", subject: "数学", title: "测试", minutes: 0, ids: ["e1"] },
        NOW,
      );
      models.scriptFaux([fauxAssistantMessage(JSON.stringify({ score, correct: score === 0 }))]);
      const res = await submitSet(
        database,
        { ...deps, models },
        id,
        { answers: { e1: { text: "过程" } }, ink: {}, elapsedSec: 1 },
        { now: () => NOW },
      );
      expect(res.items.e1?.result).toBeNull();
      expect(sqlite.prepare("SELECT count(*) n FROM answer_events WHERE set_id=?").get(id)?.n).toBe(
        0,
      );
    }
  } finally {
    database.close();
  }
});
