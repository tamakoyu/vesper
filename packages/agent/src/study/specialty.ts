import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { fsrs, newId, POINT_BY_ID, SYLLABUS_LEAVES, TEACHING_PATTERNS } from "@vesper/core";
import { type Database, readQuestionKnowledge } from "@vesper/db";
import {
  BOUNDARIES,
  CONCEPT_CONTRAST_408,
  MATH_CALCULATION,
  MATH_FORMULAS,
  type MathMotherQuestion,
  TEACHING_CARDS,
} from "@vesper/subject-packs";
import { questionDetail } from "./bank.ts";
import { isNumericCalculationAnswer, matchesCalculationAnswer } from "./calculation-answer.ts";
import { correctChoiceOf, evaluateNow } from "./practice.ts";

export type SpecialtySubject = "数学" | "408";
type Kind = "calculation" | "contrast";

function groupBy<T, K>(items: T[], keyOf: (item: T) => K) {
  const groups = new Map<K, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const existing = groups.get(key);
    if (existing) existing.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

const leaves = new Map(SYLLABUS_LEAVES.map((leaf) => [leaf.id, leaf]));
const chapterOf = (pointId: string) =>
  POINT_BY_ID.get(pointId)?.leaf.split("/").slice(0, -1).join("/");

function syllabus(subject: SpecialtySubject) {
  const modules = new Map<
    string,
    {
      name: string;
      chapters: Map<string, { id: string; name: string; points: { id: string; name: string }[] }>;
    }
  >();
  for (const { id, name, path } of SYLLABUS_LEAVES.filter((leaf) => leaf.subject === subject)) {
    const [moduleName, chapterName] = path;
    if (!moduleName || !chapterName) continue;
    const module = modules.get(moduleName) ?? { name: moduleName, chapters: new Map() };
    const chapterId = [subject, ...path].join("/");
    const chapter = module.chapters.get(chapterId) ?? {
      id: chapterId,
      name: chapterName,
      points: [],
    };
    chapter.points.push({ id, name });
    module.chapters.set(chapterId, chapter);
    modules.set(moduleName, module);
  }
  return [...modules.values()].map(({ name, chapters }) => ({
    name,
    chapters: [...chapters.values()],
  }));
}

interface Option {
  key: string;
  text: string;
}
interface BankRow {
  id: string;
  source: string;
  paper: string | null;
  book: string | null;
  number: string | null;
  stem: string;
  type: string;
  options: string | null;
  answer: string | null;
  analysis: string | null;
  has_figure: number;
  figure_missing: number;
  material_id: string | null;
}
type Group = { id: string; name: string; chapterId: string; questionIds: string[] };
interface AuthoredQuestion {
  id: string;
  stem: string;
  answer: string;
  analysis: string;
  pointIds: string[];
  options?: Option[];
}
interface BankSummary {
  id: string;
  paper: string | null;
  book: string | null;
  number: string | null;
  preview: string;
}
const bankSummary = ({ id, paper, book, number, stem }: BankRow): BankSummary => ({
  id,
  paper,
  book,
  number,
  preview:
    stem
      .split("\n")
      .find((line) => line.trim())
      ?.slice(0, 160) ?? "",
});

function asAuthored(kind: Kind, q: AuthoredQuestion) {
  // 内容修订后保留用户已答过的原题快照。
  const { id, stem, answer, analysis, pointIds, options } = q;
  const revision = createHash("sha256")
    .update(JSON.stringify([stem, answer, analysis, pointIds, options]))
    .digest("hex")
    .slice(0, 16);
  return { ...q, id: `specialty:${kind}:${id}:${revision}` };
}
const optionsOf = (q: BankRow): Option[] => JSON.parse(q.options ?? "null") ?? [];
const choiceKey = (q: BankRow) =>
  correctChoiceOf({
    answer: q.answer,
    analysis: q.analysis,
    options: optionsOf(q),
  });
const choiceReady = (q: BankRow) =>
  q.type === "单选" && !q.figure_missing && optionsOf(q).length >= 2 && choiceKey(q).length === 1;

function catalog(sqlite: DatabaseSync, subject: SpecialtySubject) {
  const rows = sqlite
    .prepare(`
    SELECT id, source, paper, book, number, stem, type, options, answer, analysis, has_figure, figure_missing, material_id
    FROM questions WHERE subject=? AND source IN ('真题', '习题') ORDER BY year DESC, rowid
  `)
    .all(subject) as unknown as BankRow[];
  const bank = new Map(rows.map((q) => [q.id, q]));
  const knowledge = readQuestionKnowledge(sqlite, { subject });
  const authored = new Map<string, AuthoredQuestion>();
  const calculations: Group[] = [];
  const contrasts = CONCEPT_CONTRAST_408.map((card) => ({
    ...card,
    questionIds: [] as string[],
  }));
  if (subject === "数学") {
    for (const { id, chapterId, name, source } of MATH_CALCULATION) {
      const questionIds =
        source.kind === "authored"
          ? source.questions.map((item) => {
              const q = asAuthored("calculation", item);
              authored.set(q.id, q);
              return q.id;
            })
          : knowledge
              .filter((k) => {
                const q = bank.get(k.id);
                return (
                  q?.type === "填空" &&
                  q.answer?.trim() &&
                  !q.figure_missing &&
                  (!source.questionIds || source.questionIds.includes(k.id)) &&
                  k.patterns.some((pattern) => source.patternIds.includes(pattern))
                );
              })
              .map((k) => k.id);
      if (questionIds.length) calculations.push({ id, chapterId, name, questionIds });
    }

    // 科目包缺少专项题源的章，仍可练习有单一数值答案、无需题图的题库填空。
    const configured = new Set(calculations.map((g) => g.chapterId));
    const chapterGroups = new Map<string, Group>();
    for (const k of knowledge) {
      const q = bank.get(k.id);
      if (
        q?.type !== "填空" ||
        q.source !== "真题" ||
        !q.answer ||
        q.has_figure ||
        q.material_id ||
        !isNumericCalculationAnswer(q.answer)
      )
        continue;
      const chapters = new Set(k.tested.map(chapterOf));
      for (const chapterId of chapters) {
        if (!chapterId || configured.has(chapterId)) continue;
        const g = chapterGroups.get(chapterId) ?? {
          id: `bank:${chapterId}`,
          chapterId,
          name: `${chapterId.split("/").at(-1)} · 真题填空`,
          questionIds: [],
        };
        g.questionIds.push(k.id);
        chapterGroups.set(chapterId, g);
      }
    }
    calculations.push(...chapterGroups.values());
  } else {
    for (const card of contrasts) {
      card.questionIds = card.selfTests.flatMap((item) => {
        if (item.kind === "bank") {
          const q = bank.get(item.questionId);
          return q && choiceReady(q) ? [q.id] : [];
        }
        const q = asAuthored("contrast", item);
        authored.set(q.id, q);
        return [q.id];
      });
    }

    // 复用已经随科目包发布的 408 细点辨析，题例取有有效选项与答案的同考点单选。
    const configured = new Set(contrasts.map((card) => card.chapterId));
    const pointsByName = new Map(
      [...POINT_BY_ID.values()]
        .filter((point) => point.subject === "408")
        .map((p) => [p.name, p.id]),
    );
    for (const family of BOUNDARIES.families.filter((f) => f.subject === "408")) {
      const definitions: Record<string, string> = family.definitions;
      const concepts = family.points.flatMap((name) => {
        const id = pointsByName.get(name);
        return id && definitions[name] ? [{ name, pointIds: [id] }] : [];
      });
      const byChapter = groupBy(concepts, (concept) => chapterOf(concept.pointIds[0] as string));
      for (const [chapterId, items] of byChapter) {
        if (!chapterId || configured.has(chapterId) || items.length < 2) continue;
        const pointIds = new Set(items.flatMap((item) => item.pointIds));
        const questionIds = knowledge
          .flatMap((k) => {
            const q = bank.get(k.id);
            return q && k.tested.some((p) => pointIds.has(p)) && choiceReady(q) ? [q.id] : [];
          })
          .slice(0, 3);
        contrasts.push({
          id: `boundary:${family.id}:${chapterId}`,
          chapterId,
          name: items.map((c) => c.name).join(" / "),
          concepts: items,
          dimensions: [{ name: "辨析要点", cells: items.map((c) => definitions[c.name] ?? "") }],
          pitfalls: [],
          selfTests: [],
          questionIds,
        });
      }
    }
  }
  return { bank, knowledge, authored, calculations, contrasts };
}

function motherQuestions({ bank, knowledge }: ReturnType<typeof catalog>) {
  const configured = new Map(
    TEACHING_CARDS.map((card: { id: string; specialty?: MathMotherQuestion }) => [
      card.id,
      card.specialty,
    ]),
  );
  const byPaper = new Map([...bank.values()].map((q) => [`${q.paper}/${q.number}`, q.id]));
  return TEACHING_PATTERNS.filter((card) => card.subject === "数学").flatMap((card) => {
    const spec = configured.get(card.id);
    const chapterId =
      spec?.chapterId ?? card.parts.flatMap((part) => part.targets.map(chapterOf)).find(Boolean);
    if (!chapterId) return [];
    const related = knowledge.filter((k) => k.patterns.includes(card.id)).map((k) => k.id);
    const paperIds = card.papers.flatMap((paper) => {
      const id = byPaper.get(paper);
      return id ? [id] : [];
    });
    const exampleId = spec?.exampleQuestionId ?? paperIds[0] ?? related[0];
    const refs = (ids: string[]) =>
      ids.flatMap((id) => {
        const q = bank.get(id);
        return q ? [bankSummary(q)] : [];
      });
    const examples = exampleId ? refs([exampleId]) : [];
    const variants = refs(
      spec?.variantQuestionIds ??
        [...new Set([...paperIds, ...related])].filter((id) => id !== exampleId).slice(0, 8),
    );
    return [{ id: card.id, chapterId, name: card.name, parts: card.parts, examples, variants }];
  });
}

const CALC_ORIGIN = "specialty-calculation";
const CONTRAST_ORIGIN = "specialty-contrast";

function stats(rows: { duration_ms: number; result: string }[]) {
  return {
    count: rows.length,
    correct: rows.filter((row) => row.result === "correct").length,
    averageMs: rows.length ? rows.reduce((sum, row) => sum + row.duration_ms, 0) / rows.length : 0,
  };
}

function calculationStats(sqlite: DatabaseSync) {
  const rows = sqlite
    .prepare(`
    SELECT result, at, duration_ms, json_extract(note, '$.groupId') AS group_id,
      json_extract(note, '$.runId') AS run_id
    FROM answer_events WHERE origin=? ORDER BY at DESC, rowid DESC
  `)
    .all(CALC_ORIGIN) as {
    result: string;
    at: number;
    duration_ms: number;
    group_id: string;
    run_id: string;
  }[];
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  const groupRows = groupBy(rows, (row) => row.group_id);
  return {
    week: stats(rows.filter((row) => row.at >= d.getTime())),
    groups: Object.fromEntries(
      [...groupRows].map(([id, items]) => [
        id,
        stats(items.filter((row) => row.run_id === items[0]?.run_id)),
      ]),
    ),
  };
}

export function specialtyOverview(sqlite: DatabaseSync, subject: SpecialtySubject) {
  const data = catalog(sqlite, subject);
  const modules = syllabus(subject);
  const bankCount = [...data.bank.values()].filter((q) => q.source === "真题").length;
  const score =
    subject === "数学" ? evaluateNow(sqlite).subjects.find((s) => s.key === subject) : undefined;
  const mastery = Object.fromEntries(
    score?.modules.flatMap((m) =>
      m.chapters.flatMap((c) => [
        [`${subject}/${m.name}/${c.name}`, c.max ? c.score / c.max : 0] as const,
        ...c.leaves.map((p) => [p.id, p.m] as const),
      ]),
    ) ?? [],
  );
  return {
    modules,
    bankCount,
    mastery,
    pointNames: Object.fromEntries(
      [...POINT_BY_ID.values()].filter((p) => p.subject === subject).map((p) => [p.id, p.name]),
    ),
    mothers: subject === "数学" ? motherQuestions(data) : [],
    formulas:
      subject === "数学"
        ? MATH_FORMULAS.map((formula) => ({
            ...formula,
            questions: formula.questionIds.flatMap((id) => {
              const q = data.bank.get(id);
              return q ? [bankSummary(q)] : [];
            }),
            points: [
              ...new Set(
                formula.pointIds.flatMap((id) => {
                  const leaf = leaves.get(POINT_BY_ID.get(id)?.leaf ?? "");
                  return leaf ? [leaf] : [];
                }),
              ),
            ].map(({ id, name }) => ({ id, name })),
          }))
        : [],
    calculations: data.calculations.map(({ questionIds, ...group }) => ({
      ...group,
      count: questionIds.length,
    })),
    calculationStats: subject === "数学" ? calculationStats(sqlite) : undefined,
    contrasts: subject === "408" ? data.contrasts.map(({ selfTests, ...card }) => card) : [],
  };
}

export type SpecialtyOverview = ReturnType<typeof specialtyOverview>;

export interface SpecialtyPrompt {
  id: string;
  groupId: string;
  stem: string;
  options: Option[] | null;
  material: string | null;
  figures: { kind: string; path: string }[];
}
export function startSpecialty(
  sqlite: DatabaseSync,
  kind: Kind,
  groupId: string,
  moduleName?: string,
  retryIds?: string[],
) {
  const data = catalog(sqlite, kind === "calculation" ? "数学" : "408");
  const groups =
    kind === "calculation" && groupId === "mixed"
      ? data.calculations.filter((group) => group.chapterId.split("/")[1] === moduleName)
      : (kind === "calculation" ? data.calculations : data.contrasts).filter(
          (group) => group.id === groupId,
        );
  const eligible = new Map<string, string>();
  for (const group of groups) {
    for (const id of group.questionIds) if (!eligible.has(id)) eligible.set(id, group.id);
  }
  const ids = retryIds
    ? [...new Set(retryIds)].filter((id) => eligible.has(id))
    : [...eligible.keys()];
  if (!ids.length) throw new Error("没有可用的题目");
  if (kind === "calculation" && !retryIds) {
    for (let i = ids.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [ids[i], ids[j]] = [ids[j] as string, ids[i] as string];
    }
  }
  const questions: SpecialtyPrompt[] = [];
  const limit = kind === "calculation" ? 10 : ids.length;
  for (const id of ids.slice(0, limit)) {
    const source = data.authored.get(id);
    const q = source ?? questionDetail(sqlite, id, { typos: [], typoState: {} });
    const group = eligible.get(id);
    if (!q || !group) continue;
    questions.push({
      id,
      groupId: group,
      stem: q.stem,
      options: q.options ?? null,
      material: "material" in q ? (q.material?.body ?? null) : null,
      figures: "figures" in q ? q.figures : [],
    });
  }
  return {
    runId: newId(),
    questions,
    limitSec: kind === "calculation" ? questions.length * 60 : null,
  };
}

export type SpecialtyRun = ReturnType<typeof startSpecialty>;

export interface SpecialtyAnswer {
  attemptId: string;
  runId: string;
  groupId: string;
  questionId: string;
  answer: string;
  durationMs: number;
}

export function gradeSpecialty(database: Database, kind: Kind, input: SpecialtyAnswer) {
  const { sqlite } = database;
  const subject = kind === "calculation" ? "数学" : "408";
  const data = catalog(sqlite, subject);
  const group = (kind === "calculation" ? data.calculations : data.contrasts).find(
    (g) => g.id === input.groupId,
  );
  if (!group?.questionIds.includes(input.questionId)) throw new Error("这道题不在当前专项中");
  const authored = data.authored.get(input.questionId);
  const bank = data.bank.get(input.questionId);
  const q = authored ?? bank;
  if (!q) throw new Error("找不到这道题");

  const answer = input.answer.trim();
  const isChoice = kind === "contrast";
  const options = authored?.options ?? (bank ? optionsOf(bank) : []);
  const expected = isChoice && bank ? choiceKey(bank) : (q.answer?.trim() ?? "");
  if (!expected) throw new Error("这道题没有可用的参考答案");
  if (isChoice && !options.some((option) => option.key.toUpperCase() === answer))
    throw new Error("请选择一个选项");
  const correct = isChoice
    ? answer === expected.toUpperCase()
    : matchesCalculationAnswer(answer, expected);
  const origin = kind === "calculation" ? CALC_ORIGIN : CONTRAST_ORIGIN;
  const at = Date.now();
  const eventId = newId(at);
  const result = {
    correct,
    expected,
    analysis: q.analysis ?? "",
    eventId,
    mistake: false,
    undoable: false,
  };

  sqlite.exec("BEGIN IMMEDIATE");
  try {
    const previous = sqlite
      .prepare(`
      SELECT e.id, e.result, e.question_id, json_extract(e.note,'$.runId') AS run_id,
        m.id AS mistake_id, m.first_event_id, m.state, m.reps
      FROM answer_events e LEFT JOIN mistakes m ON m.question_id=e.question_id AND m.archived=0
      WHERE e.origin=? AND e.origin_id=?
    `)
      .get(origin, input.attemptId);
    if (previous) {
      if (previous.question_id !== input.questionId || previous.run_id !== input.runId)
        throw new Error("此作答已用于另一道题");
      sqlite.exec("COMMIT");
      return {
        ...result,
        correct: previous.result === "correct",
        eventId: String(previous.id),
        mistake: !!previous.mistake_id && previous.result === "wrong",
        undoable:
          previous.first_event_id === previous.id &&
          previous.state === "new" &&
          previous.reps === 0,
      };
    }
    if (authored) {
      sqlite
        .prepare(`
        INSERT INTO questions (id,subject,source,type,stem,options,answer,analysis,created_at)
        VALUES (?,?,'自编',?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING
      `)
        .run(
          authored.id,
          subject,
          isChoice ? "单选" : "填空",
          authored.stem,
          authored.options ? JSON.stringify(authored.options) : null,
          expected,
          authored.analysis,
          at,
        );
      const addPoint = sqlite.prepare(`
        INSERT OR IGNORE INTO question_points (question_id,point_id,relation,at,by) VALUES (?,?,'tested',?,'pack')
      `);
      for (const id of authored.pointIds) addPoint.run(authored.id, id, at);
    }
    sqlite
      .prepare(`
      INSERT INTO answer_events (id,question_id,at,result,answer_text,answer_choice,context,source_label,
        duration_ms,feedback,point_ids,note,origin,origin_id)
      VALUES (?,?,?,?,?,?,'drill','专项',?,?,?,?,?,?)
    `)
      .run(
        eventId,
        q.id,
        at,
        correct ? "correct" : "wrong",
        isChoice ? null : answer,
        isChoice ? answer : null,
        input.durationMs,
        q.analysis,
        authored ? JSON.stringify(authored.pointIds) : null,
        JSON.stringify({ groupId: input.groupId, runId: input.runId }),
        origin,
        input.attemptId,
      );
    if (isChoice && !correct) {
      const current = sqlite.prepare("SELECT id FROM mistakes WHERE question_id=?").get(q.id);
      if (current) {
        sqlite.prepare("UPDATE mistakes SET archived=0 WHERE id=?").run(current.id ?? null);
      } else {
        const first = (authored?.pointIds ??
          data.knowledge.find((k) => k.id === q.id)?.tested)?.[0];
        const card = fsrs.newCard(at);
        sqlite
          .prepare(`
          INSERT INTO mistakes (id,question_id,first_event_id,topic,learner_answer,source,diagnosis,
            state,due,stability,fsrs_difficulty,created_at)
          VALUES (?,?,?,?,?,'专项',?,?,?,?,?,?)
        `)
          .run(
            newId(at),
            q.id,
            eventId,
            POINT_BY_ID.get(first ?? "")?.name ?? group.name,
            answer,
            q.analysis,
            card.state,
            card.due,
            card.stability,
            card.difficulty,
            at,
          );
        result.undoable = true;
      }
      result.mistake = true;
    }
    sqlite.exec("COMMIT");
    return result;
  } catch (error) {
    sqlite.exec("ROLLBACK");
    throw error;
  }
}

export type SpecialtyVerdict = ReturnType<typeof gradeSpecialty>;

export function undoSpecialtyMistake(sqlite: DatabaseSync, eventId: string) {
  const change = sqlite
    .prepare(`
    UPDATE mistakes AS m SET archived=1
    WHERE m.first_event_id=? AND m.archived=0 AND m.state='new' AND m.reps=0
      AND EXISTS (SELECT 1 FROM answer_events e WHERE e.id=m.first_event_id AND e.origin=? AND e.result='wrong')
      AND NOT EXISTS (
        SELECT 1 FROM answer_events e, answer_events first
        WHERE first.id=m.first_event_id AND e.question_id=m.question_id
          AND e.result IN ('wrong','partial','careless') AND e.rowid>first.rowid
      )
  `)
    .run(eventId, CONTRAST_ORIGIN);
  return Number(change.changes) > 0;
}
