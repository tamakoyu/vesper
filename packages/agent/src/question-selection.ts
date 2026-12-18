import { POINT_BY_ID, STUDY_SETUP, type StudyQuestionType } from "@vesper/core";
import { readQuestionKnowledge } from "@vesper/db";
import { scopeSession } from "./scope.ts";
import { DAY_MS } from "./scope-evidence.ts";
import { challengeLevel, readArrangement } from "./study-arrangement.ts";
import { studyFlow } from "./study-flow.ts";
import { practiceCounts } from "./study-tasks.ts";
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
}

function availableQuestions(ctx: ToolContext, subject: string, ids: string[]) {
  return ctx.database.sqlite
    .prepare(`SELECT q.id,q.type,q.year,d.level,count(e.id) done FROM questions q
    JOIN question_difficulty d ON d.question_id=q.id
    LEFT JOIN answer_events e ON e.question_id=q.id
    WHERE q.id IN (SELECT value FROM json_each(?)) AND q.subject=? AND q.source IN ('真题','习题') AND NOT q.figure_missing
      AND trim(q.stem)<>'' AND trim(q.answer)<>'' AND d.level BETWEEN 1 AND 5
      AND (q.type NOT IN ('单选','多选') OR json_array_length(q.options)>=2)
      AND NOT EXISTS(SELECT 1 FROM widgets w WHERE w.session_id=? AND w.question_id=q.id)
    GROUP BY q.id HAVING max(e.at) IS NULL OR max(e.at)<?`)
    .all(JSON.stringify(ids), subject, ctx.sessionId, ctx.now() - 30 * DAY_MS) as {
    id: string;
    type: string;
    level: number;
    done: number;
    year: number | null;
  }[];
}

// 选题到实际出题之间可能已作答，直接拿旧 id 也要重新核对。
export function bankDenial(ctx: ToolContext, id: string, subject: string) {
  const [q] = readQuestionKnowledge(ctx.database.sqlite, { questionId: id });
  if (!q || (q.source !== "真题" && q.source !== "习题")) return;
  if (q.needsReview || !q.tested.length || !availableQuestions(ctx, subject, [id]).length)
    return "该题近期做过、本次已出或题面与标注不可用。请在现有候选中换题，缺题可用 ask_question 自编。";
}

// 只给候选补全题面与判分资料。所有调用共用有效标注，不拿近邻、标签或可选方法冒充主考。
export function candidates(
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
  const db = ctx.database.sqlite;
  const rows = availableQuestions(ctx, s.subject, [...eligible.keys()]);
  const detail = db.prepare("SELECT stem,options,answer,analysis,score FROM questions WHERE id=?");
  return rows
    .flatMap((r) => {
      const q = eligible.get(r.id);
      const distance = Math.max(s.low - r.level, r.level - s.high, 0);
      // 旧 H7 的难度是软排序，安排卡和正式练习按目标硬筛。
      return q && s.types.includes(r.type) && (!distance || s.probe?.legacy)
        ? [{ ...q, ...r, distance }]
        : [];
    })
    .sort(
      (x, y) =>
        x.tested.length - y.tested.length ||
        Number(y.source === "真题") - Number(x.source === "真题") ||
        Number(x.done > 0) - Number(y.done > 0) ||
        x.distance - y.distance ||
        x.done - y.done ||
        (y.year ?? 0) - (x.year ?? 0) ||
        x.id.localeCompare(y.id),
    )
    .slice(0, 3)
    .map((q) => {
      const row = detail.get(q.id);
      return {
        id: q.id,
        类型: q.type,
        出处: [q.source, q.paper, q.number && `第 ${q.number} 题`].filter(Boolean).join(" · "),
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

type Request = {
  pointId?: string;
  methodId?: string;
  difficulty?: number;
  type?: string;
  retest?: boolean;
};
export const nextQuestion: ToolDef<Request> = {
  name: "next_question",
  description:
    "专项、拔高、讲后练习、复验每题至多选一次。按当前单元筛选，返回题面与判分依据。核对后直接 open_question，不另查题。没有合适题就 ask_question 自编。你来一步直接自编。",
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
  run: async (ctx, args) => {
    const session = scopeSession(ctx.database, ctx.sessionId);
    const a = readArrangement(ctx.database, ctx.sessionId);
    const mode = a?.mode ?? (session.setup?.version === 2 ? session.setup.mode : undefined);
    const depth =
      a?.startedDepths?.[a.active ?? ""] ?? a?.selected ?? session.setup?.depth ?? "solid";
    const unit = a?.units.find((u) => u.id === a.active);
    const flow = studyFlow(ctx.database, ctx.sessionId);
    const points = (
      unit?.pointIds.length
        ? unit.pointIds
        : flow?.current.length
          ? flow.current
          : [args.pointId ?? args.methodId ?? ""]
    ).filter(
      (id) => POINT_BY_ID.get(id)?.subject === session.subject && (!flow || flow.taught.has(id)),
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
    const list = points.length
      ? candidates(ctx, {
          subject: session.subject,
          points,
          ...(args.pointId ? { pointId: args.pointId } : {}),
          ...(args.methodId ? { methodId: args.methodId } : {}),
          types: type ? [type] : Object.values(types),
          low: target ?? low,
          high: target ?? high,
        })
      : [];
    return {
      output: {
        单元: unit?.goal,
        细点: points,
        题型: type,
        目标难度: target ?? [low, high],
        候选题: list,
        说明:
          (list.length ? "核对后直接 open_question，不合适时" : "没有合适题，") +
          compose +
          (args.retest ? "复验填 retest=true。" : ""),
      },
    };
  },
};

export function trainingDenial(ctx: ToolContext, name: string, args: Record<string, unknown>) {
  const { database, sessionId } = ctx;
  const setup = scopeSession(database, sessionId).setup;
  if (setup?.version !== 2 || (setup.mode !== "challenge" && setup.mode !== "practice")) return;
  const a = readArrangement(database, sessionId);
  const db = database.sqlite;
  const unit = a?.units.find((u) => u.id === a.active);
  const bank =
    name === "open_question"
      ? db
          .prepare(
            `SELECT q.type,d.level FROM questions q LEFT JOIN question_difficulty d ON q.id=d.question_id WHERE q.id=?`,
          )
          .get(String(args.id))
      : undefined;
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
  if (!a?.confirmed || !a.active) return;
  const count = practiceCounts(database, a);
  const exercise = unit?.exercise;
  if (
    db
      .prepare(
        "SELECT 1 FROM widgets WHERE session_id=? AND question_id IS NOT NULL AND (status='open' OR state->>'$.pending'=1)",
      )
      .get(sessionId)
  )
    return "请先完成上一题的作答和判分。";
  if (name === "ask_question" && args.step === true) return;
  if (name === "open_probe") return "专项补讲用 ask_question 的 step=true，复验用 retest=true。";
  const check = args.retest === true;
  if (check && (!count.current?.result || !exercise?.retest || count.checked))
    return "仅已判分且安排复验的单元可另出一次复验，之后用 plan_update 结束单元。";
  if (!check && count.current)
    return "本单元已出过正式题，先用 plan_update 结束当前单元，按剩余安排继续。";
  if (
    !check &&
    exercise?.difficulty &&
    (name === "open_question" ? bank?.level : args.difficulty) !== exercise.difficulty
  )
    return `本单元的正式题 difficulty 应为 ${exercise.difficulty}。`;
  const type = check ? exercise?.retest : exercise?.type;
  if (type && (bank?.type ?? args.type) !== types[type])
    return `本单元${check ? "复验" : "正式题"}的 type 应为${types[type]}。`;
}
