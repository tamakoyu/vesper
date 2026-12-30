import {
  exerciseCost,
  GAP_PATTERN,
  gapReview,
  POINT_BY_ID,
  STUDY_SETUP,
  type StudyDepth,
  type StudyQuestionType,
  studyLevels,
  teachingUse,
} from "@vesper/core";
import { type Database, readQuestionKnowledge } from "@vesper/db";
import { answerEvidence, DAY_MS, type Evidence, isWrong } from "./scope-evidence.ts";

export const drillQuestion = { type: "填空", difficulty: 2 } as const;

export function probeSpentMinutes(database: Database, sessionId: string) {
  return (
    Number(
      database.sqlite
        .prepare(
          "SELECT coalesce(sum(seconds),0) AS s FROM study_time WHERE session_id=? AND phase='diagnose'",
        )
        .get(sessionId)?.s,
    ) / 60
  );
}

export function probeRange(
  depth: StudyDepth | undefined,
  answers: readonly (Evidence | undefined)[],
) {
  const [first = 2] = STUDY_SETUP.depths[depth ?? "solid"].difficulty.split("–").map(Number);
  let low = first;
  for (const evidence of answers) {
    if (!evidence) continue;
    if (isWrong(evidence)) low = Math.max(1, low - 1);
    else if (evidence.result === "correct") low = Math.min(5, low + 1);
  }
  return { low, high: Math.min(5, low + 1) };
}

/** 缺主考题的细点可用的取证办法：教学草稿里的单步诊断（绑定原题）和缺口核查结论。 */
export function pointDiagnostics(
  bank: readonly {
    id: string;
    paper: string | null;
    number: string | null;
    teaching?: { id: string } | undefined;
  }[],
  pointId: string,
) {
  const use = teachingUse(pointId);
  const review = gapReview(pointId);
  type Diagnostic = { drillId: string; originalId: string | null; 原题: string; 针对: string };
  const drills = use.drills.flatMap((d): Diagnostic[] => {
    if (d.patternId === GAP_PATTERN)
      return [
        {
          drillId: d.id,
          originalId: null,
          原题: "自编（题库里没有考它的题）",
          针对: d.observation,
        },
      ];
    const original = bank.find((q) => q.teaching?.id === d.patternId);
    return original
      ? [
          {
            drillId: d.id,
            originalId: original.id,
            原题: `${original.paper ?? ""} 第${original.number ?? "?"}题`,
            针对: d.observation,
          },
        ]
      : [];
  });
  return {
    drills,
    roles: use.roles,
    ...(review ? { review: `${review.verdict}：${review.action}` } : {}),
  };
}

export function availableDrills(
  database: Database,
  sessionId: string,
  now: number,
  bank: Parameters<typeof pointDiagnostics>[0],
  pointId: string,
) {
  const drills = pointDiagnostics(bank, pointId).drills;
  const usedDrills = new Set(
    drills.length
      ? database.sqlite
          .prepare(`SELECT w.payload->>'$.drill.id' AS id FROM widgets w LEFT JOIN answer_events e ON e.id=w.event_id
          WHERE w.payload->>'$.drill.id' IS NOT NULL AND (w.session_id=? OR e.at>=?)`)
          .all(sessionId, now - 30 * DAY_MS)
          .map((row) => row.id)
      : [],
  );
  return drills.filter((d) => !usedDrills.has(d.drillId));
}

export const kindOfType = (type: string): StudyQuestionType =>
  type === "单选" ? "choice" : type === "多选" ? "multi" : type === "填空" ? "blank" : "essay";

/** 原题难度不低于 low。通常该难度的单选最短，难度升到 5 后单步填空可能更短。 */
export function nextProbeCosts(
  database: Database,
  sessionId: string,
  points: string[],
  now: number,
) {
  const answers = answerEvidence(database, sessionId).filter((e) => e.phase === "diagnose");
  const asked = new Set(answers.flatMap((e) => e.ids));
  const drillCost = exerciseCost(kindOfType(drillQuestion.type), drillQuestion.difficulty);
  let hasDrill: boolean | undefined;
  function canDrill() {
    const eligible = points.filter((id) => !asked.has(id) && teachingUse(id).drills.length);
    const subject = POINT_BY_ID.get(eligible[0] ?? "")?.subject;
    if (!subject) return false;
    const bank = readQuestionKnowledge(database.sqlite, { subject });
    return eligible.some((id) => availableDrills(database, sessionId, now, bank, id).length);
  }
  return studyLevels((depth) => {
    const cost = exerciseCost("choice", probeRange(depth, answers).low);
    if (cost <= drillCost) return cost;
    hasDrill ??= canDrill();
    return hasDrill ? drillCost : cost;
  });
}
