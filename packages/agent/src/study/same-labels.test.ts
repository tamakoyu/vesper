/**
 * M4 验收：同一题在题库、快练、错题重练和学习会话里用同一份标注。
 * 合成题：旧归类（question_points）指向 A，按小问的重标结果（question_labels）指向 B；各处都应该看到 B。
 */
import { POINT_BY_ID } from "@vesper/core";
import {
  loadScoreInputs,
  migrate,
  openDatabase,
  readQuestionKnowledge,
  SettingsRepo,
} from "@vesper/db";
import type { ModelService } from "@vesper/models";
import { describe, expect, it } from "vitest";
import { bankIndex, questionDetail } from "./bank.ts";
import { listMistakes } from "./mistakes.ts";
import { createSet, getSet, selectQuestions, submitSet } from "./practice.ts";

const A = "数学/高等数学/函数、极限、连续/无穷小与无穷大#等价无穷小替换";
const B = "数学/高等数学/函数、极限、连续/数列极限与函数极限#幂指型极限";

describe("同一份标注", () => {
  it("题库、练习选题、成绩单、错题本、计分都读重标结果", async () => {
    expect(POINT_BY_ID.get(A) && POINT_BY_ID.get(B)).toBeTruthy();
    const d = openDatabase(":memory:");
    migrate(d.sqlite);
    const s = d.sqlite;
    s.prepare(
      "INSERT INTO questions (id, subject, source, paper, year, number, type, stem, options, answer, score, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
    ).run(
      "q1",
      "数学",
      "真题",
      "2030 数学一",
      2030,
      "1",
      "单选",
      "合成题",
      JSON.stringify([
        { key: "A", text: "1" },
        { key: "B", text: "2" },
      ]),
      "B",
      5,
      1,
    );
    s.prepare(
      "INSERT INTO question_points (question_id, point_id, relation, at, by) VALUES ('q1', ?, 'tested', 1, 'ai')",
    ).run(A);
    s.prepare(
      "INSERT INTO question_labels (question_id, part, ord, tested, methods, pattern, pattern_id, status, version, at) VALUES ('q1','整题',0,?,?,?,?, '草稿', 3, 1)",
    ).run(JSON.stringify([B]), "[]", "由幂指型极限的值反求参数", "m001.1");

    // 会话（bank_get / bank_search 用的就是它）和计分
    expect(readQuestionKnowledge(s, { questionId: "q1" })[0]?.tested).toEqual([B]);
    expect(loadScoreInputs(s).pointMap.q1?.tested).toEqual([B]);

    // 题库：格子 / 筛选和详情
    const idx = bankIndex(s, "数学", { typos: [], typoState: {} });
    const row = idx.questions[0];
    expect(row?.tested.map((i) => idx.points[i]?.id)).toEqual([B]);
    expect(row?.patterns.map((i) => idx.patterns[i]?.id)).toEqual(["m001.1"]);
    expect(questionDetail(s, "q1", { typos: [], typoState: {} })?.labels[0]?.tested[0]?.id).toBe(B);

    // 快练：按考点 / 考法选题
    expect(selectQuestions(s, { subject: "数学", count: 5, pick: "prefer", point: B }).ids).toEqual(
      ["q1"],
    );
    expect(selectQuestions(s, { subject: "数学", count: 5, pick: "prefer", point: A }).ids).toEqual(
      [],
    );
    expect(
      selectQuestions(s, { subject: "数学", count: 5, pick: "prefer", pattern: "m001.1" }).ids,
    ).toEqual(["q1"]);

    // 交卷：成绩单的主考点、错题本里的考点名
    const set = createSet(s, {
      mode: "quick",
      subject: "数学",
      title: "快练",
      minutes: 0,
      ids: ["q1"],
    });
    await submitSet(d, { models: {} as ModelService, settings: new SettingsRepo(d.db) }, set, {
      answers: { q1: { choice: "A" } },
      ink: {},
      elapsedSec: 5,
    });
    expect(getSet(s, set).questions[0]?.tested).toEqual(["幂指型极限"]);
    expect(listMistakes(s)[0]?.topic).toBe("幂指型极限");
  });
});
