import { newId } from "@vesper/core";
import { loadScoreInputs, migrate, openDatabase } from "@vesper/db";
import { CONCEPT_CONTRAST_408, MATH_CALCULATION } from "@vesper/subject-packs";
import { describe, expect, it } from "vitest";
import { matchesCalculationAnswer } from "./calculation-answer.ts";
import { listMistakes } from "./mistakes.ts";
import {
  gradeSpecialty,
  specialtyOverview,
  startSpecialty,
  undoSpecialtyMistake,
} from "./specialty.ts";

describe("专项", () => {
  it("计算短答精确接受等值分数、有限小数和标准公式写法，保留指数分组", () => {
    expect(matchesCalculationAnswer("0.375", "$\\frac38$")).toBe(true);
    expect(matchesCalculationAnswer("2/6", "$\\frac{1}{3}$。")).toBe(true);
    expect(matchesCalculationAnswer("e^-0.5", "$\\mathrm{e}^{-\\frac{1}{2}}$")).toBe(true);
    expect(matchesCalculationAnswer("4e^2", "e^2")).toBe(false);
    expect(matchesCalculationAnswer("e^1/2", "e^(1/2)")).toBe(false);
    expect(matchesCalculationAnswer("0.3333", "1/3")).toBe(false);
  });

  it("自编计算题只记录一次，作答和耗时进入统计，并交给拾星读取", () => {
    const database = openDatabase(":memory:");
    migrate(database.sqlite);
    const chapterId = "数学/高等数学/函数、极限、连续";
    const pointId = `${chapterId}/数列极限与函数极限#幂指型极限`;
    MATH_CALCULATION.push({
      id: "test.calculation",
      chapterId,
      name: "合成计算组",
      source: {
        kind: "authored",
        questions: [
          {
            id: "example",
            stem: "合成题干",
            pointIds: [pointId],
            answer: "1/2",
            analysis: "合成解析",
          },
        ],
      },
    });
    try {
      const { runId, questions, limitSec } = startSpecialty(
        database.sqlite,
        "calculation",
        "test.calculation",
      );
      expect(limitSec).toBe(60);
      expect(questions[0]).not.toHaveProperty("answer");
      const questionId = questions[0]?.id ?? "";
      const input = {
        attemptId: newId(),
        runId,
        questionId,
        groupId: "test.calculation",
        answer: "0.5",
        durationMs: 1800,
      };
      const first = gradeSpecialty(database, "calculation", input);
      const retry = gradeSpecialty(database, "calculation", input);
      expect(retry.eventId).toBe(first.eventId);
      expect(first.correct).toBe(true);
      expect(loadScoreInputs(database.sqlite).bankEvents.get(questionId)).toEqual([
        expect.objectContaining({ correct: true, source: "专项", pointIds: [pointId] }),
      ]);
      expect(specialtyOverview(database.sqlite, "数学").calculationStats?.week).toEqual({
        count: 1,
        correct: 1,
        averageMs: 1800,
      });
    } finally {
      MATH_CALCULATION.pop();
      database.close();
    }
  });

  it("辨析错题进错题本，撤销只移出相应新错题，作答记录保留", () => {
    const database = openDatabase(":memory:");
    migrate(database.sqlite);
    CONCEPT_CONTRAST_408.push({
      id: "test.contrast",
      chapterId: "408/数据结构/基本概念与算法分析",
      name: "合成辨析",
      concepts: [],
      dimensions: [],
      pitfalls: [],
      selfTests: [
        {
          kind: "authored",
          id: "choice",
          stem: "合成单选",
          pointIds: [],
          options: [
            { key: "A", text: "选项一" },
            { key: "B", text: "选项二" },
          ],
          answer: "B",
          analysis: "合成解析",
        },
      ],
    });
    try {
      const { runId, questions } = startSpecialty(database.sqlite, "contrast", "test.contrast");
      const questionId = questions[0]?.id ?? "";
      const input = {
        attemptId: newId(),
        runId,
        questionId,
        groupId: "test.contrast",
        answer: "A",
        durationMs: 900,
      };
      const wrong = gradeSpecialty(database, "contrast", input);
      expect(wrong).toMatchObject({ correct: false, mistake: true, undoable: true });
      expect(listMistakes(database.sqlite)).toEqual([
        expect.objectContaining({ questionId, source: "专项" }),
      ]);
      expect(undoSpecialtyMistake(database.sqlite, wrong.eventId)).toBe(true);
      expect(listMistakes(database.sqlite)).toEqual([]);
      expect(gradeSpecialty(database, "contrast", input)).toMatchObject({
        eventId: wrong.eventId,
        mistake: false,
      });
      expect(loadScoreInputs(database.sqlite).bankEvents.get(questionId)).toHaveLength(1);
      const next = gradeSpecialty(database, "contrast", { ...input, attemptId: newId() });
      expect(next).toMatchObject({ mistake: true, undoable: false });
      expect(undoSpecialtyMistake(database.sqlite, wrong.eventId)).toBe(false);
      expect(listMistakes(database.sqlite)).toHaveLength(1);
    } finally {
      CONCEPT_CONTRAST_408.pop();
      database.close();
    }
  });
});
