/**
 * 题目控件：建控件、记作答、纠正判分。
 *
 * 作答自动记录（plan.md 5.2）：学生在控件里作答，这里直接写作答事件、进错题本，不靠模型记得去调工具。
 * 选择题服务端直接判；填空和解答等模型用 grade_answer 判（填空和标准答案一字不差的直接判对）。
 */
import { type AnswerResult, newId } from "@vesper/core";
import {
  AnswersRepo,
  answerEvents,
  type Database,
  MistakesRepo,
  mistakes,
  questionDifficulty,
  questions,
  widgets,
} from "@vesper/db";
import { eq } from "drizzle-orm";
import type { WidgetKind, WidgetPayload, WidgetState, WidgetView } from "./types.ts";

type WidgetRow = typeof widgets.$inferSelect;

export const toView = (r: WidgetRow): WidgetView => ({
  id: r.id,
  kind: r.kind as WidgetKind,
  messageId: r.messageId,
  questionId: r.questionId,
  payload: r.payload as WidgetPayload,
  state: (r.state as WidgetState | null) ?? null,
  status: r.status,
  eventId: r.eventId,
});

export async function createWidget(
  database: Database,
  w: {
    sessionId: string;
    messageId: string;
    kind: WidgetKind;
    questionId: string | null;
    payload: WidgetPayload;
  },
  now = Date.now(),
): Promise<WidgetView> {
  const id = newId(now);
  await database.db
    .insert(widgets)
    .values({
      id,
      sessionId: w.sessionId,
      messageId: w.messageId,
      kind: w.kind,
      questionId: w.questionId,
      payload: w.payload,
      state: null,
      status: "open",
      eventId: null,
      createdAt: new Date(now),
      answeredAt: null,
    })
    .run();
  return {
    id,
    kind: w.kind,
    messageId: w.messageId,
    questionId: w.questionId,
    payload: w.payload,
    state: null,
    status: "open",
    eventId: null,
  };
}

export async function getWidget(database: Database, id: string): Promise<WidgetView | undefined> {
  const r = await database.db.select().from(widgets).where(eq(widgets.id, id)).get();
  return r ? toView(r) : undefined;
}

export async function listWidgets(database: Database, sessionId: string): Promise<WidgetView[]> {
  const rows = await database.db
    .select()
    .from(widgets)
    .where(eq(widgets.sessionId, sessionId))
    .all();
  return rows.map(toView);
}

async function saveState(
  database: Database,
  w: WidgetView,
  state: WidgetState,
  extra: { status?: WidgetView["status"]; eventId?: string | null; at?: number } = {},
) {
  await database.db
    .update(widgets)
    .set({
      state,
      status: extra.status ?? w.status,
      ...(extra.eventId !== undefined ? { eventId: extra.eventId } : {}),
      ...(extra.at ? { answeredAt: new Date(extra.at) } : {}),
    })
    .where(eq(widgets.id, w.id))
    .run();
  return {
    ...w,
    state,
    status: extra.status ?? w.status,
    eventId: extra.eventId !== undefined ? extra.eventId : w.eventId,
  };
}

/** 选项字母规范化：「B」「b」「 A, C」→ ["A", "C"] */
export const letters = (s: string | string[] | null | undefined) =>
  [
    ...new Set((Array.isArray(s) ? s.join("") : (s ?? "")).toUpperCase().match(/[A-Z]/g) ?? []),
  ].sort();
/** 填空比较用：去空白、去 $、统一全角括号 */
const normBlank = (s: string) => s.replace(/\s|\$/g, "").replace(/（/g, "(").replace(/）/g, ")");

async function questionInfo(database: Database, questionId: string) {
  const q = await database.db.select().from(questions).where(eq(questions.id, questionId)).get();
  const d = await database.db
    .select()
    .from(questionDifficulty)
    .where(eq(questionDifficulty.questionId, questionId))
    .get();
  return { q, difficulty: d?.level ?? null };
}

/** 记一条作答；答错或粗心错同时进错题本。返回作答事件 id。 */
async function record(
  database: Database,
  w: WidgetView,
  sessionId: string,
  r: {
    result: AnswerResult;
    at: number;
    choice?: string;
    text?: string;
    score?: number | null;
    maxScore?: number | null;
    feedback?: string;
    difficulty: number | null;
  },
) {
  const questionId = w.questionId as string;
  const eventId = await new AnswersRepo(database.db).record({
    questionId,
    result: r.result,
    context: "session",
    at: r.at,
    answerChoice: r.choice ?? null,
    answerText: r.text ?? null,
    score: r.score ?? null,
    maxScore: r.maxScore ?? null,
    feedback: r.feedback ?? null,
    sessionId,
    messageId: w.messageId,
    difficulty: r.difficulty,
    sourceLabel: "学习会话",
  });
  if (r.result === "wrong" || r.result === "careless")
    await new MistakesRepo(database.db).log({
      questionId,
      eventId,
      learnerAnswer: r.choice ?? r.text ?? null,
      source: "学习会话",
      at: r.at,
    });
  return eventId;
}

export interface WidgetAnswer {
  /** 选择 / 多选选的选项，确认问题选的那一项 */
  choice?: string[];
  text?: string;
}

/**
 * 学生作答。返回更新后的控件和交给模型的一句话（「【作答】……」）。
 * 已经答过的控件不能再答（要改用「纠正」）。
 */
export async function answerWidget(
  database: Database,
  widgetId: string,
  answer: WidgetAnswer,
  now = Date.now(),
): Promise<{ widget: WidgetView; note: string }> {
  const w = await getWidget(database, widgetId);
  if (!w) throw new Error("找不到这个控件");
  if (w.status !== "open") throw new Error("这道题已经答过了");
  const session = (
    await database.db
      .select({ s: widgets.sessionId })
      .from(widgets)
      .where(eq(widgets.id, widgetId))
      .get()
  )?.s as string;

  if (w.kind === "confirm") {
    const pick = answer.choice?.[0] ?? answer.text ?? "";
    if (!pick.trim()) throw new Error("还没选");
    const widget = await saveState(
      database,
      w,
      { choice: [pick] },
      { status: "answered", at: now },
    );
    return { widget, note: `【作答】确认问题「${w.payload.stem}」：${pick}` };
  }

  const { q, difficulty } = await questionInfo(database, w.questionId as string);
  if (!q) throw new Error("题目不见了");

  if (w.kind === "choice" || w.kind === "multi") {
    const pick = letters(answer.choice);
    if (!pick.length) throw new Error("还没选");
    const key = letters(q.answer);
    const result: AnswerResult = pick.join("") === key.join("") ? "correct" : "wrong";
    const eventId = await record(database, w, session, {
      result,
      at: now,
      choice: pick.join(""),
      difficulty,
      score: result === "correct" ? q.score : q.score ? 0 : null,
      maxScore: q.score,
    });
    const widget = await saveState(
      database,
      w,
      { choice: pick, result, correct: key },
      { status: "answered", eventId, at: now },
    );
    return {
      widget,
      note: `【作答】${w.kind === "multi" ? "多选题" : "选择题"}：选了 ${pick.join("")}，正确答案 ${key.join("")}，${result === "correct" ? "答对" : "答错"}（服务端已判分并记录${result === "correct" ? "" : "，已进错题本"}）。`,
    };
  }

  // 填空 / 解答
  const text = (answer.text ?? "").trim();
  if (!text) throw new Error("还没写答案");
  if (w.kind === "blank" && q.answer && normBlank(text) === normBlank(q.answer)) {
    const eventId = await record(database, w, session, {
      result: "correct",
      at: now,
      text,
      difficulty,
    });
    const widget = await saveState(
      database,
      w,
      { text, result: "correct" },
      { status: "answered", eventId, at: now },
    );
    return { widget, note: `【作答】填空题：写了「${text}」，和标准答案一致，已判对并记录。` };
  }
  const widget = await saveState(
    database,
    w,
    { text, pending: true },
    { status: "answered", at: now },
  );
  return {
    widget,
    note: `【作答】${w.kind === "blank" ? "填空题" : "解答题"}（控件 ${w.id}）：\n${text}\n\n请先调用 grade_answer 判分，再讲评。`,
  };
}

/** 模型判填空 / 解答（grade_answer）。 */
export async function gradeWidget(
  database: Database,
  widgetId: string,
  g: { result: AnswerResult; score?: number | null; maxScore?: number | null; feedback: string },
  now = Date.now(),
): Promise<WidgetView> {
  const w = await getWidget(database, widgetId);
  if (!w) throw new Error("找不到这个控件");
  if (!w.state?.pending) throw new Error("这道题不需要判，或者已经判过了");
  const session = (
    await database.db
      .select({ s: widgets.sessionId })
      .from(widgets)
      .where(eq(widgets.id, widgetId))
      .get()
  )?.s as string;
  const { difficulty } = await questionInfo(database, w.questionId as string);
  const eventId = await record(database, w, session, {
    result: g.result,
    at: now,
    text: w.state.text ?? "",
    score: g.score ?? null,
    maxScore: g.maxScore ?? null,
    feedback: g.feedback,
    difficulty,
  });
  const { pending: _p, ...rest } = w.state;
  return saveState(
    database,
    w,
    {
      ...rest,
      result: g.result,
      score: g.score ?? null,
      maxScore: g.maxScore ?? null,
      feedback: g.feedback,
    },
    { eventId },
  );
}

/**
 * 学生纠正判分：改作答事件的结果；改成错的进错题本，改成对的把这道题从错题本里归档。
 * 返回更新后的控件和交给模型的一句话。拾星由作答事件重算，不用另外处理。
 */
export async function correctWidget(
  database: Database,
  widgetId: string,
  result: AnswerResult,
  now = Date.now(),
) {
  const w = await getWidget(database, widgetId);
  if (!w) throw new Error("找不到这个控件");
  if (!w.eventId || !w.state?.result) throw new Error("这道题还没判，不用纠正");
  const before = w.state.result;
  if (before === result) return { widget: w, note: null };
  await database.db
    .update(answerEvents)
    .set({ result })
    .where(eq(answerEvents.id, w.eventId))
    .run();
  const qid = w.questionId as string;
  const bad = result === "wrong" || result === "careless";
  const existing = await database.db
    .select()
    .from(mistakes)
    .where(eq(mistakes.questionId, qid))
    .get();
  if (bad && !existing)
    await new MistakesRepo(database.db).log({
      questionId: qid,
      eventId: w.eventId,
      source: "学习会话",
      at: now,
    });
  else if (bad && existing?.archived)
    await database.db
      .update(mistakes)
      .set({ archived: false })
      .where(eq(mistakes.id, existing.id))
      .run();
  else if (!bad && existing && existing.firstEventId === w.eventId)
    await database.db
      .update(mistakes)
      .set({ archived: true })
      .where(eq(mistakes.id, existing.id))
      .run();
  const widget = await saveState(database, w, { ...w.state, result, corrected: true });
  const NAME: Record<AnswerResult, string> = {
    correct: "对",
    hinted: "提示后做对",
    partial: "部分对",
    careless: "粗心错",
    wrong: "错",
  };
  return {
    widget,
    note: `【纠正】学生把这道题的判分从「${NAME[before]}」改成了「${NAME[result]}」，以学生为准。`,
  };
}
