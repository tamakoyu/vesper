import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { migrate } from "@vesper/db";
import { describe, expect, it } from "vitest";
import type { SpecialtyFile } from "./schemas.ts";
import { specialtySchemas } from "./schemas.ts";
import { readSpecialtyBank, validateSpecialtyFile } from "./validate.ts";

const mathChapter = "数学/高等数学/函数、极限、连续";
const mathPoint = `${mathChapter}/无穷小与无穷大#等价无穷小替换`;
const chapter408 = "408/计算机组成原理/中央处理器";
const point408 = `${chapter408}/多处理器#SISD SIMD MIMD与向量处理器`;
const pattern = "m003.1";
const authored = { id: "drill-1", stem: "合成题面", answer: "1", analysis: "合成答案说明" };

const mother = {
  id: pattern,
  name: "合成母题",
  papers: ["测试卷/1"],
  parts: [
    {
      part: "整题",
      targets: ["等价无穷小替换"],
      routes: [
        {
          signal: "合成识别信号",
          methods: ["等价无穷小替换"],
          requires: [],
          steps: ["合成步骤"],
        },
      ],
      probes: [],
    },
  ],
  specialty: {
    chapterId: mathChapter,
    exampleQuestionId: "math-example",
    variantQuestionIds: ["math-variant"],
  },
};
const formula = {
  id: "formula-1",
  chapterId: mathChapter,
  name: "合成公式",
  latex: "x=x",
  conditions: [],
  derivation: ["合成推导"],
  pointIds: [mathPoint],
  questionIds: ["math-example"],
};
const calculation = {
  id: "calc-1",
  chapterId: mathChapter,
  name: "合成筛选",
  source: { kind: "bank", patternIds: [pattern], questionIds: ["math-variant"] },
};
const calculationAuthored = {
  id: "calc-2",
  chapterId: mathChapter,
  name: "合成自编练习",
  source: { kind: "authored", questions: [{ ...authored, pointIds: [mathPoint] }] },
};
const contrast = {
  id: "contrast-1",
  chapterId: chapter408,
  name: "合成辨析",
  concepts: [
    { name: "概念甲", pointIds: [point408] },
    { name: "概念乙", pointIds: [point408] },
  ],
  dimensions: [{ name: "维度", cells: ["甲列", "乙列"] }],
  pitfalls: ["合成易错点"],
  selfTests: [
    { kind: "bank", questionId: "408-choice" },
    {
      kind: "authored",
      ...authored,
      pointIds: [point408],
      answer: "B",
      options: [
        { key: "A", text: "甲" },
        { key: "B", text: "乙" },
      ],
    },
  ],
};

function fixtureBank() {
  const db = new DatabaseSync(":memory:");
  try {
    migrate(db);
    const question = db.prepare(`
      INSERT INTO questions (id, subject, source, type, stem, paper, number, answer)
      VALUES (?, ?, ?, ?, '合成题', ?, '1', ?)
    `);
    question.run("math-example", "数学", "真题", "解答", "测试卷", "1");
    question.run("math-variant", "数学", "习题", "填空", null, "1");
    question.run("math-unrelated", "数学", "真题", "填空", "另一卷", "1");
    question.run("math-no-answer", "数学", "习题", "填空", null, null);
    question.run("408-choice", "408", "真题", "单选", "408 测试卷", "A");
    question.run("408-written", "408", "真题", "解答", "408 另一卷", null);
    const label = db.prepare(`
      INSERT INTO question_labels (question_id, part, tested, methods, pattern_id, status, version, at)
      VALUES (?, '整题', ?, '[]', ?, '已复核', 1, 0)
    `);
    for (const id of ["math-example", "math-variant", "math-no-answer"]) {
      label.run(id, JSON.stringify([mathPoint]), pattern);
    }
    return readSpecialtyBank(db);
  } finally {
    db.close();
  }
}

describe("M5 专项数据校验", () => {
  it("实际科目包文件通过结构和考纲检查", () => {
    for (const file of Object.keys(specialtySchemas) as SpecialtyFile[]) {
      const url = new URL(`../../../packages/subject-packs/data/${file}`, import.meta.url);
      expect(validateSpecialtyFile(file, JSON.parse(readFileSync(url, "utf8"))).issues).toEqual([]);
    }
  });

  it("四种数据和旧教学卡均可通过，题库筛选也允许省略显式题目 ID", () => {
    const bank = fixtureBank();
    const { specialty: _specialty, ...legacy } = mother;
    expect(
      validateSpecialtyFile("teaching-cards.json", [{ ...legacy, id: "legacy" }, mother], bank),
    ).toEqual({ count: 1, issues: [] });
    expect(validateSpecialtyFile("math-formulas.json", [formula], bank).issues).toEqual([]);
    expect(
      validateSpecialtyFile(
        "math-calculation.json",
        [
          calculation,
          calculationAuthored,
          {
            ...calculation,
            id: "calc-filter",
            source: { kind: "bank", patternIds: [pattern] },
          },
        ],
        bank,
      ).issues,
    ).toEqual([]);
    expect(validateSpecialtyFile("concept-contrast-408.json", [contrast], bank).issues).toEqual([]);
  });

  it("拒绝重复题目、无效考法、科目不符、缺答案和没有命中的筛选", () => {
    const bank = fixtureBank();
    const mathIssues = validateSpecialtyFile(
      "teaching-cards.json",
      [
        {
          ...mother,
          specialty: {
            ...mother.specialty,
            variantQuestionIds: ["math-example", "math-unrelated"],
          },
        },
      ],
      bank,
    ).issues;
    expect(mathIssues.join("\n")).toMatch(/同一个 ID[\s\S]*没有关联考法/);
    const formulaIssues = validateSpecialtyFile(
      "math-formulas.json",
      [
        {
          ...formula,
          chapterId: chapter408,
          pointIds: [point408],
          questionIds: ["missing", "408-choice", "math-variant"],
        },
      ],
      bank,
    ).issues;
    expect(formulaIssues.map((issue) => issue.split(" ")[0])).toEqual([
      "math-formulas.json/0/chapterId",
      "math-formulas.json/0/pointIds/0",
      "math-formulas.json/0/questionIds/0",
      "math-formulas.json/0/questionIds/1",
      "math-formulas.json/0/questionIds/2",
    ]);
    const calcIssues = validateSpecialtyFile(
      "math-calculation.json",
      [
        {
          ...calculation,
          source: { kind: "bank", patternIds: [pattern], questionIds: ["math-no-answer"] },
        },
        {
          ...calculation,
          id: "calc-no-match",
          source: { kind: "bank", patternIds: ["invented"] },
        },
      ],
      bank,
    ).issues;
    expect(calcIssues.join("\n")).toMatch(/填空题[\s\S]*找不到 M3 数学考法[\s\S]*没有命中/);
  });

  it("拒绝无效辨析表、自测答案和额外题干字段", () => {
    const bank = fixtureBank();
    const issues = validateSpecialtyFile(
      "concept-contrast-408.json",
      [
        {
          ...contrast,
          dimensions: [{ name: "维度", cells: ["甲列", "乙列", "多出一列"] }],
          selfTests: [
            { kind: "bank", questionId: "408-written" },
            {
              ...authored,
              kind: "authored",
              pointIds: [point408],
              answer: "C",
              options: [
                { key: "A", text: "甲" },
                { key: "A", text: "乙" },
              ],
            },
          ],
        },
      ],
      bank,
    ).issues;
    expect(issues.join("\n")).toMatch(/对照格数[\s\S]*408 单选题[\s\S]*重复值[\s\S]*没有答案/);
    expect(
      validateSpecialtyFile("math-formulas.json", [{ ...formula, stem: "额外题干" }]).issues.join(
        "\n",
      ),
    ).toMatch(/additionalProperty.*stem/);
  });
});
