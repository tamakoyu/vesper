import type { DatabaseSync } from "node:sqlite";
import { exactPoints, POINT_BY_ID, SYLLABUS_LEAVES } from "@vesper/core";
import { readQuestionKnowledge } from "@vesper/db";
import {
  type ConceptContrast408,
  type MathCalculation,
  type MathFormula,
  type MathMotherQuestion,
  PILOT_PATTERNS,
  type TEACHING_CARDS,
} from "@vesper/subject-packs";
import { type SpecialtyFile, specialtySchemas } from "./schemas.ts";

type Subject = "数学" | "408";
type TeachingCard = (typeof TEACHING_CARDS)[number] & { specialty?: MathMotherQuestion };
const chapters = new Map(
  SYLLABUS_LEAVES.map((leaf) => [[leaf.subject, ...leaf.path].join("/"), leaf.subject]),
);

export function readSpecialtyBank(db: DatabaseSync) {
  const knowledge = [
    ...readQuestionKnowledge(db, { subject: "数学" }),
    ...readQuestionKnowledge(db, { subject: "408" }),
  ];
  const questionInfo = db
    .prepare(`
    SELECT id, type, answer FROM questions WHERE subject IN ('数学', '408') AND source IN ('真题', '习题')
  `)
    .all() as { id: string; type: string; answer: string | null }[];
  const infoById = new Map(questionInfo.map((q) => [q.id, q]));
  const mathPatternIds = new Set(PILOT_PATTERNS.map((pattern) => pattern.id));
  const mathPapers = new Set<string>();
  for (const q of knowledge) {
    if (q.subject !== "数学") continue;
    if (q.source === "真题" && q.paper && q.number) mathPapers.add(`${q.paper}/${q.number}`);
    // 以 M3 的小问标注核对考法 ID，避免正在校验的教学卡把自己的 ID 加进目录。
    for (const part of q.parts) {
      if (part.patternId && part.status !== "需复核") mathPatternIds.add(part.patternId);
    }
  }
  const questions = new Map(knowledge.map((q) => [q.id, { ...q, ...infoById.get(q.id) }]));
  return { questions, mathPatternIds, mathPapers };
}

type Bank = ReturnType<typeof readSpecialtyBank>;
type BankQuestion = NonNullable<ReturnType<Bank["questions"]["get"]>>;
type Report = (path: string, message: string) => void;

function checkUnique(values: string[], path: string, report: Report) {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) report(path, `重复值 ${value}`);
    seen.add(value);
  }
}

class References {
  constructor(
    private report: Report,
    private bank?: Bank,
  ) {}

  chapter(id: string, subject: Subject, path: string) {
    if (chapters.get(id) !== subject) this.report(path, `找不到${subject}章节 ${id}`);
  }

  points(ids: string[], subject: Subject, path: string) {
    for (const [i, id] of ids.entries()) {
      if (POINT_BY_ID.get(id)?.subject !== subject)
        this.report(`${path}/${i}`, `找不到${subject}细知识点 ${id}`);
    }
  }

  pattern(id: string, path: string) {
    if (this.bank && !this.bank.mathPatternIds.has(id))
      this.report(path, `找不到 M3 数学考法 ${id}`);
  }

  question(id: string, subject: Subject, path: string, source?: string) {
    if (!this.bank) return;
    const q = this.bank.questions.get(id);
    if (q?.subject === subject && (source === undefined || q.source === source)) return q;
    this.report(path, `找不到${subject}${source ?? "题库"}题目 ${id}`);
  }
}

function checkCards(cards: TeachingCard[], refs: References, report: Report, bank?: Bank) {
  for (const [i, card] of cards.entries()) {
    const path = `/${i}`;
    for (const [j, paper] of card.papers.entries()) {
      if (bank && !bank.mathPapers.has(paper))
        report(`${path}/papers/${j}`, `找不到 M3 教学卡的数学真题 ${paper}`);
    }
    for (const [j, part] of card.parts.entries()) {
      const checkNames = (names: string[], field: string) => {
        for (const [k, name] of names.entries()) {
          if (!exactPoints("数学", [name]).length)
            report(`${path}/parts/${j}/${field}/${k}`, `找不到 M3 数学细点 ${name}`);
        }
      };
      checkNames(part.targets, "targets");
      for (const [k, route] of part.routes.entries()) {
        checkNames(route.methods, `routes/${k}/methods`);
        checkNames(route.requires, `routes/${k}/requires`);
      }
    }
    const specialty = card.specialty;
    if (!specialty) continue;
    const root = `${path}/specialty`;
    refs.chapter(specialty.chapterId, "数学", `${root}/chapterId`);
    refs.pattern(card.id, `${path}/id`);
    const checkQuestion = (id: string, field: string) => {
      const q = refs.question(id, "数学", field);
      if (q && !q.patterns.includes(card.id)) report(field, `题目 ${id} 没有关联考法 ${card.id}`);
    };
    checkQuestion(specialty.exampleQuestionId, `${root}/exampleQuestionId`);
    for (const [j, id] of specialty.variantQuestionIds.entries()) {
      const field = `${root}/variantQuestionIds/${j}`;
      if (id === specialty.exampleQuestionId) report(field, "变式和例题使用了同一个 ID");
      checkQuestion(id, field);
    }
  }
}

function checkFormulas(formulas: MathFormula[], refs: References) {
  for (const [i, formula] of formulas.entries()) {
    const path = `/${i}`;
    refs.chapter(formula.chapterId, "数学", `${path}/chapterId`);
    refs.points(formula.pointIds, "数学", `${path}/pointIds`);
    for (const [j, id] of formula.questionIds.entries())
      refs.question(id, "数学", `${path}/questionIds/${j}`, "真题");
  }
}

function checkCalculation(
  groups: MathCalculation[],
  refs: References,
  report: Report,
  bank?: Bank,
) {
  const authoredIds: string[] = [];
  for (const [i, group] of groups.entries()) {
    const path = `/${i}`;
    refs.chapter(group.chapterId, "数学", `${path}/chapterId`);
    const source = group.source;
    if (source.kind === "authored") {
      for (const [j, q] of source.questions.entries()) {
        authoredIds.push(q.id);
        refs.points(q.pointIds, "数学", `${path}/source/questions/${j}/pointIds`);
      }
      continue;
    }
    for (const [j, id] of source.patternIds.entries())
      refs.pattern(id, `${path}/source/patternIds/${j}`);
    const eligible = (q: BankQuestion) =>
      q.subject === "数学" &&
      q.type === "填空" &&
      !!q.answer?.trim() &&
      source.patternIds.some((id) => q.patterns.includes(id));
    if (source.questionIds) {
      for (const [j, id] of source.questionIds.entries()) {
        const field = `${path}/source/questionIds/${j}`;
        const q = refs.question(id, "数学", field);
        if (q && !eligible(q)) report(field, `题目 ${id} 应为命中考法且有答案的数学填空题`);
      }
    } else if (bank && ![...bank.questions.values()].some(eligible)) {
      report(`${path}/source/patternIds`, "没有命中考法且有答案的数学填空题");
    }
  }
  checkUnique(authoredIds, "/ 自编题 ID", report);
}

function checkContrasts(groups: ConceptContrast408[], refs: References, report: Report) {
  const authoredIds: string[] = [];
  for (const [i, group] of groups.entries()) {
    const path = `/${i}`;
    refs.chapter(group.chapterId, "408", `${path}/chapterId`);
    checkUnique(
      group.concepts.map((c) => c.name),
      `${path}/concepts`,
      report,
    );
    checkUnique(
      group.dimensions.map((d) => d.name),
      `${path}/dimensions`,
      report,
    );
    for (const [j, c] of group.concepts.entries())
      refs.points(c.pointIds, "408", `${path}/concepts/${j}/pointIds`);
    for (const [j, d] of group.dimensions.entries()) {
      if (d.cells.length !== group.concepts.length)
        report(`${path}/dimensions/${j}/cells`, "对照格数应等于概念数");
    }
    const bankIds: string[] = [];
    for (const [j, q] of group.selfTests.entries()) {
      const field = `${path}/selfTests/${j}`;
      if (q.kind === "bank") {
        bankIds.push(q.questionId);
        const linked = refs.question(q.questionId, "408", `${field}/questionId`);
        if (linked && linked.type !== "单选")
          report(`${field}/questionId`, `题目 ${q.questionId} 应为 408 单选题`);
        continue;
      }
      authoredIds.push(q.id);
      refs.points(q.pointIds, "408", `${field}/pointIds`);
      const keys = q.options.map((option) => option.key);
      checkUnique(keys, `${field}/options`, report);
      if (!keys.includes(q.answer)) report(`${field}/answer`, `选项中没有答案 ${q.answer}`);
    }
    checkUnique(bankIds, `${path}/selfTests`, report);
  }
  checkUnique(authoredIds, "/ 自编题 ID", report);
}

export function validateSpecialtyFile(file: SpecialtyFile, data: unknown, bank?: Bank) {
  const issues: string[] = [];
  const report: Report = (path, message) => issues.push(`${file}${path} ${message}`);
  const schema = specialtySchemas[file];
  if (!schema(data)) {
    for (const error of schema.errors ?? [])
      report(error.instancePath || "/", `${error.message} ${JSON.stringify(error.params)}`);
    return { count: 0, issues };
  }
  const records = data as { id: string }[];
  checkUnique(
    records.map((record) => record.id),
    "/",
    report,
  );
  const refs = new References(report, bank);
  switch (file) {
    case "teaching-cards.json": {
      const cards = records as TeachingCard[];
      checkCards(cards, refs, report, bank);
      return { count: cards.filter((card) => card.specialty).length, issues };
    }
    case "math-formulas.json":
      checkFormulas(records as MathFormula[], refs);
      break;
    case "math-calculation.json":
      checkCalculation(records as MathCalculation[], refs, report, bank);
      break;
    case "concept-contrast-408.json":
      checkContrasts(records as ConceptContrast408[], refs, report);
      break;
  }
  return { count: records.length, issues };
}
