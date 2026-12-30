import { POINT_BY_ID, STUDY_SETUP, type StudyQuestionType } from "@vesper/core";
import { readQuestionKnowledge } from "@vesper/db";
import { scopeSession } from "./scope.ts";
import { DAY_MS } from "./scope-evidence.ts";
import { challengeLevel, readArrangement } from "./study-arrangement.ts";
import { learningSelectionDenial, studyFlow } from "./study-flow.ts";
import { practiceSlot } from "./study-tasks.ts";
import type { ToolContext, ToolDef } from "./types.ts";

type Bank = ReturnType<typeof readQuestionKnowledge>;
const types: Record<StudyQuestionType, string> = {
  choice: "单选",
  multi: "多选",
  blank: "填空",
  essay: "解答",
};
export const compose =
  "可用 ask_question 自编，先完整验算，填 type、subject、stem、answer、analysis、difficulty 和实际主考 pointIds。程序标为「AI 出题」，不填 originalId、adaptedFrom，不冒充真题。";

interface Selection {
  subject: string;
  points: string[];
  pointId?: string;
  methodId?: string;
  types: string[];
  low: number;
  high: number;
  probe?: { single: boolean; legacy: boolean };
  // 有安排的正式练习才区分模型偏好与题型、难度等硬条件。
  preference?: { type: string | undefined; difficulty: number | undefined; source: string };
}

function availableQuestions(ctx: ToolContext, subject: string, ids: string[]) {
  return ctx.database.sqlite
    .prepare(`SELECT q.id,q.type,q.year,q.book,d.level,count(e.id) done FROM questions q
    JOIN question_difficulty d ON d.question_id=q.id
    LEFT JOIN answer_events e ON e.question_id=q.id
    WHERE q.id IN (SELECT value FROM json_each(?)) AND q.subject=? AND q.source IN ('真题','习题') AND NOT q.figure_missing
      AND trim(q.stem)<>'' AND trim(q.answer)<>'' AND d.level BETWEEN 1 AND 5
      AND (q.type NOT IN ('单选','多选') OR json_array_length(q.options)>=2)
      AND NOT EXISTS(SELECT 1 FROM widgets w WHERE w.session_id=? AND w.question_id=q.id)
      AND q.id NOT IN (
        SELECT a.adapted_from->>'$.originalId' FROM questions a
        WHERE a.session_id=? AND a.adapted_from->>'$.originalId' IS NOT NULL
      )
    GROUP BY q.id HAVING max(e.at) IS NULL OR max(e.at)<?`)
    .all(JSON.stringify(ids), subject, ctx.sessionId, ctx.sessionId, ctx.now() - 30 * DAY_MS) as {
    id: string;
    type: string;
    level: number;
    done: number;
    year: number | null;
    book: string | null;
  }[];
}

// 选题到实际出题之间可能已作答，直接拿旧 id 也要重新核对。
export function bankDenial(ctx: ToolContext, id: string, subject: string) {
  const [q] = readQuestionKnowledge(ctx.database.sqlite, { questionId: id });
  if (!q || (q.source !== "真题" && q.source !== "习题")) return;
  if (q.needsReview || !q.tested.length || !availableQuestions(ctx, subject, [id]).length)
    return "该题近期做过、本次已出或题面与标注不可用。请在其余候选中换题，无法改编时再自编。";
}

// 测底一次筛选全部待测点，选定细点后才取题面。
export function rankedCandidates(
  ctx: ToolContext,
  s: Selection,
  bank: Bank = readQuestionKnowledge(ctx.database.sqlite, { subject: s.subject }),
) {
  const allowed = new Set(s.points);
  const method = s.methodId;
  const eligible = new Map(
    bank
      .filter(
        (q) =>
          q.tested.length &&
          !q.needsReview &&
          q.tested.every((id) => allowed.has(id)) &&
          (!s.pointId || q.tested.includes(s.pointId)) &&
          (!method ||
            q.tested.includes(method) ||
            q.methods.includes(method) ||
            q.teaching?.parts.some((p) => p.routes.some((r) => r.methods.includes(method)))) &&
          (!s.probe || q.tested.length <= (s.probe.single ? 1 : 2)),
      )
      .map((q) => [q.id, q]),
  );
  if (!eligible.size) return [];
  const rows = availableQuestions(ctx, s.subject, [...eligible.keys()]);
  const prefer = s.preference;
  return rows
    .flatMap((r) => {
      const q = eligible.get(r.id);
      const distance = Math.max(s.low - r.level, r.level - s.high, 0);
      if (!q) return [];
      const wrongType = !s.types.includes(r.type);
      const material = wrongType || (distance > 0 && !s.probe?.legacy);
      // 缺少合规原题时才给改编素材。素材也须同考点、同方法且至多相邻一级。
      if (material && (!prefer || distance > 1 || !Object.values(types).includes(r.type)))
        return [];
      const changeType = !!prefer?.type && r.type !== prefer.type;
      const changeLevel = prefer?.difficulty != null && r.level !== prefer.difficulty;
      return [{ ...q, ...r, distance, material, changeType, changeLevel }];
    })
    .sort(
      (x, y) =>
        Number(x.material) - Number(y.material) ||
        Number(x.changeLevel) - Number(y.changeLevel) ||
        Number(x.changeType) - Number(y.changeType) ||
        x.tested.length - y.tested.length ||
        Number(y.source === (prefer?.source ?? "真题")) -
          Number(x.source === (prefer?.source ?? "真题")) ||
        Number(x.done > 0) - Number(y.done > 0) ||
        x.distance - y.distance ||
        x.done - y.done ||
        (y.year ?? 0) - (x.year ?? 0) ||
        x.id.localeCompare(y.id),
    );
}

export function candidateDetails(ctx: ToolContext, ranked: ReturnType<typeof rankedCandidates>) {
  const detail = ctx.database.sqlite.prepare(
    "SELECT stem,options,answer,analysis,score FROM questions WHERE id=?",
  );
  return ranked
    .filter((q) => q.material === ranked[0]?.material)
    .slice(0, 3)
    .map((q) => {
      const row = detail.get(q.id);
      return {
        id: q.id,
        类型: q.type,
        ...(q.material ? { 仅供改编: true } : {}),
        ...(q.changeType || q.changeLevel
          ? { 调整: [q.changeLevel && "难度", q.changeType && "题型"].filter(Boolean).join("、") }
          : {}),
        出处: [q.source, q.book, q.paper, q.number && `第 ${q.number} 题`]
          .filter(Boolean)
          .join(" · "),
        难度: q.level,
        考的点: q.tested,
        做过几次: q.done,
        题干: row?.stem,
        选项: JSON.parse(String(row?.options ?? "null")),
        标准答案: row?.answer,
        解析: row?.analysis,
        分值: row?.score,
        方法: q.methods,
        小问: q.parts.length ? q.parts : undefined,
        教学标注: q.teaching,
      };
    });
}

export function candidates(ctx: ToolContext, s: Selection, bank?: Bank) {
  return candidateDetails(ctx, rankedCandidates(ctx, s, bank));
}

type Request = {
  pointId?: string;
  methodId?: string;
  difficulty?: number;
  type?: string;
  retest?: boolean;
};
export const nextQuestion: ToolDef<Request> = {
  name: "next_question",
  description: "优先选本单元题库原题。无需指定题型和难度，程序会在本档内补选。改编素材不能直接发。",
  parameters: {
    type: "object",
    properties: {
      pointId: { type: "string", description: "主考细点完整 id，默认按当前单元" },
      methodId: { type: "string", description: "指定训练方法的细点 id，可连续相同" },
      type: { type: "string", enum: Object.values(types) },
      difficulty: { type: "integer", minimum: 1, maximum: 5 },
      retest: { type: "boolean", description: "无提示复验，出题时同样填 true" },
    },
  },
  summary: () => "选练习题",
  run: async (ctx, args) => selectExercise(ctx, args),
};

function selectExercise(ctx: ToolContext, args: Request) {
  const session = scopeSession(ctx.database, ctx.sessionId);
  const a = readArrangement(ctx.database, ctx.sessionId);
  const mode = a?.mode ?? (session.setup?.version === 2 ? session.setup.mode : undefined);
  const depth =
    a?.startedDepths?.[a.active ?? ""] ?? a?.selected ?? session.setup?.depth ?? "solid";
  const unit = a?.units.find((u) => u.id === a.active);
  const flow = studyFlow(ctx.database, ctx.sessionId);
  const denied =
    learningSelectionDenial(flow, !!a) ??
    (mode === "practice" && a?.confirmed && a.active
      ? practiceDenial(practiceSlot(ctx.database, ctx.sessionId, a), args.retest === true)
      : undefined);
  if (denied) return { isError: true, output: denied };
  const points = (
    unit?.pointIds.length
      ? unit.pointIds
      : flow?.current.length
        ? flow.current
        : [args.pointId ?? args.methodId ?? ""]
  ).filter(
    (id) =>
      POINT_BY_ID.get(id)?.subject === session.subject && (!flow || flow.allowedPoints.has(id)),
  );
  if (
    (args.pointId && !points.includes(args.pointId)) ||
    (args.methodId && POINT_BY_ID.get(args.methodId)?.subject !== session.subject)
  )
    return {
      isError: true,
      output: "【参数错误】pointId 用本单元已讲或要练的细点，methodId 用本科目的完整方法 id。",
    };
  const planned = args.retest ? unit?.exercise?.retest : unit?.exercise?.type;
  const type = planned ? types[planned] : args.type;
  const target = args.retest
    ? args.difficulty
    : mode === "challenge"
      ? challengeLevel(depth, unit)
      : (unit?.exercise?.difficulty ?? args.difficulty);
  if (
    (target !== undefined && (!Number.isInteger(target) || target < 1 || target > 5)) ||
    (type && !Object.values(types).includes(type))
  )
    return {
      isError: true,
      output: "【参数错误】difficulty 填 1–5 整数，type 填单选、多选、填空或解答。",
    };
  const [low = 2, high = 3] = STUDY_SETUP.depths[depth].difficulty.split("–").map(Number);
  const arranged = a?.confirmed && !a.paused && unit;
  // 指定的专项题型、拔高目标和学生要求不放宽。测底另走 next_probe。
  const fixedType = planned || mode === "challenge" || !arranged ? type : undefined;
  const fixedLevel =
    !arranged || mode === "challenge" || (!args.retest && unit?.exercise?.difficulty)
      ? target
      : undefined;
  const list = points.length
    ? candidates(ctx, {
        subject: session.subject,
        points,
        ...(args.pointId ? { pointId: args.pointId } : {}),
        ...(args.methodId ? { methodId: args.methodId } : {}),
        types: fixedType ? [fixedType] : Object.values(types),
        low: fixedLevel ?? low,
        high: fixedLevel ?? high,
        ...(arranged
          ? {
              preference: {
                type,
                difficulty: target,
                source: mode === "challenge" || depth === "advanced" ? "真题" : "习题",
              },
            }
          : {}),
      })
    : [];
  const material = list[0]?.仅供改编;
  const output = {
    单元: unit?.goal,
    ...(arranged ? { 选题单元: exerciseKey(a, !!args.retest) } : {}),
    细点: points,
    ...(args.pointId ? { 主考细点: args.pointId } : {}),
    题型: type,
    目标难度: target ?? [low, high],
    候选题: material ? [] : list,
    ...(material ? { 改编素材: list } : {}),
    说明:
      (list.length && arranged
        ? (material
            ? "仅供改编，不能直接发原题。"
            : "优先核对原题，用 open_question 发题。能检查同一能力就接受本档内的其他题型和难度。") +
          adaptationGuide
        : (list.length ? "核对后直接 open_question，不合适时" : "没有合适题，") + compose) +
      (args.retest ? "复验填 retest=true。" : ""),
  };
  if (output.选题单元) ctx.exercise = output;
  return { output };
}

const adaptationGuide =
  "原题不能直接用时，先用 ask_question 改编，填 originalId 和 change，说明原题的局限、保留的考法与改动。全部无法改编才可逐题填 bankSkip（id、reason）用 AI 出题。";
const exerciseKey = (a: NonNullable<ReturnType<typeof readArrangement>>, retest: boolean) =>
  [a.id, a.version, a.active, retest ? "复验" : "练习"].join("/");

type Draft = {
  step?: boolean;
  subject: string;
  type: string;
  stem: string;
  difficulty?: number;
  pointIds?: string[];
  retest?: boolean;
  originalId?: string;
  change?: string;
  adaptedFrom?: string;
  bankSkip?: { id: string; reason: string }[];
};

/** 同条讲解后直接发题也先查库。只返回候选，不写题目、控件或作答证据。 */
export function beforeCompose(ctx: ToolContext, draft: Draft) {
  if (draft.step) return;
  const a = readArrangement(ctx.database, ctx.sessionId);
  if (!a?.confirmed || !a.active || a.paused) return;
  const session = scopeSession(ctx.database, ctx.sessionId);
  if (session.phase === "diagnose") return;
  const unit = a.units.find((u) => u.id === a.active);
  const fail = (output: string) => ({ isError: true, output });
  if (draft.adaptedFrom?.trim() && !draft.originalId)
    return fail("改编题须给出题库原题 originalId 和 change，出处由程序核对。");
  if (!unit?.pointIds.length || !session.subject) return;
  if (draft.subject !== session.subject) return fail("科目与当前安排不一致。");
  const point = draft.pointIds?.length === 1 ? draft.pointIds[0] : undefined;
  const previous = ctx.exercise;
  let offer = previous?.选题单元 === exerciseKey(a, !!draft.retest) ? previous : undefined;
  if (!offer || (point && offer.主考细点 && point !== offer.主考细点)) {
    const result = selectExercise(ctx, {
      ...(point && unit.pointIds.includes(point) ? { pointId: point } : {}),
      ...(draft.difficulty ? { difficulty: draft.difficulty } : {}),
      type: draft.type,
      retest: !!draft.retest,
    });
    if (typeof result.output === "string") return fail(result.output);
    offer = result.output;
  }
  const choices = offer.改编素材 ?? offer.候选题;
  if (draft.originalId) {
    const original = choices.find((q) => q.id === draft.originalId);
    if (
      !original ||
      (draft.pointIds?.length && !draft.pointIds.some((p) => original.考的点.includes(p)))
    )
      return fail("请从本次同考点的候选题或改编素材中选 originalId。");
    const denied = bankDenial(ctx, original.id, session.subject);
    if (denied) return fail(denied);
    if (!draft.change?.trim()) return fail(adaptationGuide);
    if (draft.stem.trim() === original.题干 && draft.type === original.类型)
      return fail("题面和题型未改变。原题直接用 open_question，需要改编时请落实所述改动。");
    return;
  }
  if (!choices.length) return;
  if (offer !== previous) return { output: { ...offer, 未发题: true } };
  const remaining = choices.filter(
    (q) => !draft.bankSkip?.some((b) => b.id === q.id && b.reason.trim()),
  );
  if (!remaining.length) return;
  // 模型已经拿到完整题面时，只提醒它处理遗漏项，避免重复发送答案、解析和标注。
  return {
    output: {
      未发题: true,
      待核对: remaining.map((q) => q.id),
      说明:
        (offer.改编素材 ? "仅供改编。" : "请直接 open_question 发合适的原题。") + adaptationGuide,
    },
  };
}

function practiceDenial(slot: ReturnType<typeof practiceSlot>, check: boolean) {
  if (slot === "waiting") return "请先完成上一题的作答和判分。";
  if (check && slot !== "retest")
    return "仅已判分且安排复验的单元可另出一次复验，之后用 plan_update 结束单元。";
  if (!check && slot !== "formal")
    return slot === "retest"
      ? "本单元只剩复验，填 retest=true。"
      : "本单元已出过正式题，先用 plan_update 结束当前单元，按剩余安排继续。";
}

export function trainingDenial(ctx: ToolContext, name: string, args: Record<string, unknown>) {
  const { database, sessionId } = ctx;
  const { setup, subject } = scopeSession(database, sessionId);
  if (setup?.version !== 2) return;
  const a = readArrangement(database, sessionId);
  const db = database.sqlite;
  const unit = a?.units.find((u) => u.id === a.active);
  const offer = ctx.exercise;
  if (
    name === "open_question" &&
    a?.active &&
    offer &&
    (offer.选题单元 === exerciseKey(a, false) || offer.选题单元 === exerciseKey(a, true))
  ) {
    if (offer.改编素材?.some((q) => q.id === args.id))
      return `这是改编素材，不能直接发原题。${adaptationGuide}`;
    if (offer.候选题.length && !offer.候选题.some((q) => q.id === args.id))
      return "请使用本次核对过的候选题 id。";
    if (offer.候选题.length && offer.选题单元 !== exerciseKey(a, !!args.retest))
      return "请沿用选题时的复验标记 retest。";
    if (setup.mode === "explain" || setup.mode === "paper-review") {
      const reason = bankDenial(ctx, String(args.id), subject);
      if (reason) return reason;
    }
  }
  if (
    setup.mode !== "challenge" &&
    setup.mode !== "practice" &&
    !unit?.exercise &&
    !args.originalId
  )
    return;
  const bank =
    name === "open_question"
      ? db
          .prepare(
            `SELECT q.type,d.level FROM questions q LEFT JOIN question_difficulty d ON q.id=d.question_id WHERE q.id=?`,
          )
          .get(String(args.id))
      : undefined;
  if (a?.confirmed && unit && !args.step && name !== "open_probe") {
    const type = args.retest ? unit.exercise?.retest : unit.exercise?.type;
    if (type && (bank?.type ?? args.type) !== types[type])
      return `本单元${args.retest ? "复验" : "正式题"}的 type 应为${types[type]}。`;
    const target = !args.retest && unit.exercise?.difficulty;
    if (target && (name === "open_question" ? bank?.level : args.difficulty) !== target)
      return `本单元的正式题 difficulty 应为 ${target}。`;
    if (name === "ask_question" && args.originalId && !target && setup.mode !== "challenge") {
      const depth = a.startedDepths?.[unit.id] ?? a.selected;
      const band = STUDY_SETUP.depths[depth].difficulty;
      const [low = 2, high = 3] = band.split("–").map(Number);
      if (Number(args.difficulty) < low || Number(args.difficulty) > high)
        return `改编后的题目须符合当前档位，difficulty 应为 ${band}。`;
    }
  }
  if (setup.mode === "challenge") {
    if (
      db
        .prepare("SELECT 1 FROM widgets WHERE session_id=? AND question_id IS NOT NULL LIMIT 1")
        .get(sessionId)
    )
      return;
    const level = challengeLevel(
      a?.startedDepths?.[a.active ?? ""] ?? a?.selected ?? setup.depth,
      unit,
    );
    if (
      name === "open_probe" ||
      args.step ||
      args.retest ||
      (name === "open_question" ? bank?.level : args.difficulty) !== level
    )
      return `拔高首题直接出正式训练题，difficulty 填 ${level}，不用热身、引导或复验。`;
    return;
  }
  if (setup.mode !== "practice" || !a?.confirmed || !a.active) return;
  const slot = practiceSlot(database, sessionId, a);
  if (slot !== "waiting" && name === "ask_question" && args.step === true) return;
  if (name === "open_probe") return "专项补讲用 ask_question 的 step=true，复验用 retest=true。";
  return practiceDenial(slot, args.retest === true);
}
