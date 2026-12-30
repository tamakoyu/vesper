import { DIAGNOSTIC_DRILLS, POINT_BY_ID, POINTS, STUDY_SETUP, type StudyDepth } from "@vesper/core";
import { questionCounts, readQuestionKnowledge } from "@vesper/db";
import { candidateDetails, compose, rankedCandidates } from "./question-selection.ts";
import { isSplitRoute } from "./route.ts";
import {
  arrangedRetest,
  diagnosisProgress,
  pointDiagnostics,
  probePointIds,
  probeStopOutput,
  scopeSession,
  toolDegree,
} from "./scope.ts";
import { answerEvidence, DAY_MS, isWrong, lostPoints } from "./scope-evidence.ts";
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
  description: "给出下一个待测点、候选题与判分资料，缺题时给单步诊断或自编建议。",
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
      return { output: "当前不在测底阶段，请按当前学习任务继续。", isError: true };
    const status = await diagnosisProgress(ctx.database, ctx.sessionId);
    if (!status) return { output: "还没有诊断范围，先核对本次设置和路线。", isError: true };
    const { widget, attempts, followUp, warm } = status;
    const scope = widget.state?.scope;
    const stop = probeStopOutput(ctx, status);
    if (stop) return { output: { ...stop, 进度: scope?.progress } };
    if (widget.status !== "answered") return { output: "先等学生确认测底范围。", isError: true };
    if (attempts.some((q) => q.status === "open"))
      return { output: "上一道测底题还在等作答，请等学生提交后继续。", isError: true };
    if (attempts.at(-1)?.pending)
      return { output: "先用 grade_answer 批改上一道测底题。", isError: true };

    const route = scope?.route;
    const skips = new Set(a.skip);
    const pending = probePointIds(widget).filter((id) => !scope?.marks[id] && !skips.has(id));
    // 多点题先补测，再热身，最后才从本次待测点里挑。
    const warmingChoices = warm.filter((id) => !skips.has(id));
    const eligible = new Set(
      followUp.length
        ? followUp.filter((id) => !skips.has(id))
        : warmingChoices.length
          ? warmingChoices
          : pending,
    );
    let pointId = a.pointId ?? (followUp.length ? undefined : warmingChoices[0]);
    if (!pointId && followUp.length && route && isSplitRoute(route.kind, route.minutes))
      pointId = route.now.find((id) => eligible.has(id));
    const warming = !!pointId && warm.includes(pointId);
    const depth = route?.depth ?? session.setup?.depth;
    const { low, high } = difficultyRange(depth, attempts);
    const bank = readQuestionKnowledge(ctx.database.sqlite, { subject: session.subject });
    const needsProcess = (id: string) =>
      !warming && depth === "advanced" && /证明|算法设计/.test(POINT_BY_ID.get(id)?.name ?? "");
    const ranked = rankedCandidates(
      ctx,
      {
        subject: session.subject,
        points: warming && pointId ? [pointId] : pending,
        ...(pointId ? { pointId } : {}),
        low,
        high,
        types: [...SHORT_TYPES, ...([...eligible].some(needsProcess) ? ["解答"] : [])],
        probe: {
          single: warming || !!followUp.length || arrangedRetest(widget),
          legacy: !widget.payload.arrangementVersion,
        },
      },
      bank,
    );
    const byPoint = new Map<string, typeof ranked>();
    for (const q of ranked) {
      for (const id of q.tested) {
        if (!eligible.has(id) || (q.type === "解答" && !needsProcess(id))) continue;
        const list = byPoint.get(id) ?? [];
        list.push(q);
        byPoint.set(id, list);
      }
    }
    if (!pointId) {
      const now = ctx.now();
      const degree = toolDegree(ctx.database, session.subject, bank);
      // 和 pointFreq 一样只计近 15 年真题，复用主考标注，不加载全库题面。
      const recent = new Set(
        ctx.database.sqlite
          .prepare("SELECT id FROM questions WHERE subject=? AND source='真题' AND year>=?")
          .all(session.subject, new Date(now).getFullYear() - 15)
          .map((r) => r.id),
      );
      const freq = questionCounts(bank.filter((q) => recent.has(q.id))).tested;
      const wrong = new Set(
        (status.history ?? answerEvidence(ctx.database))
          .filter((e) => e.at <= now && now - e.at <= 30 * DAY_MS && lostPoints(e))
          .flatMap((e) => e.ids),
      );
      const confirming = new Set(route?.details?.resume?.confirm);
      const likely = (id: string) => Number(scope?.prior?.[id]?.tier === "likely");
      // 同分保留路线顺序。没有路线的旧导图按考纲顺序。
      pointId = [...eligible].sort(
        (x, y) =>
          Number(byPoint.has(y)) - Number(byPoint.has(x)) ||
          Number(wrong.has(y)) - Number(wrong.has(x)) ||
          Number(confirming.has(y)) - Number(confirming.has(x)) ||
          likely(x) - likely(y) ||
          (freq.get(y) ?? 0) - (freq.get(x) ?? 0) ||
          (degree.get(y) ?? 0) - (degree.get(x) ?? 0) ||
          (route ? 0 : (POINT_ORDER.get(x) ?? 0) - (POINT_ORDER.get(y) ?? 0)),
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
    const matches = byPoint.get(pointId) ?? [];
    const short = matches.filter((q) => SHORT_TYPES.has(q.type));
    const choicesFromBank = candidateDetails(ctx, short.length ? short : matches);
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
        ...(warming ? { 热身: "上次学会的点，隔了一天以上，先看还记不记得。" } : {}),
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
