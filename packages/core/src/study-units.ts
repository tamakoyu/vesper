import type { StudyDepth, StudyTier } from "./study-setup.ts";

export const STUDY_DEPTHS = ["intro", "solid", "deep", "advanced"] as const;

export interface StudyUnitScope {
  pointIds: readonly string[];
  leaves: readonly string[];
  /** 由范围分析给出可引用的笔记章节、例题或附件位置。 */
  materials: readonly string[];
}

export type StudyQuestionType = "choice" | "multi" | "blank" | "essay";
export type StudyErrorKind = "calculation" | "reading" | "method" | "concept";

/** 一道独立正式题及其附带工作。复验另列用时，不占第二个题额。 */
export interface StudyExercise {
  type: StudyQuestionType;
  guided?: boolean;
  reteach?: boolean;
  retest?: StudyQuestionType;
}

/** 由调用方分配稳定 id。模型只提供内容差异，不指定绝对分钟数。 */
export interface StudyUnitDraft {
  id: string;
  kind: "lesson" | "question" | "correction";
  goal: string;
  pointIds: string[];
  leaves: string[];
  materials: string[];
  required: string[];
  optional: string[];
  /** 首次出现前的档位可以留空。之后各档写新增内容。 */
  additions: Partial<Record<StudyDepth, string>>;
  completion: string;
  tier?: StudyTier;
  /** 程序已校准的系数，或题目步骤与同题型典型步数。缺省按普通单元。 */
  complexity?: number | { steps: number; typicalSteps: number };
  /** 有掌握证据时可传入修正系数。已会的新学和复习仍按各自规则处理。 */
  masteryFactor?: number;
  exercise?: StudyExercise;
  review?: { questionIds: string[]; error?: StudyErrorKind };
}

export interface StudyMinutesByActivity {
  teaching: number;
  guided: number;
  practice: number;
  correction: number;
}

export interface StudyUnitLevel {
  content: string;
  /** 四项合计为预计用时，复验已含在 practice 内。 */
  minutes: StudyMinutesByActivity;
  retestMinutes: number;
  /** 任务开始时记录 rawMinutes，供日后按实际用时校准速度。 */
  rawMinutes: number;
  estimatedMinutes: number;
}

export interface StudyUnit extends StudyUnitDraft {
  levels: Record<StudyDepth, StudyUnitLevel>;
}

/** 只计算应用前置的衔接步骤，不再加上前置本身的讲练时间。 */
export function studyComplexity(unit: StudyUnitDraft) {
  const value = unit.complexity ?? 1;
  if (typeof value === "number") {
    if (Number.isFinite(value) && value > 0) return value;
  } else if ([value.steps, value.typicalSteps].every((n) => Number.isSafeInteger(n) && n > 0)) {
    const joins = Math.max(0, unit.required.length - 1);
    return (value.steps + joins) / value.typicalSteps;
  }
  throw new Error(`${unit.id} 复杂度不合法`);
}

export function studyLevels<T>(make: (depth: StudyDepth) => T): Record<StudyDepth, T> {
  return {
    intro: make("intro"),
    solid: make("solid"),
    deep: make("deep"),
    advanced: make("advanced"),
  };
}

function checkRefs(id: string, refs: string[], allowed: Set<string>) {
  if (new Set(refs).size !== refs.length) throw new Error(`${id} 重复引用`);
  for (const ref of refs) {
    if (!ref.trim() || !allowed.has(ref)) throw new Error(`${id} 引用超出范围：${ref}`);
  }
}

/** 校验整份草稿。按输入顺序展开前置，独立任务之间不添加边。 */
export function validateStudyUnits(units: readonly StudyUnitDraft[], scope: StudyUnitScope) {
  const points = new Set(scope.pointIds);
  const leaves = new Set(scope.leaves);
  const materials = new Set(scope.materials);
  const byId = new Map<string, StudyUnitDraft>();
  const signatures = new Set<string>();
  const reviewed = new Set<string>();
  for (const u of units) {
    if (!u.id.trim() || u.id !== u.id.trim() || byId.has(u.id))
      throw new Error(`单元 id 为空或重复：${u.id}`);
    if (!u.goal.trim() || !u.completion.trim()) throw new Error(`${u.id} 缺少目标或完成条件`);
    if (!["lesson", "question", "correction"].includes(u.kind))
      throw new Error(`${u.id} 单元类型不合法`);
    if (!u.pointIds.length && !u.leaves.length && !u.materials.length)
      throw new Error(`${u.id} 缺少范围依据`);
    checkRefs(u.id, u.pointIds, points);
    checkRefs(u.id, u.leaves, leaves);
    checkRefs(u.id, u.materials, materials);
    for (const point of u.pointIds) {
      const [leaf, name] = point.split("#");
      if (name && leaf && !u.leaves.includes(leaf))
        throw new Error(`${u.id} 细点与考点不符：${point}`);
    }
    studyComplexity(u);
    if (
      u.masteryFactor !== undefined &&
      (!Number.isFinite(u.masteryFactor) || u.masteryFactor <= 0)
    )
      throw new Error(`${u.id} 掌握修正不合法`);
    let started = false;
    for (const depth of STUDY_DEPTHS) {
      const addition = u.additions[depth];
      if (addition === undefined && !started) continue;
      if (!addition?.trim()) throw new Error(`${u.id} 缺少 ${depth} 档新增内容`);
      started = true;
    }
    if (!started) throw new Error(`${u.id} 缺少分档内容`);
    const signature = JSON.stringify([
      u.kind,
      u.goal.trim(),
      u.pointIds.toSorted(),
      u.leaves.toSorted(),
      u.materials.toSorted(),
      u.review?.questionIds.toSorted(),
    ]);
    if (signatures.has(signature)) throw new Error(`重复单元：${u.id}`);
    signatures.add(signature);
    if (u.review && !u.review.questionIds.length) throw new Error(`${u.id} 缺少讲评题号`);
    for (const q of u.review?.questionIds ?? []) {
      if (!u.materials.includes(q)) throw new Error(`讲评题号超出材料范围：${q}`);
      if (reviewed.has(q)) throw new Error(`重复讲评：${q}`);
      reviewed.add(q);
    }
    byId.set(u.id, u);
  }

  const ordered: StudyUnitDraft[] = [];
  const visited = new Set<string>();
  const visiting = new Set<string>();
  function visit(unit: StudyUnitDraft) {
    if (visiting.has(unit.id)) throw new Error(`循环依赖：${unit.id}`);
    if (visited.has(unit.id)) return;
    visiting.add(unit.id);
    const refs = [...unit.required, ...unit.optional];
    if (new Set(refs).size !== refs.length) throw new Error(`${unit.id} 重复前置`);
    for (const id of refs) {
      const dep = byId.get(id);
      if (!dep) throw new Error(`${unit.id} 缺少前置：${id}`);
      if (
        unit.required.includes(id) &&
        STUDY_DEPTHS.some((d) => unit.additions[d] && !dep.additions[d])
      )
        throw new Error(`${unit.id} 低档缺少必要前置：${id}`);
      visit(dep);
    }
    visiting.delete(unit.id);
    visited.add(unit.id);
    ordered.push(unit);
  }
  for (const u of units) visit(u);
  return ordered;
}
