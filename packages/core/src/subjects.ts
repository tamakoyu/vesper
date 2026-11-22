/** 内置科目（plan.md 第 0 节）。科目包里的考纲和分值框架按这些 id 组织。 */
export const SUBJECT_IDS = [
  "math1",
  "math2",
  "math3",
  "cs408",
  "english1",
  "english2",
  "politics",
] as const;

export type SubjectId = (typeof SUBJECT_IDS)[number];
