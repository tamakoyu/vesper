import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { SQLInputValue } from "node:sqlite";
import { ANSWER_RESULTS, type AnswerResult, newId, pointsFor } from "@vesper/core";
import {
  answerEvents,
  type Database,
  type MessagePart,
  MistakesRepo,
  questionDifficulty,
  questionPoints,
  questions,
  widgets,
} from "@vesper/db";
import { resolveFile } from "./files.ts";
import { scoreProblem } from "./score-input.ts";
import { atomic } from "./study/study-days.ts";
import {
  arrangeGrading,
  readArrangement,
  reviewNos,
  submitArrangement,
  supportsArrangement,
} from "./study-arrangement.ts";
import type { GradingRow, GradingRowState, ToolContext, ToolDef, WidgetView } from "./types.ts";

export const ERROR_TYPES = [
  "概念不清",
  "方法选择",
  "计算失误",
  "审题错误",
  "知识盲区",
  "其他",
] as const;
export const SUBJECTS = ["数学", "408", "英语", "政治"] as const;
const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
/** 选择题答案（只有 A–E 字母时）规范成「AC」这样；不是选择题答案返回空 */
export function choiceKey(v: unknown): string {
  const t = String(v ?? "")
    .replace(/[\s,，、]/g, "")
    .toUpperCase();
  return /^[A-E]{1,5}$/.test(t) ? [...new Set(t)].sort().join("") : "";
}

/** 两个答案写法不同但其实一样（空格、$、\pi 和 π、\frac 的大括号这类差别） */
export function sameAnswer(a: string, b: string): boolean {
  const norm = (s: string) =>
    s
      .replace(/\\pi/g, "π")
      .replace(/\\(cdot|times)/g, "·")
      .replace(/\\(left|right|displaystyle|,|;|!)/g, "")
      .replace(/\\[dt]?frac\{([^{}]*)\}\{([^{}]*)\}/g, "($1)/($2)")
      .replace(/[−–]/g, "-")
      .replace(/[\s${}]/g, "")
      .replace(/[（(]([^()（）]*)[)）]/g, "$1")
      .toLowerCase();
  // 学生答案常带着过程（「…=2π·4=8π」「…，结果 8π」）：看最后是不是落在这个结果上
  const last = (s: string) => s.split("=").at(-1) ?? s;
  const y = norm(last(b));
  if (!y) return false;
  const x = norm(a);
  if (x === norm(b) || norm(last(a)) === y) return true;
  // 结尾一样，且前面不是还连着数字、字母、正负号（18π、-8π 不算 8π）
  return x.endsWith(y) && !/[0-9a-zπ.+\-^_/·]$/.test(x.slice(0, -y.length));
}

interface PaperRow {
  no: string;
  part?: string;
  type: string;
  stem: string;
  point: string;
  answer: string;
  correct: string;
  result: AnswerResult;
  score?: number;
  maxScore?: number;
  note?: string;
  errorType?: string;
  diagnosis?: string;
  difficulty: number;
  questionId?: string;
  pointIds?: string[];
}
interface Paper {
  title: string;
  subject: string;
  paper?: string;
  more?: boolean;
  rows: PaperRow[];
}

export const logPaper: ToolDef<Paper> = {
  name: "log_paper",
  description: "批改正式交卷，按行记分并生成批改表。",
  parameters: {
    type: "object",
    properties: {
      title: {
        type: "string",
        description: "批改表标题，比如「2024 数学一 · 选择填空」「模拟卷第一部分」",
      },
      subject: { type: "string", enum: SUBJECTS },
      paper: {
        type: "string",
        description: "认出是哪套真题就写，比如「2024 数学一」；认不出不填",
      },
      more: {
        type: "boolean",
        description: "超过 80 行才分批，后面还有未交的题时填 true。最后一批省略。",
      },
      rows: {
        type: "array",
        maxItems: 80,
        description: "卷面上的每道题，按题号顺序",
        items: {
          type: "object",
          properties: {
            no: { type: "string", description: "卷面题号，跨页续答合为一行" },
            part: {
              type: "string",
              description: "同题号分开判的小问编号，如 1、2。若 no 已含小问则省略",
            },
            type: { type: "string", enum: ["单选", "多选", "填空", "解答"] },
            stem: {
              type: "string",
              description: "题目原文（看不全就写看得见的部分），公式用 LaTeX",
            },
            point: { type: "string", description: "考点，写具体" },
            answer: {
              type: "string",
              description: "学生写的答案（照片里认出来的）；空着没做写空字符串",
            },
            correct: { type: "string", description: "你自己独立解出的正确答案" },
            result: {
              type: "string",
              enum: ANSWER_RESULTS,
              description:
                "correct 对 / partial 部分对 / careless 粗心错 / wrong 错（这里不用 hinted）",
            },
            score: { type: "number", description: "估分。无法确定时省略，不填 0" },
            maxScore: { type: "number", description: "这道题的卷面分值" },
            note: {
              type: "string",
              description: "一句话：错在哪，或者为什么给这个分；全对可以不写",
            },
            errorType: { type: "string", enum: ERROR_TYPES, description: "有依据才填" },
            diagnosis: {
              type: "string",
              description: "引用第一处错。无步骤只写答案差异，注明错因待核实",
            },
            difficulty: { type: "number", description: "难度档 1–5" },
            questionId: { type: "string", description: "在题库里找到了原题就写它的 id" },
            pointIds: { type: "array", items: { type: "string" } },
          },
          required: ["no", "type", "stem", "point", "answer", "correct", "result", "difficulty"],
        },
      },
    },
    required: ["title", "subject", "rows"],
  },

  summary: (a) => `判完卷 · ${str(a.title)} · ${a.rows?.length ?? 0} 道题`,
  run: async (ctx, paper) => submitPaper(ctx, paper),
};

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** 以学生交来的材料为准，不把计时、模型的标题、估分或重试时的消息 id 算进版本。 */
function materialVersion(ctx: ToolContext) {
  const row = ctx.database.sqlite
    .prepare(`SELECT parts,created_at FROM messages m WHERE session_id=? AND role='user'
    AND EXISTS (SELECT 1 FROM json_each(m.parts) p WHERE p.value->>'$.type' IN ('text','image','file'))
    ORDER BY seq DESC LIMIT 1`)
    .get(ctx.sessionId);
  const parts = JSON.parse(String(row?.parts ?? "[]")) as MessagePart[];
  const material = parts
    .filter((p) => p.type === "file" || p.type === "image" || p.type === "text")
    .map((p) => {
      if (p.type === "text") return p.text.trim();
      const path = ctx.filesDir && resolveFile(ctx.filesDir, p.path);
      return [
        p.type,
        path ? createHash("sha256").update(readFileSync(path)).digest("hex") : p.path,
      ];
    });
  return {
    version: digest([ctx.sessionId, material]),
    submittedAt: Number(row?.created_at ?? ctx.now()),
  };
}

function write(database: Database, query: { toSQL(): { sql: string; params: unknown[] } }) {
  const { sql, params } = query.toSQL();
  database.sqlite.prepare(sql).run(...(params as SQLInputValue[]));
}

function writeRow(ctx: ToolContext, paper: Paper, r: PaperRow, eventId: string) {
  const { database, sessionId, messageId } = ctx;
  const { db, sqlite } = database;
  const at = ctx.now();
  const difficulty = Math.max(1, Math.min(5, Math.round(Number(r.difficulty) || 3)));
  const subject = str(paper.subject) || "其他";
  const point = str(r.point);
  const pointIds = pointsFor(r.pointIds, subject, `${point} ${str(r.stem)}`);
  const maxScore = r.maxScore ?? null;
  const score = r.score ?? null;
  let questionId = str(r.questionId);
  if (!questionId || !sqlite.prepare("SELECT 1 FROM questions WHERE id=?").get(questionId)) {
    questionId = newId(at);
    write(
      database,
      db.insert(questions).values({
        id: questionId,
        subject,
        source: "会话",
        paper: str(paper.paper) || str(paper.title),
        number: r.no,
        type: str(r.type) || "解答",
        stem: str(r.stem) || `第 ${r.no} 题`,
        answer: str(r.correct) || null,
        answerSource: "AI",
        score: maxScore,
        topics: point ? [point] : [],
        sessionId,
        createdAt: new Date(at),
      }),
    );
    write(
      database,
      db
        .insert(questionDifficulty)
        .values({ questionId, level: difficulty, standard: 2, by: "ai", at: new Date(at) }),
    );
    for (const pointId of pointIds)
      write(
        database,
        db
          .insert(questionPoints)
          .values({ questionId, pointId, relation: "tested", by: "ai", at: new Date(at) })
          .onConflictDoNothing(),
      );
  }
  write(
    database,
    db.insert(answerEvents).values({
      id: eventId,
      questionId,
      sessionId,
      messageId,
      result: r.result,
      context: "session",
      at: new Date(at),
      answerText: str(r.answer),
      score,
      maxScore,
      feedback: str(r.note),
      difficulty,
      sourceLabel: "学习会话",
    }),
  );
  if (r.result === "wrong" || r.result === "careless")
    new MistakesRepo(db).logSync(sqlite, {
      questionId,
      eventId,
      learnerAnswer: str(r.answer),
      source: "学习会话",
      at,
      topic: point || null,
      errorType: str(r.errorType) || null,
      diagnosis: str(r.diagnosis) || null,
    });
  const row: GradingRow = {
    no: r.no,
    type: str(r.type),
    point,
    answer: str(r.answer),
    correct: str(r.correct),
    note: str(r.note),
    maxScore,
    questionId,
    pointIds,
    diagnosis: str(r.diagnosis),
    errorType: str(r.errorType),
  };
  return { row, state: { result: r.result, score, eventId } };
}

export function gradingSummary(rows: GradingRow[], states: GradingRowState[]) {
  let known: number | null = null;
  let total: number | null = 0;
  let unknown = 0;
  const causes = new Map<string, number>();
  for (const [i, row] of rows.entries()) {
    const st = states[i];
    if (st?.score == null) unknown++;
    else known = (known ?? 0) + st.score;
    if (row.maxScore == null) total = null;
    else if (total !== null) total += row.maxScore;
    if (st && st.result !== "correct") {
      const key = row.diagnosis || row.note || row.point || row.no;
      causes.set(key, (causes.get(key) ?? 0) + 1);
    }
  }
  return { known, unknown, total, causes: Object.fromEntries(causes) };
}

export function paperResult(w: WidgetView) {
  const states = w.state?.rows ?? [];
  const { known, total, unknown, causes } = gradingSummary(w.payload.rows ?? [], states);
  const right = states.filter((s) => s.result === "correct").length;
  const half = states.filter((s) => s.result === "partial" || s.result === "hinted").length;
  const score =
    unknown || total == null
      ? `${known == null ? "暂无已确定得分" : `已确定 ${known} 分`}，${unknown} 题得分未知`
      : `${known}/${total}`;
  return `批改表已给学生。估分：${score}。对 ${right} 道，部分对 ${half} 道，错 ${states.length - right - half} 道。错因分布：${JSON.stringify(causes)}。未知分不按零分计。已逐题记作答，提醒可在表里纠正。`;
}

function paperView(row: Record<string, unknown>): WidgetView {
  return {
    id: String(row.id),
    messageId: String(row.message_id),
    kind: "grading",
    status: "open",
    eventId: null,
    questionId: null,
    payload: JSON.parse(String(row.payload)),
    state: JSON.parse(String(row.state)),
  };
}

/** 已有工具返回时只补缺失的安排。连工具返回都没存时，从调用对应的批改表重建返回。 */
export function pendingPaper(database: Database, id: string, missingResult?: string) {
  if (missingResult) {
    const saved = database.sqlite
      .prepare(
        "SELECT * FROM widgets WHERE session_id=? AND message_id=? AND kind='grading' ORDER BY rowid DESC LIMIT 1",
      )
      .get(id, missingResult);
    return saved ? paperView(saved) : undefined;
  }
  const row = database.sqlite
    .prepare(`SELECT * FROM widgets w WHERE session_id=? AND kind='grading'
    AND payload->>'$.paper.arranged'=1 AND payload->>'$.paper.more' IS NOT 1 AND NOT EXISTS (
      SELECT 1 FROM widgets a WHERE a.session_id=w.session_id AND a.kind='arrangement' AND a.state->>'$.arrangement.gradingId'=w.id)
    ORDER BY rowid DESC LIMIT 1`)
    .get(id);
  return row ? paperView(row) : undefined;
}

export function finishPaper(ctx: ToolContext, w: WidgetView) {
  return atomic(ctx.database.sqlite, () => {
    if (w.payload.paper?.more)
      return {
        output: `已保存题号 ${w.payload.rows?.map((r) => r.no).join("、")}。继续用 log_paper 提交剩余题，最后一批省略 more，勿重复提交已保存的行。`,
      };
    const summary = paperResult(w);
    if (!w.payload.paper?.arranged)
      return { output: `${summary} 按学生要求简报。需要选讲时沿用批改表。` };
    const current = readArrangement(ctx.database, ctx.sessionId);
    if (current?.gradingId === w.id) {
      if (current.paused)
        submitArrangement(
          ctx.database,
          ctx.sessionId,
          { version: current.version, restore: true },
          ctx.now(),
        );
      return { output: summary, terminal: !current.confirmed };
    }
    const result = arrangeGrading({ ...ctx, messageId: w.messageId }, w);
    return { ...result, output: summary + result.output };
  });
}

function submitPaper(ctx: ToolContext, paper: Paper) {
  const { database, sessionId, messageId } = ctx;
  const db = database.sqlite;
  const rows = (paper.rows ?? []).map((r) => {
    const part = str(r?.part)
      .normalize("NFKC")
      .replace(/^\((.*)\)$/, "$1");
    const no = str(r?.no).normalize("NFKC").replace(/\s/g, "");
    return { ...r, no: no && part && !no.endsWith(`(${part})`) ? `${no}(${part})` : no };
  });
  if (!rows.length || rows.some((r) => !r.no))
    return { output: "每道题都要有题号，至少一道题", isError: true };
  if (rows.length > 80) return { output: "一次最多 80 道题，分几次判", isError: true };
  const nos = rows.map((r) => r.no);
  if (new Set(nos).size !== nos.length)
    return { output: "题号有重复。分开判的小问填不同的 part，跨页续答合为一行。", isError: true };
  const problems: string[] = [];
  for (const r of rows) {
    if (!ANSWER_RESULTS.includes(r.result))
      problems.push(`第 ${r.no} 题的结果只能是 ${ANSWER_RESULTS.join(" / ")}`);
    const qid = str(r.questionId);
    const bank = qid
      ? db.prepare("SELECT answer,score FROM questions WHERE id=?").get(qid)
      : undefined;
    if (r.score != null && r.maxScore == null && typeof bank?.score === "number")
      r.maxScore = bank.score;
    const problem = scoreProblem(r.result, r.score, r.maxScore);
    if (problem) problems.push(`第 ${r.no} 题：${problem}`);
    const key = choiceKey(bank?.answer);
    const mine = choiceKey(r.correct);
    if (key && mine && key !== mine)
      problems.push(`第 ${r.no} 题：题库里这道题的答案是 ${key}，你写的是 ${mine}`);
    if (
      (r.result === "wrong" || r.result === "careless") &&
      str(r.answer) &&
      sameAnswer(str(r.answer), str(r.correct))
    )
      problems.push(
        `第 ${r.no} 题：学生的答案和你写的正确答案一样，却判了错。重新核对；结果对但过程有错判 partial`,
      );
  }
  if (problems.length)
    return { output: `没记下，先改这些再调用 log_paper：\n${problems.join("\n")}`, isError: true };
  const arranged = supportsArrangement(database, sessionId);
  const { version, submittedAt } = materialVersion(ctx);
  const batch = digest([version, [...nos].sort()]);
  const result = atomic(db, () => {
    const previous = db
      .prepare(
        "SELECT * FROM widgets WHERE session_id=? AND kind='grading' AND payload->>'$.paper.version'=?",
      )
      .all(sessionId, version);
    let partial: WidgetView | undefined;
    for (const prior of previous) {
      const w = paperView(prior);
      if (w.payload.paper?.batches.includes(batch)) return { widget: w, created: false };
      if (w.payload.paper?.more) partial = w;
      if (w.payload.rows?.some((r) => nos.includes(r.no)))
        throw new Error("这批材料已有部分题号记过分，请核对原批改表。");
    }
    const current = readArrangement(database, sessionId);
    if (arranged && (pendingPaper(database, sessionId) || (current && !current.paused)))
      throw new Error("已有批改表，请继续当前安排。");
    const at = ctx.now();
    const changed =
      arranged &&
      db
        .prepare(
          "UPDATE sessions SET phase='review',updated_at=? WHERE id=? AND phase IS NOT 'review'",
        )
        .run(at, sessionId).changes;
    if (changed)
      db.prepare(
        "INSERT INTO session_phases(id,session_id,phase,message_id,reason,at) VALUES(?,?,'review',?,'批改提交的作答',?)",
      ).run(newId(at), sessionId, messageId, at);
    const out = rows.map((r) => writeRow(ctx, paper, r, `paper:${digest([version, r.no])}`));
    const items = [...(partial?.payload.rows ?? []), ...out.map((r) => r.row)];
    const states = [...(partial?.state?.rows ?? []), ...out.map((r) => r.state)];
    const batches = [...(partial?.payload.paper?.batches ?? []), batch];
    const widget: WidgetView = {
      id: partial?.id ?? newId(at),
      kind: "grading",
      messageId,
      questionId: null,
      eventId: null,
      status: "open",
      payload: {
        stem: str(paper.title) || "批改表",
        source: str(paper.paper) || "学生的卷子",
        rows: items,
        paper: { version, batches, more: paper.more === true, arranged, submittedAt },
      },
      state: { rows: states, gradingSummary: gradingSummary(items, states) },
    };
    if (partial)
      db.prepare("UPDATE widgets SET payload=?,state=?,message_id=?,created_at=? WHERE id=?").run(
        JSON.stringify(widget.payload),
        JSON.stringify(widget.state),
        messageId,
        at,
        widget.id,
      );
    else
      write(
        database,
        database.db.insert(widgets).values({ ...widget, sessionId, createdAt: new Date(at) }),
      );
    return { widget, created: true, changed, update: !!partial };
  });
  if (result.created) {
    if (result.changed) ctx.emit({ type: "phase", phase: "review", reason: "批改提交的作答" });
    ctx.emit({ type: "widget", widget: result.widget, ...(result.update ? { update: true } : {}) });
  }
  return finishPaper(ctx, result.widget);
}

/** 题号来自确认的进行中单元，旧会话使用最近一次批改表点选。 */
export function reviewTarget(database: Database, sessionId: string) {
  const a = readArrangement(database, sessionId);
  if (a) {
    if (a.paused || !a.confirmed || !a.gradingId || !a.active || a.selected === "intro") return;
    const saved = database.sqlite
      .prepare("SELECT * FROM widgets WHERE id=? AND kind='grading'")
      .get(a.gradingId);
    if (!saved) return;
    const nos = reviewNos(
      a.units.find((u) => u.id === a.active)?.review?.questionIds ?? [],
      a.selected,
      paperView(saved),
    );
    if (nos?.length) return { gradingId: a.gradingId, nos };
    return;
  }
  const row = database.sqlite
    .prepare(`SELECT id,state->>'$.choice[0]' AS no FROM widgets
    WHERE session_id=? AND kind='grading' AND state->>'$.choice[0]' IS NOT NULL ORDER BY rowid DESC LIMIT 1`)
    .get(sessionId);
  if (row) return { gradingId: String(row.id), nos: [String(row.no)] };
}

export function markReviewed(database: Database, target: WidgetView["payload"]["reviewTarget"]) {
  if (!target) return;
  return atomic(database.sqlite, () => {
    const row = database.sqlite
      .prepare("SELECT * FROM widgets WHERE id=? AND kind='grading'")
      .get(target.gradingId);
    if (!row) return;
    const w = paperView(row);
    let changed = false;
    for (const [i, item] of (w.payload.rows ?? []).entries()) {
      const st = w.state?.rows?.[i];
      if (st && !st.explained && target.nos.includes(item.no)) {
        st.explained = true;
        changed = true;
      }
    }
    if (!changed) return;
    if (w.state) delete w.state.choice;
    database.sqlite
      .prepare("UPDATE widgets SET state=? WHERE id=?")
      .run(JSON.stringify(w.state), w.id);
    return w;
  });
}
