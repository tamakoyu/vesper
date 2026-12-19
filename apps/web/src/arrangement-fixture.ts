import type { Arrangement } from "@vesper/agent";
import {
  estimateStudy,
  type GradedStudyQuestion,
  paperReviewUnits,
  type StudyMode,
  type StudyUnitDraft,
} from "@vesper/core";

export function fixture(mode: StudyMode = "learn"): Arrangement {
  const graded: GradedStudyQuestion[] = ["1", "2", "3"].map((id) => ({
    id,
    type: "blank",
    cause: id === "1" ? null : { kind: "calculation", id: "calculation:漏负号" },
  }));
  const practice = mode === "practice";
  const source: StudyUnitDraft[] =
    mode === "paper-review"
      ? paperReviewUnits(graded)
      : Array.from({ length: practice ? 10 : 3 }, (_, i) => ({
          id: `u${i}`,
          kind: practice ? "question" : "lesson",
          goal: `阶段${i}`,
          pointIds: [],
          leaves: [],
          materials: ["原话"],
          required: [],
          optional: [],
          completion: "会算",
          additions: { intro: "跟算", solid: "独立", deep: "变式", advanced: "综合运用" },
          ...(practice ? { exercise: { type: "blank" } } : {}),
        }));
  const materials = ["原话", "1", "2", "3"];
  const estimate = estimateStudy({
    mode,
    scope: { pointIds: [], leaves: [], materials },
    recommended: "solid",
    minutes: 30,
    units: source,
  });
  return {
    ...estimate,
    id: "card",
    version: 3,
    title: "定积分",
    reason: "先独立做题",
    confirmed: false,
    source,
    materials,
    done: [],
    spent: 0,
    selected: "solid",
    minutes: 30,
    targetMinutes: 30,
    ...(practice ? { questionCount: 10 } : {}),
    ...(mode === "refresh" ? { probe: "quick" } : {}),
    ...(mode === "paper-review" ? { graded, gradingId: "g", gradingWaitMs: 12345 } : {}),
  };
}
