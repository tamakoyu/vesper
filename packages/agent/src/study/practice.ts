/**
 * 快练 / 模考（移植自插件 bank.cjs 的 select / gradeOne / diagnose 和 backend 的 quiz.start / quiz.submit）。
 *
 * - 选题：每道题按「做过没有」分档：0 没做过 · 1 上次做错 · 2 上次做对 · 3 三天内刚做过；阅读、综合题按材料整组抽。
 * - 一套题 = practice_sets 一行 + practice_set_items；做到一半的作答和手写存在 result.draft，关掉再打开能接着做。
 * - 整套共用一块手写板：每题一页，交卷时存进 ink 表（practice_sets.ink_id），作答事件也指向它。
 * - 交卷：选择题本地判，填空和标准答案一样直接判对，其余交给主模型按步骤给分；作答进 answer_events（快练 / 模考），
 *   做错的进错题本（英语不进），前后各算一次拾星看这套题的影响。判过的每题都能纠正。
 */
import type { DatabaseSync } from "node:sqlite";
import {
  type AnswerResult,
  createScoreEngine,
  type Evaluation,
  newId,
  POINT_BY_ID,
} from "@vesper/core";
import {
  type Database,
  loadScoreInputs,
  MistakesRepo,
  readQuestionKnowledge,
  type SettingsRepo,
} from "@vesper/db";
import type { ModelService } from "@vesper/models";
import type { ImageRef } from "../files.ts";
import { scoreProblem } from "../score-input.ts";
import { decimalValue } from "../tool-input.ts";
import { sameAnswer } from "../tools.ts";
import { askJson, ModelUnavailable } from "./llm.ts";
import { atomic } from "./study-days.ts";

export const CHOICE_TYPES = ["单选", "多选", "完形", "阅读", "新题型"];
export const READING_ERRORS = [
  "偷换概念",
  "以偏概全",
  "无中生有",
  "正反混淆",
  "因果倒置",
  "过度推断",
  "答非所问",
  "定位错误",
  "词汇/长难句没读懂",
];
export const GENERAL_ERRORS = [
  "概念不清",
  "公式记错",
  "计算失误",
  "审题错误",
  "方法选择",
  "知识盲区",
  "其他",
];

type Row = Record<string, unknown>;
const json = <T>(v: unknown, d: T): T => {
  if (typeof v !== "string") return (v as T) ?? d;
  try {
    return JSON.parse(v) as T;
  } catch {
    return d;
  }
};
const numKey = (n: unknown) => {
  const m = /\d+/.exec(String(n ?? ""));
  return m ? Number(m[0]) : 9999;
};
const DAY = 86_400_000;

/* ───────── 选题 ───────── */

export type Pick = "prefer" | "only" | "wrong" | "random";
export interface QuickRule {
  subject: string;
  /** 只出这些题型，空 = 不限 */
  types?: string[];
  count: number;
  /** 细点 id，或考点 id（考点下的细点都算） */
  point?: string;
  /** 考法 id（question_labels.pattern_id） */
  pattern?: string;
  years?: "all" | "recent10" | "before2015";
  /** 真题 / 习题，空 = 都要 */
  sources?: string[];
  pick: Pick;
}

interface PoolRow {
  id: string;
  source: string;
  year: number | null;
  number: string | null;
  type: string;
  material_id: string | null;
  material_ord: number | null;
}

/** 每道题的档：0 没做过 · 1 上次做错或没判 · 2 上次做对 · 3 三天内刚做过 */
export function answerTiers(sqlite: DatabaseSync, now = Date.now()) {
  const last = new Map<string, { at: number; result: AnswerResult }>();
  for (const r of sqlite
    .prepare("SELECT question_id q, result, at FROM answer_events ORDER BY at")
    .all() as { q: string; result: AnswerResult; at: number }[])
    last.set(r.q, { at: r.at, result: r.result });
  return (id: string) => {
    const e = last.get(id);
    if (!e) return 0;
    if (now - e.at < 3 * DAY) return 3;
    return e.result === "correct" || e.result === "hinted" ? 2 : 1;
  };
}

export function selectQuestions(sqlite: DatabaseSync, rule: QuickRule, now = Date.now()) {
  const sources = rule.sources?.length ? rule.sources : ["真题", "习题"];
  let pool = sqlite
    .prepare(
      `SELECT id, source, year, number, type, material_id, material_ord FROM questions
        WHERE subject = ? AND source IN (SELECT value FROM json_each(?)) ORDER BY rowid`,
    )
    .all(rule.subject, JSON.stringify(sources)) as unknown as PoolRow[];
  if (rule.types?.length) pool = pool.filter((q) => rule.types?.includes(q.type));
  if (rule.years === "recent10") {
    const max = Math.max(...pool.map((q) => q.year ?? 0));
    pool = pool.filter((q) => (q.year ?? 0) >= max - 9);
  } else if (rule.years === "before2015") pool = pool.filter((q) => q.year && q.year < 2015);
  if (rule.point || rule.pattern) {
    const ids = new Set(pointQuestions(sqlite, rule.subject, rule.point, rule.pattern));
    pool = pool.filter((q) => ids.has(q.id));
  }
  // 阅读、综合题按材料整组
  const groups = new Map<string, PoolRow[]>();
  for (const q of pool) {
    const k = q.material_id ?? q.id;
    groups.set(k, [...(groups.get(k) ?? []), q]);
  }
  const tier = answerTiers(sqlite, now);
  let list = [...groups.values()].map((g) => ({
    g,
    r: Math.random(),
    t: Math.max(...g.map((q) => tier(q.id))),
  }));
  if (rule.pick === "only") list = list.filter((x) => x.t === 0);
  if (rule.pick === "wrong") list = list.filter((x) => x.t === 1);
  if (rule.pick === "random") list.sort((a, b) => a.r - b.r);
  else list.sort((a, b) => a.t - b.t || a.r - b.r);
  const out: PoolRow[] = [];
  for (const x of list) {
    if (out.length >= rule.count) break;
    out.push(
      ...x.g.sort(
        (a, b) =>
          (a.material_ord ?? 0) - (b.material_ord ?? 0) || numKey(a.number) - numKey(b.number),
      ),
    );
  }
  const counts = { fresh: 0, wrong: 0, right: 0, recent: 0 };
  for (const q of out) {
    const t = tier(q.id);
    if (t === 0) counts.fresh++;
    else if (t === 1) counts.wrong++;
    else if (t === 2) counts.right++;
    else counts.recent++;
  }
  return { ids: out.map((q) => q.id), pool: pool.length, ...counts };
}

/** 主考某细点（或某考点下任一细点）、或属于某考法的题 */
function pointQuestions(
  sqlite: DatabaseSync,
  subject: string,
  point: string | undefined,
  pattern: string | undefined,
) {
  const match = (ids: string[]) =>
    !point ||
    ids.some(
      (id) =>
        id === point ||
        POINT_BY_ID.get(id)?.leaf === point ||
        // 章：考点 id 的前缀（「数学/高等数学/一元函数微分学」）
        id.startsWith(`${point}/`),
    );
  // 和题库、会话、计分同一份标注（逐题核对表 → 重标结果 → 旧归类）
  const out: string[] = [];
  for (const k of readQuestionKnowledge(sqlite, { subject })) {
    if (!match(k.tested)) continue;
    if (pattern && !k.patterns.includes(pattern)) continue;
    out.push(k.id);
  }
  return out;
}

/** 模考用的整卷：卷名 → 题目 */
export function paperList(sqlite: DatabaseSync, subject: string) {
  const papers = sqlite
    .prepare(
      `SELECT paper, year, count(*) n FROM questions WHERE subject = ? AND source = '真题' AND paper IS NOT NULL
        GROUP BY paper ORDER BY year DESC, paper`,
    )
    .all(subject) as { paper: string; year: number; n: number }[];
  const last = new Map<string, { got: number; total: number; at: number }>();
  for (const s of sqlite
    .prepare(
      "SELECT paper, result, submitted_at FROM practice_sets WHERE mode = 'exam' AND status = 'submitted' AND paper IS NOT NULL ORDER BY submitted_at",
    )
    .all() as { paper: string; result: string; submitted_at: number }[]) {
    const r = json<{ got?: number; total?: number }>(s.result, {});
    if (r.total) last.set(s.paper, { got: r.got ?? 0, total: r.total, at: s.submitted_at });
  }
  const tier = answerTiers(sqlite);
  const done = new Map<string, number>();
  for (const r of sqlite
    .prepare(
      "SELECT paper, id FROM questions WHERE subject = ? AND source = '真题' AND paper IS NOT NULL",
    )
    .all(subject) as { paper: string; id: string }[])
    if (tier(r.id) > 0) done.set(r.paper, (done.get(r.paper) ?? 0) + 1);
  return papers.map((p) => ({
    paper: p.paper,
    year: p.year,
    count: p.n,
    done: done.get(p.paper) ?? 0,
    last: last.get(p.paper) ?? null,
  }));
}

export function paperQuestions(sqlite: DatabaseSync, paper: string) {
  return (
    sqlite
      .prepare("SELECT id, number, material_ord FROM questions WHERE paper = ? AND source = '真题'")
      .all(paper) as { id: string; number: string; material_ord: number | null }[]
  )
    .sort(
      (a, b) =>
        numKey(a.number) - numKey(b.number) || (a.material_ord ?? 0) - (b.material_ord ?? 0),
    )
    .map((q) => q.id);
}

/* ───────── 一套题 ───────── */

export interface Answer {
  confident?: boolean;
  choice?: string;
  text?: string;
  /** 拍照作答 / 手写板渲染出来的图（先上传） */
  images?: ImageRef[];
}
export type InkPages = Record<string, number[][][]>;

export interface Draft {
  answers: Record<string, Answer>;
  /** 每题一页手写，矢量 [x, y, 压感] */
  ink: InkPages;
  inkSize?: { width: number; height: number };
  elapsedSec: number;
}

export interface GradedItem {
  /** null = 没判（题库没有答案、模型没设好），可以自己纠正 */
  result: AnswerResult | null;
  score: number;
  max: number;
  feedback: string;
  errorType?: string;
  diagnosis?: string;
  eventId?: string;
  mistakeId?: string;
}

export interface SetResult {
  total: number;
  got: number;
  elapsedSec: number;
  items: Record<string, GradedItem>;
  answers: Record<string, Answer>;
  impact: { before: number; after: number; delta: number } | null;
  added: number;
}

export interface ExamQuestion {
  id: string;
  subject: string;
  paper: string | null;
  number: string | null;
  book: string | null;
  type: string;
  score: number | null;
  stem: string;
  options: { key: string; text: string }[] | null;
  material: { id: string; key: string; kind: string; body: string } | null;
  figures: string[];
  /** 交卷后才给 */
  answer?: string | null;
  analysis?: string | null;
  tested?: string[];
}

export interface PracticeSetView {
  id: string;
  mode: "quick" | "exam" | "drill" | "redo" | "weekly" | "check" | "kickoff";
  /** 周一补测交卷后仍可从套题进入上周的单词和复盘。 */
  weekStart?: string;
  checkStatus?: "verified" | "unverified" | null;
  subject: string;
  paper: string | null;
  title: string;
  minutes: number;
  status: "doing" | "submitted" | "abandoned";
  startedAt: number;
  submittedAt: number | null;
  questions: ExamQuestion[];
  draft: Draft | null;
  result: SetResult | null;
}

export function createSet(
  sqlite: DatabaseSync,
  s: {
    mode: Exclude<PracticeSetView["mode"], "redo">;
    subject: string;
    paper?: string | null;
    title: string;
    minutes: number;
    rule?: unknown;
    ids: string[];
  },
  now = Date.now(),
) {
  if (!s.ids.length) throw new Error("没有符合条件的题");
  const id = newId(now);
  atomic(sqlite, () => {
    sqlite
      .prepare(
        "INSERT INTO practice_sets (id, mode, subject, paper, title, rule, minutes, status, started_at) VALUES (?,?,?,?,?,?,?,?,?)",
      )
      .run(
        id,
        s.mode,
        s.subject,
        s.paper ?? null,
        s.title,
        s.rule === undefined ? null : JSON.stringify(s.rule),
        s.minutes,
        "doing",
        now,
      );
    const ins = sqlite.prepare(
      "INSERT INTO practice_set_items (set_id, ord, question_id) VALUES (?,?,?)",
    );
    s.ids.forEach((q, i) => {
      ins.run(id, i, q);
    });
  });
  return id;
}

function setRow(sqlite: DatabaseSync, id: string) {
  const r = sqlite.prepare("SELECT * FROM practice_sets WHERE id = ?").get(id) as Row | undefined;
  if (!r) throw new Error("找不到这套题");
  return r;
}

function questionRows(sqlite: DatabaseSync, setId: string) {
  return sqlite
    .prepare(
      `SELECT q.*, m.id m_id, m.key m_key, m.kind m_kind, m.body m_body,
         (SELECT json_group_array(path) FROM question_assets a WHERE a.question_id = q.id AND a.kind != 'page') figs
         FROM practice_set_items i JOIN questions q ON q.id = i.question_id
         LEFT JOIN materials m ON m.id = q.material_id
        WHERE i.set_id = ? ORDER BY i.ord`,
    )
    .all(setId) as Row[];
}

export function getSet(sqlite: DatabaseSync, id: string): PracticeSetView {
  const r = setRow(sqlite, id);
  const submitted = r.status === "submitted";
  const result = json<{ draft?: Draft } & Partial<SetResult>>(r.result, {});
  const testedOf = (qid: string) =>
    (readQuestionKnowledge(sqlite, { questionId: qid })[0]?.tested ?? []).map(
      (p) => POINT_BY_ID.get(p)?.name ?? p.split("#").pop() ?? p,
    );
  return {
    id,
    mode: r.mode as PracticeSetView["mode"],
    ...(r.mode === "weekly"
      ? { weekStart: json<{ weekStart: string }>(r.rule, { weekStart: "" }).weekStart }
      : {}),
    ...(r.mode === "check"
      ? {
          checkStatus: (sqlite.prepare("SELECT status FROM study_logs WHERE set_id=?").get(id)
            ?.status ?? null) as "verified" | "unverified" | null,
        }
      : {}),
    subject: String(r.subject),
    paper: (r.paper as string) ?? null,
    title: String(r.title),
    minutes: Number(r.minutes ?? 0),
    status: r.status as PracticeSetView["status"],
    startedAt: Number(r.started_at),
    submittedAt: r.submitted_at == null ? null : Number(r.submitted_at),
    questions: questionRows(sqlite, id).map((q) => ({
      id: String(q.id),
      subject: String(q.subject),
      paper: (q.paper as string) ?? null,
      number: (q.number as string) ?? null,
      book: (q.book as string) ?? null,
      type: String(q.type),
      score: q.score == null ? null : Number(q.score),
      stem: String(q.stem),
      options: json(q.options, null),
      material: q.m_id
        ? {
            id: String(q.m_id),
            key: String(q.m_key),
            kind: String(q.m_kind),
            body: String(q.m_body),
          }
        : null,
      figures: json<string[]>(q.figs, []),
      ...(submitted
        ? {
            answer: (q.answer as string) ?? null,
            analysis: (q.analysis as string) ?? null,
            tested: testedOf(String(q.id)),
          }
        : {}),
    })),
    draft: result.draft ?? null,
    result: submitted ? (result as SetResult) : null,
  };
}

export function saveDraft(sqlite: DatabaseSync, id: string, draft: Draft) {
  const r = setRow(sqlite, id);
  if (r.status !== "doing") throw new Error("这套题已经交卷了");
  sqlite
    .prepare("UPDATE practice_sets SET result = ? WHERE id = ?")
    .run(JSON.stringify({ draft }), id);
}

export function abandonSet(sqlite: DatabaseSync, id: string) {
  sqlite
    .prepare("UPDATE practice_sets SET status = 'abandoned' WHERE id = ? AND status = 'doing'")
    .run(id);
}
export function resumeSet(sqlite: DatabaseSync, id: string) {
  sqlite
    .prepare("UPDATE practice_sets SET status = 'doing' WHERE id = ? AND status = 'abandoned'")
    .run(id);
}

/** 最近的练习：没做完的排前面（可以接着做），交过卷的看成绩 */
export function recentSets(sqlite: DatabaseSync, limit = 20) {
  return (
    sqlite
      .prepare(
        `SELECT s.id, s.mode, s.subject, s.paper, s.title, s.status, s.started_at, s.submitted_at, s.result,
           (SELECT count(*) FROM practice_set_items i WHERE i.set_id = s.id) n
           FROM practice_sets s WHERE s.status != 'abandoned' AND s.mode IN ('quick','exam','drill')
          ORDER BY (s.status = 'doing') DESC, coalesce(s.submitted_at, s.started_at) DESC LIMIT ?`,
      )
      .all(limit) as Row[]
  ).map((s) => {
    const r = json<Partial<SetResult>>(s.result, {});
    return {
      id: String(s.id),
      mode: String(s.mode),
      subject: String(s.subject),
      paper: (s.paper as string) ?? null,
      title: String(s.title),
      status: String(s.status),
      startedAt: Number(s.started_at),
      submittedAt: s.submitted_at == null ? null : Number(s.submitted_at),
      count: Number(s.n),
      got: r.got ?? null,
      total: r.total ?? null,
    };
  });
}

/* ───────── 判分 ───────── */

const EXPLICIT_CHOICE =
  /(?:^|[。；;\n])\s*(?:正确选项|正确答案|故选)\s*[:：]?\s*([A-Ea-e]{1,5})[。.]?$/;
const LEADING_ANSWER = /^\s*(?:正确选项|正确答案|答案)\s*[:：]\s*/;

/** 选择题答案 → 规范的字母串（「AC」）；对不上返回空 */
export function choiceOf(
  answer: string | null | undefined,
  options?: { key: string; text: string }[] | null,
) {
  const t = String(answer ?? "").trim();
  if (!t) return "";
  const m =
    /^(?:(?:答案(?:为|是)?|应选|选)\s*[:：]?\s*)?[(（]?([A-Ea-e]{1,5})[)）]?(?:[.．、:：。，,;；\s]|$)/.exec(
      t.replace(/[\s,，、]+(?=[A-Ea-e](?:[\s,，、]|$))/g, ""),
    ) ?? EXPLICIT_CHOICE.exec(t);
  if (m?.[1]) {
    const keys = [...new Set(m[1].toUpperCase())].sort();
    if (!options || keys.every((k) => options.some((o) => o.key.toUpperCase() === k))) {
      return keys.join("");
    }
  }
  const hits = options?.filter((o) => o.text.trim() === t);
  return hits?.length === 1 ? (hits[0]?.key.toUpperCase() ?? "") : "";
}

/** 解析有明确答案标签时，可作为旧题的备用答案；解析中的选项讨论不参与匹配。 */
export function correctChoiceOf(q: {
  answer?: string | null;
  analysis?: string | null;
  options?: ExamQuestion["options"];
}) {
  const expected = choiceOf(q.answer, q.options);
  if (expected || !q.analysis || !q.options?.length) return expected;
  const leading = LEADING_ANSWER.test(q.analysis) ? q.analysis.replace(LEADING_ANSWER, "") : null;
  return choiceOf(leading ?? EXPLICIT_CHOICE.exec(q.analysis.trim())?.[1], q.options);
}

export interface GradeDeps {
  models: ModelService;
  settings: SettingsRepo;
  filesDir?: string | undefined;
}

export async function gradeOne(
  deps: GradeDeps,
  q: ExamQuestion & { answer?: string | null; analysis?: string | null },
  ans: Answer | undefined,
  signal?: AbortSignal,
): Promise<GradedItem> {
  const max = q.score ?? 1;
  const problem = scoreProblem("correct", null, max);
  if (problem) throw new Error(problem);
  const given = ans ?? {};
  if (CHOICE_TYPES.includes(q.type) && q.options?.length) {
    const expected = correctChoiceOf(q);
    if (!expected)
      return { result: null, score: 0, max, feedback: "无法识别正确选项，未自动判分。" };
    const actual = choiceOf(given.choice);
    if (!actual) return { result: "wrong", score: 0, max, feedback: "没作答" };
    if (actual === expected) return { result: "correct", score: max, max, feedback: "" };
    if (q.type === "多选" && [...actual].every((c) => expected.includes(c)))
      return { result: "partial", score: max / 2, max, feedback: `正确答案：${expected}` };
    return { result: "wrong", score: 0, max, feedback: `正确答案：${expected}` };
  }
  const images = given.images ?? [];
  if (!given.text?.trim() && !images.length)
    return { result: "wrong", score: 0, max, feedback: "没作答" };
  if (q.type === "填空" && q.answer && given.text && sameAnswer(given.text, q.answer))
    return { result: "correct", score: max, max, feedback: "" };
  const essay = q.type === "小作文" || q.type === "大作文";
  const rubric = essay
    ? "按考研英语一评分标准：小作文满分 10 分、大作文满分 20 分，分五档；看任务完成度、内容要点、语言准确性与多样性、连贯性、格式。"
    : q.subject === "数学" || q.subject === "408"
      ? "按考研阅卷方式按步骤给分：关键步骤和思路对给步骤分，结果错扣结果分；指出第一处出错的位置。"
      : "对照参考答案按要点给分。";
  try {
    const res = await askJson(deps, {
      purpose: "grade",
      slot: "main",
      system: `你是严格但公正的考研阅卷老师。${rubric}
批改意见是 Markdown，数学符号和式子都用 $...$ 包成 LaTeX。
输出 JSON：{"score":数字,"correct":是否完全正确,"feedback":"批改意见（中文，指出错在哪、怎么改）","errorType":"错因类型"}。错因类型从这些里选：${GENERAL_ERRORS.join("、")}。`,
      text: `题型：${q.type}；满分：${max}
${q.material ? `材料：\n${q.material.body.slice(0, 6000)}\n\n` : ""}题目：
${q.stem}
${(q.options ?? []).map((o) => `${o.key}. ${o.text}`).join("\n")}

参考答案：${q.answer || "（题库没有参考答案，请先自己求解再判分）"}
解析：${q.analysis || "无"}

考生作答（文字）：${given.text?.trim() || "（见图片）"}${images.length ? `\n（${q.figures.length ? `前 ${q.figures.length} 张是题目插图，` : ""}后面的图是考生的手写或照片作答）` : ""}`,
      images: [...q.figures.map((p) => ({ path: p, mime: "image/jpeg" })), ...images],
      ...(signal ? { signal } : {}),
    });
    const score = decimalValue(res.score);
    if (res.correct === true && score === 0) throw new Error("判对与零分矛盾");
    if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > max)
      throw new Error(`score 应为 0 到 ${max} 的有限数`);
    const result: AnswerResult =
      res.correct && score >= max * 0.99 ? "correct" : score <= 0 ? "wrong" : "partial";
    return {
      result,
      score,
      max,
      feedback: String(res.feedback ?? ""),
      ...(typeof res.errorType === "string" && res.errorType ? { errorType: res.errorType } : {}),
    };
  } catch (err) {
    if (signal?.aborted) throw err;
    return {
      result: null,
      score: 0,
      max,
      feedback:
        err instanceof ModelUnavailable
          ? `${err.message}。这题没判，可以点结果自己判。`
          : `判分失败：${(err as Error).message}。可以点结果自己判。`,
    };
  }
}

/** 做错的客观题一次问一遍错因（英语阅读用干扰项类型） */
async function diagnose(
  deps: GradeDeps,
  wrong: { q: ExamQuestion & { answer?: string | null }; ans: Answer | undefined }[],
  signal?: AbortSignal,
) {
  if (!wrong.length) return new Map<number, { errorType?: string; diagnosis?: string }>();
  const list = wrong
    .map(
      ({ q, ans }, i) =>
        `#${i}\n题型：${q.type}\n${q.material && i === 0 ? `文章：${q.material.body.slice(0, 3000)}\n` : ""}题目：${q.stem}\n${(q.options ?? []).map((o) => `${o.key}. ${o.text}`).join("\n")}\n正确答案：${q.answer}\n考生选：${ans?.choice || "没作答"}`,
    )
    .join("\n\n");
  try {
    const res = await askJson(deps, {
      purpose: "diagnose",
      slot: "cheap",
      system: `你帮考研学生分析选择题错因。英语阅读 / 完形 / 新题型的错因从这些里选：${READING_ERRORS.join("、")}；其他科目从这些里选：${GENERAL_ERRORS.join("、")}。
诊断里的数学式子用 $...$。输出 JSON：{"items":[{"index":数字,"errorType":"…","diagnosis":"一两句话说明为什么错、正确思路"}]}`,
      text: list,
      ...(signal ? { signal } : {}),
    });
    const out = new Map<number, { errorType?: string; diagnosis?: string }>();
    for (const it of (res.items as Row[] | undefined) ?? [])
      out.set(Number(it.index), {
        ...(typeof it.errorType === "string" ? { errorType: it.errorType } : {}),
        ...(typeof it.diagnosis === "string" ? { diagnosis: it.diagnosis } : {}),
      });
    return out;
  } catch {
    return new Map();
  }
}

/** 现在的拾星总分（交卷前后、纠正前后比较用） */
export function evaluateNow(sqlite: DatabaseSync, now = Date.now()): Evaluation {
  return createScoreEngine(loadScoreInputs(sqlite), { now: () => now }).evaluate(now, {
    detail: false,
  });
}

function updateCheck(sqlite: DatabaseSync, id: string, result: SetResult) {
  const items = Object.values(result.items);
  const verified = items.length === 2 && items.every((item) => item.result === "correct");
  sqlite
    .prepare("UPDATE study_logs SET status=? WHERE set_id=? AND ended_at IS NOT NULL")
    .run(verified ? "verified" : "unverified", id);
}

function practiceSource(value: unknown) {
  if (value === "weekly") return { mode: "quick", label: "周日小测" };
  if (value === "check") return { mode: "quick", label: "确认题" };
  if (value === "kickoff") return { mode: "quick", label: "热身" };
  if (value === "drill") return { mode: "drill", label: "专项" };
  if (value === "exam") return { mode: "exam", label: "模考" };
  return { mode: "quick", label: "快练" };
}

const r1 = (x: number) => Math.round(x * 10) / 10;

export async function submitSet(
  database: Database,
  deps: GradeDeps,
  id: string,
  draft: Draft,
  opts: {
    signal?: AbortSignal;
    progress?: (done: number, total: number, label: string) => void;
    now?: () => number;
  } = {},
): Promise<SetResult> {
  const sqlite = database.sqlite;
  const now = opts.now ?? (() => Date.now());
  const row = setRow(sqlite, id);
  if (row.status === "submitted") throw new Error("这套题已经交过了");
  // 先存一下最后的作答，判分中途出错也不丢
  saveDraft(sqlite, id, draft);
  const full = questionRows(sqlite, id).map((q) => ({
    id: String(q.id),
    subject: String(q.subject),
    paper: (q.paper as string) ?? null,
    number: (q.number as string) ?? null,
    book: (q.book as string) ?? null,
    type: String(q.type),
    score: q.score == null ? null : Number(q.score),
    stem: String(q.stem),
    options: json<{ key: string; text: string }[] | null>(q.options, null),
    material: q.m_id
      ? { id: String(q.m_id), key: String(q.m_key), kind: String(q.m_kind), body: String(q.m_body) }
      : null,
    figures: json<string[]>(q.figs, []),
    answer: (q.answer as string) ?? null,
    analysis: (q.analysis as string) ?? null,
  }));
  const items: Record<string, GradedItem> = {};
  for (let i = 0; i < full.length; i++) {
    if (opts.signal?.aborted) throw new Error("已取消");
    const q = full[i] as (typeof full)[number];
    opts.progress?.(i, full.length, `第 ${i + 1} 题 · ${q.type}`);
    items[q.id] = await gradeOne(deps, q, draft.answers[q.id], opts.signal);
  }
  opts.progress?.(full.length, full.length, "分析错因");
  const wrongObjective = full.filter(
    (q) =>
      items[q.id]?.result === "wrong" &&
      CHOICE_TYPES.includes(q.type) &&
      draft.answers[q.id]?.choice,
  );
  const diag = await diagnose(
    deps,
    wrongObjective.map((q) => ({ q, ans: draft.answers[q.id] })),
    opts.signal,
  );
  wrongObjective.forEach((q, i) => {
    const d = diag.get(i);
    if (d) Object.assign(items[q.id] as GradedItem, d);
  });

  opts.signal?.throwIfAborted();
  return atomic(sqlite, () => {
    const current = setRow(sqlite, id);
    if (current.status !== "doing" || current.result !== JSON.stringify({ draft }))
      throw new Error("这套题已更新，请重新读取");
    // 记作答、记错题，前后各算一次拾星
    let before: Evaluation | null = null;
    try {
      before = evaluateNow(sqlite, now());
    } catch {
      before = null;
    }
    const at = now();
    const { mode, label } = practiceSource(row.mode);
    let inkId: string | null = null;
    const pages = Object.entries(draft.ink ?? {}).filter(([, s]) => s.length);
    if (pages.length) {
      inkId = newId(at);
      sqlite
        .prepare(
          "INSERT INTO ink (id, strokes, width, height, device, created_at) VALUES (?,?,?,?,?,?)",
        )
        .run(
          inkId,
          JSON.stringify({ pages: Object.fromEntries(pages) }),
          draft.inkSize?.width ?? 0,
          draft.inkSize?.height ?? 0,
          "desktop",
          at,
        );
    }
    const mistakes = new MistakesRepo(database.db);
    const diffOf = sqlite.prepare("SELECT level FROM question_difficulty WHERE question_id = ?");
    let added = 0;
    for (const q of full) {
      const it = items[q.id] as GradedItem;
      if (!it.result) continue;
      const a = draft.answers[q.id] ?? {};
      const eventId = newId(at);
      const hasInk = !!draft.ink?.[q.id]?.length;
      sqlite
        .prepare(
          `INSERT INTO answer_events (id, question_id, at, result, score, max_score, answer_text, answer_choice, ink_id, photo_path,
           feedback, context, source_label, set_id, difficulty) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          eventId,
          q.id,
          at,
          it.result,
          it.max ? it.score : null,
          it.max || null,
          a.text?.trim() || null,
          a.choice || null,
          hasInk ? inkId : null,
          a.images?.[0]?.path ?? null,
          it.feedback || null,
          mode,
          label,
          id,
          (diffOf.get(q.id) as { level: number } | undefined)?.level ?? null,
        );
      it.eventId = eventId;
      // 和插件一样：没全对（错、粗心、部分对）都进错题本
      if (it.result !== "correct" && it.result !== "hinted" && q.subject !== "英语") {
        it.mistakeId = mistakes.logSync(sqlite, {
          questionId: q.id,
          eventId,
          topic: firstPoint(sqlite, q.id) ?? q.type,
          errorType: it.errorType ?? null,
          diagnosis: it.diagnosis ?? (it.feedback || null),
          learnerAnswer:
            a.choice || a.text?.trim() || (a.images?.length || hasInk ? "（手写作答）" : "没作答"),
          source: `${label} · ${row.paper ?? row.title}${q.number ? ` 第${q.number}题` : ""}`,
          at,
        });
        added++;
      }
    }
    const total = full.reduce((s, q) => s + (items[q.id]?.max ?? 0), 0);
    const got = full.reduce((s, q) => s + (items[q.id]?.score ?? 0), 0);
    let impact: SetResult["impact"] = null;
    try {
      if (before) {
        const after = evaluateNow(sqlite, now());
        impact = {
          before: before.total,
          after: after.total,
          delta: r1(after.total - before.total),
        };
      }
    } catch {
      impact = null;
    }
    const result: SetResult = {
      total,
      got: r1(got),
      elapsedSec: Math.max(0, Math.round(draft.elapsedSec)),
      items,
      answers: draft.answers,
      impact,
      added,
    };
    sqlite
      .prepare(
        "UPDATE practice_sets SET status = 'submitted', submitted_at = ?, result = ?, ink_id = ? WHERE id = ?",
      )
      .run(at, JSON.stringify(result), inkId, id);
    if (row.mode === "check") updateCheck(sqlite, id, result);
    return result;
  });
}

/** 错题本里显示的考点名：主考的第一个细点（和题库同一份标注） */
export function firstPoint(sqlite: DatabaseSync, qid: string) {
  const id = readQuestionKnowledge(sqlite, { questionId: qid })[0]?.tested[0];
  return id ? (POINT_BY_ID.get(id)?.name ?? null) : null;
}

const SCORE_OF: Record<AnswerResult, number> = {
  correct: 1,
  hinted: 0.6,
  partial: 0.5,
  careless: 0,
  wrong: 0,
};

/**
 * 纠正一题的判分：改作答事件（没判过的补一条），做错的进错题本、改成做对的把这套题记下的错题归档。
 * 返回拾星变化。撤销 = 再纠正回原来的结果。
 */
export async function correctItem(
  database: Database,
  setId: string,
  qid: string,
  result: AnswerResult,
  now = Date.now(),
) {
  const sqlite = database.sqlite;
  return atomic(sqlite, () => {
    const row = setRow(sqlite, setId);
    if (row.status !== "submitted") throw new Error("还没交卷");
    const res = json<SetResult>(row.result, {} as SetResult);
    const it = res.items?.[qid];
    if (!it) throw new Error("这套题里没有这道");
    const q = sqlite.prepare("SELECT subject, number FROM questions WHERE id = ?").get(qid) as {
      subject: string;
      number: string | null;
    };
    const before = evaluateNow(sqlite, now);
    const { mode, label } = practiceSource(row.mode);
    const score = Math.round(it.max * SCORE_OF[result] * 10) / 10;
    const problem = scoreProblem(result, score, it.max);
    if (problem) throw new Error(problem);
    if (it.eventId)
      sqlite
        .prepare("UPDATE answer_events SET result = ?, score = ?, note = ? WHERE id = ?")
        .run(result, score, "学生纠正了判分", it.eventId);
    else {
      it.eventId = newId(now);
      const a = res.answers?.[qid] ?? {};
      sqlite
        .prepare(
          `INSERT INTO answer_events (id, question_id, at, result, score, max_score, answer_text, answer_choice, context, source_label, set_id, note)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          it.eventId,
          qid,
          Number(row.submitted_at ?? now),
          result,
          score,
          it.max,
          a.text ?? null,
          a.choice ?? null,
          mode,
          label,
          setId,
          "学生自己判的",
        );
    }
    const wrong = result !== "correct" && result !== "hinted";
    if (wrong && !it.mistakeId && q.subject !== "英语") {
      it.mistakeId = new MistakesRepo(database.db).logSync(sqlite, {
        questionId: qid,
        eventId: it.eventId,
        topic: firstPoint(sqlite, qid),
        errorType: it.errorType ?? null,
        diagnosis: it.diagnosis ?? (it.feedback || null),
        learnerAnswer: res.answers?.[qid]?.choice || res.answers?.[qid]?.text || null,
        source: `${label} · ${row.paper ?? row.title}${q.number ? ` 第${q.number}题` : ""}`,
        at: now,
      });
    } else if (!wrong && it.mistakeId) {
      // 这套题记下的错题：判对了就归档（以前就在错题本里的不动）
      sqlite
        .prepare("UPDATE mistakes SET archived = 1 WHERE id = ? AND first_event_id = ?")
        .run(it.mistakeId, it.eventId);
    } else if (wrong && it.mistakeId) {
      sqlite.prepare("UPDATE mistakes SET archived = 0 WHERE id = ?").run(it.mistakeId);
    }
    it.result = result;
    it.score = score;
    res.got = r1(Object.values(res.items).reduce((s, x) => s + (x.score ?? 0), 0));
    const after = evaluateNow(sqlite, now);
    sqlite
      .prepare("UPDATE practice_sets SET result = ? WHERE id = ?")
      .run(JSON.stringify(res), setId);
    if (row.mode === "check") updateCheck(sqlite, setId, res);
    return { got: res.got, total: res.total, delta: r1(after.total - before.total) };
  });
}
