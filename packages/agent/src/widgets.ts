/**
 * 题目控件：建控件、记作答、纠正判分。
 *
 * 作答自动记录（plan.md 5.2）：学生在控件里作答，这里直接写作答事件、进错题本，不靠模型记得去调工具。
 * 选择题服务端直接判；填空和解答等模型用 grade_answer 判（普通填空和标准答案一字不差的直接判对）。
 * 「你来一步」的评判只保存在控件状态里。
 */
import {
  ANSWER_RESULTS,
  type AnswerResult,
  allowsFigureRequest,
  DRAW_LABEL,
  DRAW_REQUEST,
  newId,
} from "@vesper/core";
import {
  AnswersRepo,
  type Database,
  ink,
  MistakesRepo,
  questionDifficulty,
  questions,
  runSync,
  sessions,
  widgets,
} from "@vesper/db";
import { asc, eq, sql } from "drizzle-orm";
import { gradingSummary, markReviewed, paperResult, reviewTarget } from "./paper-review.ts";
import { saveDiagnosticEvidence } from "./scope-evidence.ts";
import { correctedScore, scoreProblem } from "./score-input.ts";
import { atomic } from "./study/study-days.ts";
import { readArrangement, reviseReview, supportsArrangement } from "./study-arrangement.ts";
import { recordTaskAnswer } from "./study-tasks.ts";
import type { Phase, WidgetKind, WidgetPayload, WidgetState, WidgetView } from "./types.ts";

type WidgetRow = typeof widgets.$inferSelect;

export const toView = (
  r: Pick<
    WidgetRow,
    "id" | "kind" | "messageId" | "questionId" | "payload" | "state" | "status" | "eventId"
  >,
): WidgetView => {
  const legacy = fromLearnHarness(r);
  return {
    id: r.id,
    kind: legacy?.kind ?? (r.kind as WidgetKind),
    messageId: r.messageId,
    questionId: r.questionId,
    payload: legacy?.payload ?? (r.payload as WidgetPayload),
    state: legacy ? legacy.state : ((r.state as WidgetState | null) ?? null),
    status: legacy?.status ?? r.status,
    eventId: r.eventId,
  };
};

type LhOption = { index?: number; label?: string; value?: string };
type LhAnswer = { index?: number; label?: string; value?: string };
const LETTERS = "ABCDEFGHIJKLMNOP";
const asObj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/**
 * 从 LearnHarness 导入的控件存的是插件的格式：题干在 question，选项是 { label, value }，
 * 作答在 state.output（一段 JSON）和 state.details 里；插件显示时打乱过选项顺序，以 details 里的为准。
 * 读出来时换成现在的格式，界面和模型看到的都一样。认不出的返回 null（不是旧格式）。
 */
export function fromLearnHarness(r: {
  kind: string;
  payload: unknown;
  state: unknown;
  status: WidgetView["status"];
}): Pick<WidgetView, "kind" | "payload" | "state" | "status"> | null {
  const p = asObj(r.payload);
  if (typeof p.stem === "string") return null;
  if (r.kind !== "choice" && r.kind !== "confirm") return null;
  const st = asObj(r.state);
  const det = asObj(st.details);
  let out: Record<string, unknown> = {};
  try {
    out = asObj(typeof st.output === "string" ? JSON.parse(st.output) : st.output);
  } catch {
    // 作答记录坏了（当时工具调用出错留下的报错文字）：只显示题目
  }
  const stem = String(p.question ?? det.questionText ?? "");
  const shown: LhOption[] = Array.isArray(det.options)
    ? (det.options as LhOption[])
    : Array.isArray(p.options)
      ? (p.options as LhOption[]).map((o, i) => ({ ...o, index: i + 1 }))
      : [];
  const keyOf = (index: number | undefined) => LETTERS[(index ?? 0) - 1] ?? "?";
  const options = shown.map((o) => ({
    key: keyOf(o.index),
    text: String(o.label ?? o.value ?? ""),
  }));
  const answers = (Array.isArray(out.answers) ? out.answers : (det.answers ?? [])) as LhAnswer[];
  // 作答里记的是显示的第几项；找不到就按选项文字对
  const picked = (Array.isArray(answers) ? answers : []).map((a) => {
    const hit = a.index ? shown.find((o) => o.index === a.index) : undefined;
    return hit ?? shown.find((o) => o.label === a.label);
  });
  const payload: WidgetPayload = { stem, ...(options.length ? { options } : {}) };
  if (r.kind === "confirm") {
    const label = (answers as LhAnswer[])[0]?.label;
    return {
      kind: "confirm",
      payload,
      state: label ? { choice: [label] } : null,
      status: label ? "answered" : r.status,
    };
  }
  const kind: WidgetKind = p.multiSelect ? "multi" : "choice";
  if (!picked.length || picked.some((x) => !x))
    return { kind, payload, state: null, status: r.status };
  const choice = (picked as LhOption[]).map((o) => keyOf(o.index));
  const correctIdx = Array.isArray(det.correctIndices) ? (det.correctIndices as number[]) : null;
  const correct = correctIdx ? correctIdx.map((i) => keyOf(i)) : out.correct === true ? choice : [];
  const result: AnswerResult | undefined =
    out.correct === true ? "correct" : out.correct === false ? "wrong" : undefined;
  return {
    kind,
    payload,
    state: { choice, correct, ...(result ? { result } : {}) },
    status: "answered",
  };
}

export function createWidget(
  database: Database,
  w: {
    sessionId: string;
    messageId: string;
    kind: WidgetKind;
    questionId: string | null;
    payload: WidgetPayload;
    /** 建的时候就有的状态（批改表：每一行已经判好、记好） */
    state?: WidgetState | null;
  },
  now = Date.now(),
): WidgetView {
  const passive = w.kind === "scope" && w.payload.purpose === "learning";
  const status = passive ? "answered" : "open";
  const id = newId(now);
  const a = w.questionId ? readArrangement(database, w.sessionId) : null;
  const target = w.payload.step ? reviewTarget(database, w.sessionId) : undefined;
  const payload = w.questionId
    ? {
        ...w.payload,
        ...(target ? { reviewTarget: target } : {}),
        ...(a?.confirmed && !a.paused ? { arrangementId: a.id, unitId: a.active } : {}),
        ...(a?.confirmed && a.mode === "practice" && a.active
          ? { practiceId: a.id, unitId: a.active }
          : {}),
        phase: (database.sqlite.prepare("SELECT phase FROM sessions WHERE id = ?").get(w.sessionId)
          ?.phase ?? null) as Phase | null,
      }
    : w.payload;
  runSync(
    database.sqlite,
    database.db.insert(widgets).values({
      id,
      sessionId: w.sessionId,
      messageId: w.messageId,
      kind: w.kind,
      questionId: w.questionId,
      payload,
      state: w.state ?? null,
      status,
      eventId: null,
      createdAt: new Date(now),
      answeredAt: passive ? new Date(now) : null,
    }),
  );
  return {
    id,
    kind: w.kind,
    messageId: w.messageId,
    questionId: w.questionId,
    payload,
    state: w.state ?? null,
    status,
    eventId: null,
  };
}

function requireWritableWidget(database: Database, widgetId: string) {
  if (
    database.sqlite
      .prepare(
        "SELECT 1 FROM sessions s JOIN widgets w ON w.session_id=s.id WHERE w.id=? AND s.archived_from IS NOT NULL",
      )
      .get(widgetId)
  )
    throw new Error("存档会话只读");
}

export function widgetSync(database: Database, id: string) {
  const r = database.sqlite
    .prepare(
      "SELECT id,kind,message_id AS messageId,question_id AS questionId,payload,state,status,event_id AS eventId FROM widgets WHERE id=?",
    )
    .get(id);
  if (!r) return;
  return toView({
    ...r,
    payload: JSON.parse(String(r.payload)),
    state: JSON.parse(String(r.state)),
  } as WidgetRow);
}

export async function getWidget(database: Database, id: string): Promise<WidgetView | undefined> {
  const r = await database.db.select().from(widgets).where(eq(widgets.id, id)).get();
  return r ? toView(r) : undefined;
}

export async function listWidgets(
  database: Database,
  sessionId: string,
  includeDirect = false,
): Promise<WidgetView[]> {
  const rows = await database.db
    .select()
    .from(widgets)
    .where(eq(widgets.sessionId, sessionId))
    .orderBy(asc(widgets.createdAt), sql`widgets.rowid`)
    .all();
  return rows.map(toView).filter((w) => includeDirect || !w.payload.direct);
}

function saveState(
  database: Database,
  w: WidgetView,
  state: WidgetState,
  extra: { status?: WidgetView["status"]; eventId?: string | null; at?: number } = {},
) {
  if (w.payload.arrangementId && w.status === "open") {
    const id = database.sqlite
      .prepare("SELECT session_id FROM widgets WHERE id=?")
      .get(w.id)?.session_id;
    const current = readArrangement(database, String(id));
    if (current?.paused || current?.id !== w.payload.arrangementId)
      throw new Error("请先接回这道题的学习安排");
  }
  const result = runSync(
    database.sqlite,
    database.db
      .update(widgets)
      .set({
        state,
        status: extra.status ?? w.status,
        ...(extra.eventId !== undefined ? { eventId: extra.eventId } : {}),
        ...(extra.at ? { answeredAt: new Date(extra.at) } : {}),
      })
      .where(
        sql`${widgets.id}=${w.id} AND ${widgets.status}=${w.status} AND ${widgets.eventId} IS ${w.eventId} AND (${w.state?.pending ? 1 : 0}=0 OR ${widgets.state}->>'$.pending'=1)`,
      ),
  );
  if (!result.changes) throw new Error("这道题已经处理过了");
  if (w.payload.arrangementId && w.payload.unitId && (extra.eventId || state.skipped)) {
    const row = database.sqlite.prepare("SELECT session_id FROM widgets WHERE id=?").get(w.id);
    const a = readArrangement(database, String(row?.session_id));
    if (a?.id === w.payload.arrangementId && a.active === w.payload.unitId)
      recordTaskAnswer(
        database,
        a,
        { ...w, state, eventId: extra.eventId ?? null },
        state.durationMs,
      );
  }
  if (w.payload.step && state.result === "correct") markReviewed(database, w.payload.reviewTarget);
  if (
    w.payload.phase === "diagnose" &&
    state.result &&
    !w.payload.step &&
    (extra.eventId || w.eventId)
  )
    saveDiagnosticEvidence(database, w.id);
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
function record(
  database: Database,
  w: { questionId: string | null; messageId: string },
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
    photoPath?: string | null;
    inkId?: string | null;
    durationMs?: number | undefined;
    skipMistake?: boolean;
    /** 进错题本时一起写上的错因（批改表） */
    mistake?: { errorType?: string | null; diagnosis?: string | null; topic?: string | null };
  },
) {
  const problem = scoreProblem(r.result, r.score, r.maxScore);
  if (problem) throw new Error(problem);
  const questionId = w.questionId as string;
  const eventId = new AnswersRepo(database.db).recordSync(database.sqlite, {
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
    photoPath: r.photoPath ?? null,
    inkId: r.inkId ?? null,
    durationMs: r.durationMs ?? null,
    sourceLabel: "学习会话",
  });
  if (!r.skipMistake && (r.result === "wrong" || r.result === "careless"))
    new MistakesRepo(database.db).logSync(database.sqlite, {
      questionId,
      eventId,
      learnerAnswer: r.choice ?? r.text ?? null,
      source: "学习会话",
      at: r.at,
      ...(r.mistake?.errorType ? { errorType: r.mistake.errorType } : {}),
      ...(r.mistake?.diagnosis ? { diagnosis: r.mistake.diagnosis } : {}),
      ...(r.mistake?.topic ? { topic: r.mistake.topic } : {}),
    });
  return eventId;
}

/** 共用会话题的作答流程，引导练习只保存控件状态。 */
function recordWidgetAnswer(
  database: Database,
  w: WidgetView,
  sessionId: string,
  answer: Parameters<typeof record>[3],
) {
  return w.payload.step ? null : record(database, w, sessionId, answer);
}

export interface WidgetAnswer {
  /** 学习安排中的批改选题，版本随题号一起交。 */
  arrangementVersion?: number;
  /** 确认控件上的次要操作，与预设选项及输入框里的文字区分开。 */
  draw?: boolean;
  stepAction?: WidgetState["stepAction"];
  /** 选择 / 多选选的选项，确认问题选的那一项；批改表「讲这道」是题号 */
  choice?: string[];
  text?: string;
  /** 解答题手写 / 拍照的图片，选择题白板上写的草稿（已经上传、检查过） */
  images?: { path: string; mime: string }[];
  /** 手写笔迹的矢量数据（第一张图是它渲染出来的） */
  ink?: { strokes: number[][][]; width: number; height: number };
  /** 题目卡片上点了「已经会了，下一个」：不判分、不记作答 */
  skip?: boolean;
  /** 题目上点了「不会」：没作答，记成没做出来、进错题本（卡住前写的思路和草稿可以附上） */
  unknown?: boolean;
  /** 这题实际用时（毫秒），服务端的计时器给，客户端不能填 */
  durationMs?: number;
}

/** 手写的笔迹存进 ink 表，作答记录指向它；没手写返回 undefined */
function saveInk(
  database: Database,
  answer: WidgetAnswer,
  images: { path: string; mime: string }[],
  now: number,
): string | undefined {
  if (!answer.ink || !images.length) return undefined;
  const inkId = newId(now);
  runSync(
    database.sqlite,
    database.db.insert(ink).values({
      id: inkId,
      strokes: answer.ink.strokes,
      width: Math.round(answer.ink.width),
      height: Math.round(answer.ink.height),
      imagePath: images[0]?.path ?? null,
      device: "desktop",
      createdAt: new Date(now),
    }),
  );
  return inkId;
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
  /** 图片会不会发给模型（选择题草稿在主模型不能看图时只存不发） */
  seesImages = true,
): Promise<{ widget: WidgetView; note: string }> {
  const w = await getWidget(database, widgetId);
  if (!w) throw new Error("找不到这个控件");
  requireWritableWidget(database, widgetId);
  if (w.kind === "arrangement") throw new Error("请带版本提交学习安排");
  if (w.status !== "open") throw new Error("这道题已经答过了");
  const step = w.payload.step === true;
  const session = (
    await database.db
      .select({ s: widgets.sessionId })
      .from(widgets)
      .where(eq(widgets.id, widgetId))
      .get()
  )?.s as string;

  if (answer.stepAction) {
    const action = answer.stepAction;
    const s = await database.db.select().from(sessions).where(eq(sessions.id, session)).get();
    if (!step || !["choice", "multi", "blank", "essay"].includes(w.kind) || !s || s.archivedFrom)
      throw new Error("这个控件不能请求补讲");
    if (action === "draw" && !allowsFigureRequest(s.subject))
      throw new Error("这个控件不能请求画图");
    const widget = saveState(database, w, { stepAction: action }, { status: "answered", at: now });
    const stem = w.payload.stem.replace(/\s+/g, " ").slice(0, 60);
    const retry = "再出一个「你来一步」，拆小后仍留一个判断，别问刚演示过的答案。";
    const context = `他在这道「你来一步」（控件 ${w.id}：${stem}）上点了`;
    return {
      widget,
      note:
        action === "draw"
          ? `${DRAW_REQUEST}${context}「${DRAW_LABEL}」：用 draw_figure 把刚才讲的这一步画出来（可举具体例子）。原题卡已关闭，对图重讲，同一条回复里用 ask_question（step=true）${retry}`
          : `【没懂】${context}「这一步没懂」：原题卡已关闭。只重讲这一步，换说法补齐中间动作。${retry}`,
    };
  }

  if (answer.skip === true) {
    if (step || !["choice", "multi", "blank", "essay"].includes(w.kind))
      throw new Error("这个控件不能跳过");
    const widget = saveState(database, w, { skipped: true }, { status: "answered", at: now });
    const stem = w.payload.stem.replace(/\s+/g, " ").slice(0, 60);
    return {
      widget,
      note: `【跳过】他在这道题（控件 ${w.id}：${stem}）上点了「已经会了，下一个」，说这个已经会了：不判分、不记作答。按当前阶段的说明直接进入下一个点或节点，不要追问，不把跳过当作掌握。`,
    };
  }

  if (answer.draw === true) {
    const s = await database.db.select().from(sessions).where(eq(sessions.id, session)).get();
    if (
      w.kind !== "confirm" ||
      w.payload.explain !== true ||
      !s ||
      s.archivedFrom ||
      !allowsFigureRequest(s.subject)
    )
      throw new Error("这个控件不能请求画图");
    const widget = saveState(
      database,
      w,
      { choice: [DRAW_LABEL], draw: true },
      { status: "answered", at: now },
    );
    return {
      widget,
      note: `${DRAW_REQUEST}他在「${w.payload.stem}」这里点了「${DRAW_LABEL}」：用 draw_figure 把刚才讲的内容画出来（需要的话先构造一个具体的函数或数据当模型再画），对着图讲清卡点，再按当前流程继续。`,
    };
  }

  if (w.kind === "grading") {
    const no = answer.choice?.[0] ?? "";
    const rows = w.payload.rows ?? [];
    const i = rows.findIndex((r) => r.no === no);
    const row = rows[i];
    const st = w.state?.rows?.[i];
    if (!row || !st) throw new Error(`批改表里没有第 ${no} 题`);
    if (supportsArrangement(database, session)) throw new Error("请在学习安排中按题号选讲");
    if (st.result === "correct") throw new Error("正确题只在全部讲评时对照");
    if (st.explained) throw new Error("这道题已经讲过了");
    database.sqlite
      .prepare(
        "UPDATE widgets SET state=json_remove(state,'$.choice') WHERE session_id=? AND kind='grading' AND state->>'$.choice[0]' IS NOT NULL",
      )
      .run(session);
    const widget = saveState(database, w, { ...w.state, choice: [no] });
    return {
      widget,
      note: `【批改】已选第 ${row.no} 题（${row.point}，学生答 ${row.answer || "空"}，正确答案 ${row.correct}，判为${RESULT_NAME[st.result]}）。`,
    };
  }

  if (w.kind === "confirm" || w.kind === "scope") {
    const pick = answer.choice?.[0] ?? answer.text ?? "";
    if (!pick.trim()) throw new Error("还没选");
    if (w.payload.modeChoice && supportsArrangement(database, session)) {
      const option = w.payload.options?.find((o) => o.text === pick || o.key === pick);
      if (!option) throw new Error("请选择学习情况");
      const state = { choice: [option.text] };
      const changed = database.sqlite
        .prepare(
          "UPDATE widgets SET state=?,status='answered',answered_at=? WHERE id=? AND status='open'",
        )
        .run(JSON.stringify(state), now, w.id);
      if (!changed.changes) throw new Error("已经选择过学习情况");
      return { widget: { ...w, status: "answered", state }, note: `【学习情况】${option.text}` };
    }
    if (w.kind === "scope") {
      // 只更新确认选项，保留另一端刚写入的重测选择。
      const updated = database.sqlite
        .prepare(
          `UPDATE widgets SET state=json_set(coalesce(state,'{}'), '$.choice', json(?)),
          status='answered', answered_at=? WHERE id=? AND status='open' RETURNING state`,
        )
        .get(JSON.stringify([pick]), now, w.id);
      if (!updated) throw new Error("测底范围已经确认");
      return {
        widget: {
          ...w,
          state: JSON.parse(String(updated.state)) as WidgetState,
          status: "answered" as const,
        },
        note: `【作答】测底范围「${w.payload.title ?? ""}」：${pick}`,
      };
    }
    const widget = saveState(database, w, { choice: [pick] }, { status: "answered", at: now });
    if (w.payload.continueStudy)
      return { widget, note: "【继续】从刚才停下的地方按本次安排继续，不重复讲解。" };
    return { widget, note: `【作答】确认问题「${w.payload.stem}」：${pick}` };
  }

  const { q, difficulty } = await questionInfo(database, w.questionId as string);
  if (!q) throw new Error("题目不见了");

  // 控件状态、笔迹、作答事件和错题必须一起提交。并发输掉的提交由 saveState 拒绝并回滚。
  return atomic(database.sqlite, () =>
    saveAnswer(database, w, session, answer, now, seesImages, q, difficulty),
  );
}

function saveAnswer(
  database: Database,
  w: WidgetView,
  session: string,
  answer: WidgetAnswer,
  now: number,
  seesImages: boolean,
  q: typeof questions.$inferSelect,
  difficulty: number | null,
) {
  const step = w.payload.step === true;
  const noteStart = step ? "【作答】这是你来一步，不计分。" : "【作答】";
  if (answer.unknown === true) {
    if (!["choice", "multi", "blank", "essay"].includes(w.kind))
      throw new Error("这个控件不能选「不会」");
    const text = (answer.text ?? "").trim().slice(0, 4000);
    const images = answer.images ?? [];
    const inkId = saveInk(database, answer, images, now);
    const score = q.score ? 0 : null;
    const diagnosing =
      !step &&
      database.sqlite.prepare("SELECT phase FROM sessions WHERE id=?").get(session)?.phase ===
        "diagnose";
    const eventId = recordWidgetAnswer(database, w, session, {
      result: "wrong",
      skipMistake: diagnosing,
      at: now,
      text: text ? `不会。${text}` : "不会",
      difficulty,
      score,
      maxScore: q.score,
      photoPath: images[0]?.path ?? null,
      inkId: inkId ?? null,
      durationMs: answer.durationMs,
    });
    const correct = w.kind === "choice" || w.kind === "multi" ? letters(q.answer) : undefined;
    const widget = saveState(
      database,
      w,
      {
        unknown: true,
        ...(answer.durationMs === undefined ? {} : { durationMs: answer.durationMs }),
        ...(diagnosing ? { diagnosticUnknown: true } : {}),
        result: "wrong",
        ...(correct ? { correct } : { score, maxScore: q.score }),
        ...(text ? { text } : {}),
        ...(images.length ? { images } : {}),
        ...(inkId ? { inkId } : {}),
      },
      { status: "answered", eventId, at: now },
    );
    const key = correct?.join("") ?? q.answer;
    const recorded = step ? "" : diagnosing ? "，这次只记作答" : "，已进错题本";
    const followUp = step
      ? "只补讲这一步，帮他从卡住的地方接下去。"
      : diagnosing
        ? "单点结论已自动记录，多点题没有步骤就保留待验证，不要重复 scope_mark。一句话记下卡点，用 next_probe 继续，若已收尾则不加题。只测不讲时不承诺补讲。"
        : "按「答错之后」完整讲。";
    return {
      widget,
      note: `${noteStart}他在这道题（控件 ${w.id}）上选了「不会」，没有作答。服务端已按没做出来记录${recorded}，不要再调用 grade_answer。${key ? `\n标准答案：${key}` : ""}${text ? `\n他写到的地方：\n${text}` : ""}${!images.length ? "" : seesImages ? "\n他卡住前写的草稿在这条消息的图片里，先看图认出写到了哪一步。" : "\n他写了草稿，但你现在看不了图，别猜草稿内容。"}\n\n他没有答错，不要编他的错因、不要说他把什么当成了什么。${followUp}`,
    };
  }

  if (w.kind === "choice" || w.kind === "multi") {
    const pick = letters(answer.choice);
    if (!pick.length) throw new Error("还没选");
    const key = letters(q.answer);
    const thinking = (answer.text ?? "").trim().slice(0, 4000);
    // 思路也可以在白板上手写（草稿），交上来的是图
    const images = answer.images ?? [];
    const inkId = saveInk(database, answer, images, now);
    const result: AnswerResult = pick.join("") === key.join("") ? "correct" : "wrong";
    const eventId = recordWidgetAnswer(database, w, session, {
      result,
      at: now,
      choice: pick.join(""),
      ...(thinking ? { text: thinking } : {}),
      difficulty,
      score: result === "correct" ? q.score : q.score ? 0 : null,
      maxScore: q.score,
      photoPath: images[0]?.path ?? null,
      inkId: inkId ?? null,
      durationMs: answer.durationMs,
    });
    // 选择题可以附一段思路（题目下面的「写思路」框），讲评时看得出是蒙的还是哪一步想岔了
    const widget = saveState(
      database,
      w,
      {
        choice: pick,
        result,
        correct: key,
        ...(thinking ? { text: thinking } : {}),
        ...(images.length ? { images } : {}),
        ...(inkId ? { inkId } : {}),
      },
      { status: "answered", eventId, at: now },
    );
    // 选项原文也带上：只给字母时模型讲评容易对错选项（真模型试讲时出现过）
    const opts = w.payload.options ?? [];
    const spell = (ks: string[]) =>
      ks
        .map((k) => {
          const t = opts.find((o) => o.key === k)?.text;
          return t ? `${k}「${t}」` : k;
        })
        .join("、");
    return {
      widget,
      note: `${noteStart}${w.kind === "multi" ? "多选题" : "选择题"}：选了 ${spell(pick)}，正确答案 ${spell(key)}，${result === "correct" ? "答对" : "答错"}（服务端已判分并记录${step || result === "correct" ? "" : "，已进错题本"}）。${thinking ? `\n他写的思路：\n${thinking}` : images.length || result === "correct" ? "" : "他没写思路，错因待核实。"}${!images.length ? "" : seesImages ? "\n他在白板上手写了草稿 / 思路，在这条消息的图片里，讲评时先看图认出他是怎么想的。" : "\n他在白板上手写了草稿 / 思路，但你现在看不了图，只按可见作答讲评，别猜草稿内容。"}`,
    };
  }

  // 填空 / 解答（解答题可以只交手写 / 照片）
  const text = (answer.text ?? "").trim();
  // 填空也可以切到白板手写，交上来的是图
  const images = answer.images ?? [];
  if (!text && !images.length) throw new Error("还没写答案");
  const retried = missedDrillBefore(database, w, session);
  const inkId = saveInk(database, answer, images, now);
  if (!step && w.kind === "blank" && q.answer && normBlank(text) === normBlank(q.answer)) {
    const result: AnswerResult = retried ? "hinted" : "correct";
    const eventId = record(database, w, session, {
      result,
      at: now,
      text,
      photoPath: images[0]?.path ?? null,
      inkId: inkId ?? null,
      difficulty,
      durationMs: answer.durationMs,
    });
    const widget = saveState(
      database,
      w,
      { text, result, ...(images.length ? { images } : {}), ...(inkId ? { inkId } : {}) },
      { status: "answered", eventId, at: now },
    );
    const review = w.payload.drill
      ? `\n本次题干：${q.stem}\n参考解析：${q.analysis ?? ""}\n学生只提交了上面的答案。不能据此断言学生采用了某个步骤。`
      : "";
    return {
      widget,
      note: retried
        ? `【作答】填空题：写了「${text}」，和标准答案一致。本次会话里这道单步题前面没做对，讲解后再做对，已记为提示后做对。有复验安排时换无提示新题。${review}`
        : `【作答】填空题：写了「${text}」，和标准答案一致，已判对并记录。${review}`,
    };
  }
  const widget = saveState(
    database,
    w,
    {
      text,
      ...(images.length ? { images } : {}),
      ...(inkId ? { inkId } : {}),
      ...(answer.durationMs === undefined ? {} : { durationMs: answer.durationMs }),
      pending: true,
    },
    { status: "answered", at: now },
  );
  const pics = images.length
    ? `\n\n（附了 ${images.length} 张手写 / 照片，在这条消息的图片里，先看图认出过程再判）`
    : "";
  return {
    widget,
    note: `${noteStart}${w.kind === "blank" ? "填空题" : "解答题"}（控件 ${w.id}）：\n${text || "（没打字）"}${pics}\n\n${step ? `本步题干：${q.stem}\n参考答案：${q.answer ?? ""}\n` : ""}请先调用 grade_answer 判分，批语简短，不复述答案。${retried ? "这道单步题本次会话前面没做对，这次做对按 hinted 记。" : ""}`,
  };
}

/** 同一单步题本次会话里前面没做对：讲解后再做对，按提示后做对记录。 */
function missedDrillBefore(database: Database, w: WidgetView, sessionId: string) {
  const drill = w.payload.drill;
  if (!drill) return false;
  const rows = database.sqlite
    .prepare(
      `SELECT state FROM widgets WHERE session_id = ? AND id != ?
         AND json_extract(payload, '$.drill.id') = ? AND json_extract(payload, '$.drill.stage') = ?`,
    )
    .all(sessionId, w.id, drill.id, drill.stage) as { state: string | null }[];
  return rows.some((r) => {
    const result = (JSON.parse(r.state ?? "null") as WidgetState | null)?.result;
    return !!result && result !== "correct";
  });
}

/** 模型判填空 / 解答（grade_answer）。 */
export async function gradeWidget(...args: Parameters<typeof gradeWidgetSync>) {
  return gradeWidgetSync(...args);
}
export function gradeWidgetSync(
  database: Database,
  widgetId: string,
  g: {
    result: AnswerResult;
    score?: number | null;
    maxScore?: number | null;
    feedback: string;
    route?: NonNullable<WidgetState["route"]>;
  },
  now = Date.now(),
): WidgetView {
  const w = widgetSync(database, widgetId);
  if (!w) throw new Error("找不到这个控件");
  requireWritableWidget(database, widgetId);
  if (!w.state?.pending) throw new Error("这道题不需要判，或者已经判过了");
  const info = database.sqlite
    .prepare(
      `SELECT w.session_id, d.level, q.score FROM widgets w LEFT JOIN questions q ON w.question_id=q.id LEFT JOIN question_difficulty d ON q.id=d.question_id WHERE w.id=?`,
    )
    .get(widgetId);
  const session = String(info?.session_id);
  const difficulty = info?.level as number | null;
  const maxScore = g.maxScore ?? (g.score != null ? (info?.score as number | null) : null);
  const problem = scoreProblem(g.result, g.score, maxScore);
  if (problem) throw new Error(problem);
  const { pending: _p, ...rest } = w.state;
  if (w.payload.step)
    return saveState(database, w, { ...rest, result: g.result, feedback: g.feedback });
  const state = w.state;
  return atomic(database.sqlite, () => {
    const eventId = record(database, w, session, {
      result: g.result,
      at: now,
      text: state.text ?? "",
      photoPath: state.images?.[0]?.path ?? null,
      inkId: state.inkId ?? null,
      durationMs: state.durationMs,
      score: g.score ?? null,
      maxScore,
      feedback: g.feedback,
      difficulty,
    });
    return saveState(
      database,
      w,
      {
        ...rest,
        result: g.result,
        score: g.score ?? null,
        maxScore,
        feedback: g.feedback,
        ...(g.route ? { route: g.route } : {}),
      },
      { eventId },
    );
  });
}

const RESULT_NAME: Record<AnswerResult, string> = {
  correct: "对",
  hinted: "提示后做对",
  partial: "部分对",
  careless: "粗心错",
  wrong: "错",
};

/** 改一条作答事件的结果：改成错的进错题本，改成对的把这道题从错题本里归档。拾星由作答事件重算。 */
function correctEvent(
  database: Database,
  e: {
    eventId: string;
    questionId: string;
    result: AnswerResult;
    score: number | null;
    maxScore?: number | null;
  },
  now: number,
) {
  const db = database.sqlite;
  db.prepare(
    "UPDATE answer_events SET result=?,score=?,max_score=coalesce(?,max_score) WHERE id=?",
  ).run(e.result, e.score, e.maxScore ?? null, e.eventId);
  if (e.result === "wrong" || e.result === "careless")
    new MistakesRepo(database.db).logSync(db, {
      questionId: e.questionId,
      eventId: e.eventId,
      source: "学习会话",
      at: now,
    });
  else
    db.prepare(`UPDATE mistakes SET archived=1 WHERE question_id=? AND first_event_id=?
      AND NOT EXISTS (SELECT 1 FROM answer_events a JOIN widgets w ON w.event_id=a.id
       WHERE a.question_id=mistakes.question_id AND a.result IN ('wrong','careless')
       AND w.state->>'$.diagnosticUnknown' IS NOT 1)`).run(e.questionId, e.eventId);
}

/**
 * 学生纠正判分。批改表要带 `row`（题号）。
 * 返回更新后的控件和交给模型的一句话（没改动时是 null）。
 */
export async function correctWidget(
  database: Database,
  widgetId: string,
  result: AnswerResult,
  now = Date.now(),
  row?: string,
  suppliedScore?: number | null,
) {
  if (!ANSWER_RESULTS.includes(result)) throw new Error("判分结果不合法");
  const w = widgetSync(database, widgetId);
  if (!w) throw new Error("找不到这个控件");
  requireWritableWidget(database, widgetId);
  if (w.kind === "grading") {
    return atomic(database.sqlite, () => {
      const saved = database.sqlite
        .prepare("SELECT session_id,state FROM widgets WHERE id=?")
        .get(widgetId);
      const state = JSON.parse(String(saved?.state ?? "{}")) as WidgetState;
      const rows = w.payload.rows ?? [];
      const i = rows.findIndex((r) => r.no === row);
      const r = rows[i];
      const st = state.rows?.[i];
      if (!r || !st || !state.rows) throw new Error(`批改表里没有第 ${row ?? ""} 题`);
      const ai = st.ai ?? { result: st.result, score: st.score };
      // 旧批改表没有保存题型，沿用关联题目的题型。
      const type =
        r.type ??
        database.sqlite.prepare("SELECT type FROM questions WHERE id=?").get(r.questionId)?.type;
      const objectiveWrong =
        (result === "wrong" || result === "careless") &&
        r.maxScore != null &&
        (type === "单选" || type === "多选" || type === "填空");
      const score =
        suppliedScore !== undefined
          ? suppliedScore
          : result === st.result
            ? st.score
            : result === ai.result
              ? ai.score
              : result === "correct"
                ? r.maxScore
                : objectiveWrong
                  ? 0
                  : null;
      if (score != null && r.maxScore == null) {
        const bank = database.sqlite
          .prepare("SELECT score FROM questions WHERE id=?")
          .get(r.questionId);
        if (typeof bank?.score === "number") r.maxScore = bank.score;
      }
      const problem = scoreProblem(result, score, r.maxScore);
      if (problem) throw new Error(problem);
      if (st.result === result && st.score === score)
        return { widget: { ...w, state }, note: null };
      correctEvent(
        database,
        { eventId: st.eventId, questionId: r.questionId, result, score, maxScore: r.maxScore },
        now,
      );
      state.rows[i] = {
        ...st,
        result,
        score,
        ai,
        corrected: result !== ai.result || score !== ai.score,
      };
      state.gradingSummary = gradingSummary(rows, state.rows);
      const widget = { ...w, state };
      database.sqlite
        .prepare("UPDATE widgets SET state=?,payload=? WHERE id=?")
        .run(JSON.stringify(state), JSON.stringify(widget.payload), widgetId);
      if (st.result !== result) reviseReview(database, String(saved?.session_id), widget, i, now);
      return {
        widget,
        note: `【纠正】第 ${r.no} 题以学生判定为准，${RESULT_NAME[result]}，得分${score ?? "未知"}。${paperResult(widget)}`,
      };
    });
  }
  if (suppliedScore !== undefined) throw new Error("只有批改表可以补分");
  if ((!w.eventId && !w.payload.step) || !w.state?.result)
    throw new Error("这道题还没判，不用纠正");
  const before = w.state.result;
  if (before === result) return { widget: w, note: null };
  const widget = atomic(database.sqlite, () => {
    const state = { ...w.state, result, corrected: true };
    if (w.eventId && !w.payload.step) {
      const event = database.sqlite
        .prepare("SELECT score,max_score FROM answer_events WHERE id=?")
        .get(w.eventId);
      if (!event) throw new Error("找不到作答记录");
      const score = correctedScore(result, event);
      correctEvent(
        database,
        { eventId: w.eventId, questionId: w.questionId as string, result, score },
        now,
      );
      if ("score" in state) state.score = score;
    }
    return saveState(database, w, state);
  });
  return {
    widget,
    note: `【纠正】${w.payload.step ? "这是你来一步，不计分。" : ""}学生把这道题的判分从「${RESULT_NAME[before]}」改成了「${RESULT_NAME[result]}」，以学生为准。`,
  };
}
