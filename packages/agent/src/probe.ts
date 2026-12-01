import { POINT_BY_ID, POINTS, STUDY_SETUP, type StudyDepth } from "@vesper/core";
import { type Database, readQuestionKnowledge, ScoreRepo } from "@vesper/db";
import { isSplitRoute } from "./route.ts";
import {
  diagnosisProgress,
  diagnosisStop,
  pointDiagnostics,
  probePointIds,
  scopeSession,
  toolDegree,
} from "./scope.ts";
import { answerEvidence, DAY_MS, isWrong } from "./scope-evidence.ts";
import type { ToolDef } from "./types.ts";

const SHORT_TYPES = new Set(["单选", "多选", "填空"]);
const POINT_ORDER = new Map(POINTS.map((p, index) => [p.id, index]));

function difficultyRange(
  depth: StudyDepth | undefined,
  attempts: NonNullable<Awaited<ReturnType<typeof diagnosisProgress>>>["attempts"],
) {
  const [first = 2] = STUDY_SETUP.depths[depth ?? "solid"].difficulty.split("–").map(Number);
  let low = first;
  for (const { evidence } of attempts) {
    if (!evidence) continue;
    if (isWrong(evidence)) low = Math.max(1, low - 1);
    else if (evidence.result === "correct") low = Math.min(5, low + 1);
  }
  return { low, high: Math.min(5, low + 1) };
}

interface BankMetadata {
  id: string;
  type: string;
  level: number | null;
  year: number | null;
  done: number;
  last_at: number | null;
  shown: number;
  figure_missing: number;
}

function bankMetadata(database: Database, sessionId: string, subject: string) {
  const rows = database.sqlite
    .prepare(`SELECT q.id, q.type, d.level, q.year, q.figure_missing,
          coalesce(a.done,0) AS done, a.last_at,
          EXISTS(SELECT 1 FROM widgets w WHERE w.session_id=? AND w.question_id=q.id) AS shown
      FROM questions q LEFT JOIN question_difficulty d ON d.question_id=q.id
      LEFT JOIN (SELECT question_id, COUNT(*) AS done, MAX(at) AS last_at
                 FROM answer_events GROUP BY question_id) a ON a.question_id=q.id
     WHERE q.subject=? AND q.source IN ('真题','习题')`)
    .all(sessionId, subject) as unknown as BankMetadata[];
  return new Map(rows.map((r) => [r.id, r]));
}

export const nextProbe: ToolDef<{ pointId?: string; skip?: string[] }> = {
  name: "next_probe",
  phase: "diagnose",
  description:
    "测底阶段、学生确认范围后使用。按优先级给下一个待测点和最多三道选择题或填空题，或给可用的单步诊断、自编建议。候选题先用 bank_get 核对，再用 open_question 出。多点题答错看不出是哪一点时，只补一道单点题。工具返回收尾时停止出题。skip 只影响这次选题。",
  parameters: {
    type: "object",
    properties: {
      pointId: { type: "string", description: "指定待测点；不填由程序排序" },
      skip: {
        type: "array",
        items: { type: "string" },
        description: "本次选题暂略过的细知识点 id",
      },
    },
  },
  summary: () => "选了下一道测底题",
  run: async (ctx, a) => {
    const session = scopeSession(ctx.database, ctx.sessionId);
    if (session.phase !== "diagnose")
      return { output: "next_probe 只在测底阶段可用。", isError: true };
    const status = await diagnosisProgress(ctx.database, ctx.sessionId);
    if (!status) return { output: "请先用 show_scope 给出范围。", isError: true };
    const { widget, attempts, followUp, warm } = status;
    const scope = widget.state?.scope;
    const stop = diagnosisStop(status);
    if (stop) return { output: { 收尾: stop, 进度: scope?.progress } };
    if (widget.status !== "answered") return { output: "先等学生确认测底范围。", isError: true };
    if (attempts.some((q) => q.status === "open"))
      return { output: "上一道测底题还在等作答。", isError: true };
    if (attempts.at(-1)?.pending)
      return { output: "先用 grade_answer 批改上一道测底题。", isError: true };

    const route = scope?.route;
    const split = route && isSplitRoute(route.kind, route.minutes);
    const pending = probePointIds(widget).filter((id) => !scope?.marks[id]);
    const waiting = new Set(pending);
    const skips = new Set(Array.isArray(a.skip) ? a.skip : []);
    // 热身最先出；上一道多点题要补的还是先补完
    const warmingChoices = warm.filter((id) => !skips.has(id));
    const choices = followUp.length ? followUp : warmingChoices.length ? warmingChoices : pending;
    const eligible = new Set(choices.filter((id) => !skips.has(id)));
    const bank = readQuestionKnowledge(ctx.database.sqlite, { subject: session.subject });
    let pointId = a.pointId;
    if (!pointId && !followUp.length) pointId = warm.find((id) => eligible.has(id));
    if (!pointId && split) pointId = route.now.find((id) => eligible.has(id));
    if (!pointId && !split) {
      const degree = toolDegree(ctx.database, session.subject, bank);
      const freq = new ScoreRepo(ctx.database).engine(ctx.now).pointFreq();
      const wrong = new Set(
        answerEvidence(ctx.database)
          .filter(isWrong)
          .flatMap((e) => e.ids),
      );
      const confirming = new Set(route?.details?.resume?.confirm);
      const likely = (id: string) => Number(scope?.prior?.[id]?.tier === "likely");
      pointId = [...eligible].sort(
        (x, y) =>
          Number(confirming.has(y)) - Number(confirming.has(x)) ||
          likely(x) - likely(y) ||
          Number(wrong.has(y)) - Number(wrong.has(x)) ||
          (freq.get(y) ?? 0) - (freq.get(x) ?? 0) ||
          (degree.get(y) ?? 0) - (degree.get(x) ?? 0) ||
          (POINT_ORDER.get(x) ?? 0) - (POINT_ORDER.get(y) ?? 0),
      )[0];
    }
    if (!pointId || !eligible.has(pointId))
      return {
        output: {
          进度: scope?.progress,
          说明: followUp.length
            ? "上一道多点题最多补一道单点题，请从待补点里选。"
            : "请从待测点里选。",
          可选点: [...eligible],
        },
        isError: true,
      };

    const point = POINT_BY_ID.get(pointId);
    const metadata = bankMetadata(ctx.database, ctx.sessionId, session.subject);
    const targeted = bank.flatMap((q) => {
      const info = metadata.get(q.id);
      return info && q.tested.includes(pointId) ? [{ ...q, ...info }] : [];
    });
    const warming = warm.includes(pointId);
    const processOnly =
      !warming &&
      (route?.depth ?? session.setup?.depth) === "advanced" &&
      /证明|算法设计/.test(point?.name ?? "") &&
      !targeted.some((q) => SHORT_TYPES.has(q.type));
    const { low, high } = difficultyRange(route?.depth ?? session.setup?.depth, attempts);
    const distance = (level: number | null) =>
      level === null ? 5 : Math.max(low - level, level - high, 0);
    const cutoff = ctx.now() - 30 * DAY_MS;
    const candidates = targeted
      .filter(
        (q) =>
          (SHORT_TYPES.has(q.type) || (processOnly && q.type === "解答")) &&
          !q.figure_missing &&
          !q.shown &&
          (q.last_at === null || q.last_at < cutoff) &&
          (q.tested.length === 1 ||
            (!warming &&
              !followUp.length &&
              q.tested.length === 2 &&
              q.tested.every((id) => waiting.has(id)))),
      )
      .sort(
        (x, y) =>
          x.tested.length - y.tested.length ||
          Number(y.source === "真题") - Number(x.source === "真题") ||
          Number(x.done > 0) - Number(y.done > 0) ||
          distance(x.level) - distance(y.level) ||
          x.done - y.done ||
          (y.year ?? 0) - (x.year ?? 0) ||
          x.id.localeCompare(y.id),
      )
      .slice(0, 3);
    const drills = warming || candidates.length ? [] : pointDiagnostics(bank, pointId).drills;
    const usedDrills = new Set(
      ctx.database.sqlite
        .prepare("SELECT json_extract(payload,'$.drill.id') AS id FROM widgets WHERE session_id=?")
        .all(ctx.sessionId)
        .map((row) => row.id),
    );
    const availableDrills = drills.filter((d) => !usedDrills.has(d.drillId));
    return {
      output: {
        进度: scope?.progress,
        ...(warm.includes(pointId) ? { 热身: "上次学会的点，隔了一天以上，先看还记不记得。" } : {}),
        下一个点: { id: pointId, 名称: point?.name ?? pointId },
        候选题: candidates.map((q) => ({
          id: q.id,
          类型: q.type,
          出处: [q.source, q.paper, q.number && `第 ${q.number} 题`].filter(Boolean).join(" · "),
          难度: q.level,
          考的点: q.tested,
          做过几次: q.done,
        })),
        ...(candidates.length
          ? {}
          : {
              自编建议: `只考「${point?.name ?? pointId}」，用一道选择题或填空题，难度 ${low === high ? low : `${low}–${high}`}。`,
              ...(availableDrills.length ? { 单步诊断: availableDrills } : {}),
            }),
      },
    };
  },
};
