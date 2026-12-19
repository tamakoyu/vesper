import { DIAGNOSTIC_DRILLS, POINT_BY_ID, POINTS, STUDY_SETUP, type StudyDepth } from "@vesper/core";
import { readQuestionKnowledge, ScoreRepo } from "@vesper/db";
import { candidates, compose } from "./question-selection.ts";
import { isSplitRoute } from "./route.ts";
import {
  arrangedRetest,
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

export const nextProbe: ToolDef<{ pointId?: string; skip?: string[] }> = {
  name: "next_probe",
  phase: "diagnose",
  description:
    "测底阶段、学生确认范围后使用。按优先级给下一个待测点和最多三道选择题或填空题，或给可用的单步诊断、自编建议。候选题已带题面和判分资料，核对后直接 open_question，不再查询。多点题答错看不出是哪一点时，只补一道单点题。工具返回收尾时停止出题。skip 只影响这次选题。",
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
    const warming = warm.includes(pointId);
    const processOnly =
      !warming &&
      (route?.depth ?? session.setup?.depth) === "advanced" &&
      /证明|算法设计/.test(point?.name ?? "");
    const { low, high } = difficultyRange(route?.depth ?? session.setup?.depth, attempts);
    const selection = {
      subject: session.subject,
      points: warming ? [pointId] : pending.filter((id) => !skips.has(id)),
      pointId,
      low,
      high,
      probe: {
        single: warming || !!followUp.length || arrangedRetest(widget),
        legacy: !widget.payload.arrangementVersion,
      },
    };
    let choicesFromBank = candidates(ctx, { ...selection, types: [...SHORT_TYPES] }, bank);
    if (processOnly && !choicesFromBank.length)
      choicesFromBank = candidates(ctx, { ...selection, types: ["解答"] }, bank);
    const drills = warming || choicesFromBank.length ? [] : pointDiagnostics(bank, pointId).drills;
    const usedDrills = new Set(
      drills.length
        ? ctx.database.sqlite
            .prepare(`SELECT w.payload->>'$.drill.id' AS id FROM widgets w LEFT JOIN answer_events e ON e.id=w.event_id
          WHERE w.payload->>'$.drill.id' IS NOT NULL AND (w.session_id=? OR e.at>=?)`)
            .all(ctx.sessionId, ctx.now() - 30 * DAY_MS)
            .map((row) => row.id)
        : [],
    );
    const availableDrills = drills
      .filter((d) => !usedDrills.has(d.drillId))
      .slice(0, 3)
      .map((d) => ({
        ...d,
        题面: DIAGNOSTIC_DRILLS.find((drill) => drill.id === d.drillId)?.probe,
        stage: "probe",
      }));
    return {
      output: {
        进度: scope?.progress,
        ...(warm.includes(pointId) ? { 热身: "上次学会的点，隔了一天以上，先看还记不记得。" } : {}),
        下一个点: { id: pointId, 名称: point?.name ?? pointId },
        候选题: choicesFromBank,
        说明: `核对后直接 open_question，不另查题。不合适时${compose}`,
        ...(choicesFromBank.length
          ? {}
          : {
              自编建议: `只考「${point?.name ?? pointId}」，用一道选择题或填空题，难度 ${low === high ? low : `${low}–${high}`}。`,
              ...(availableDrills.length ? { 单步诊断: availableDrills } : {}),
            }),
      },
    };
  },
};
