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
  /** 学生明确指定的正式题难度。 */
  difficulty?: number;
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
  /** 由程序按目标档分别求得。旧草稿的 tier 只作兼容。 */
  tiers?: Record<StudyDepth, StudyTier>;
  covered?: Partial<Record<StudyDepth, "verified" | "check">>;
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
  checkMinutes?: number;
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

function checkRefs(id: string, field: string, refs: string[], allowed: Set<string>, hint: string) {
  if (new Set(refs).size !== refs.length) throw new Error(`${id}.${field} 重复引用，请删除重复项`);
  for (const ref of refs) {
    if (!ref.trim() || !allowed.has(ref))
      throw new Error(`${id}.${field} 引用超出范围「${ref}」。${hint}`);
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
      throw new Error(`单元 id 为空或重复「${u.id}」，请填不带首尾空格的唯一短 id`);
    if (!u.goal.trim() || !u.completion.trim()) throw new Error(`${u.id} 缺少目标或完成条件`);
    if (!["lesson", "question", "correction"].includes(u.kind))
      throw new Error(`${u.id} 单元类型不合法`);
    if (!u.pointIds.length && !u.leaves.length && !u.materials.length)
      throw new Error(`${u.id} 缺少范围依据，请填 pointIds 或在 materials 引用实际材料`);
    checkRefs(
      u.id,
      "pointIds",
      u.pointIds,
      points,
      "复制范围内完整细点 id（含 #），不要填章名或拼接近似名称。",
    );
    checkRefs(u.id, "leaves", u.leaves, leaves, "用对应考点完整路径，或省略 leaves 自动推导。");
    checkRefs(
      u.id,
      "materials",
      u.materials,
      materials,
      `请逐字使用材料标识，可用 ${[...materials].slice(0, 5).join("、") || "[]"}。`,
    );
    for (const point of u.pointIds) {
      const [leaf, name] = point.split("#");
      if (name && leaf && !u.leaves.includes(leaf))
        throw new Error(`${u.id}.leaves 细点与考点不符，请包含 ${leaf} 或省略 leaves 自动推导`);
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
      if (!addition?.trim())
        throw new Error(`${u.id}.additions.${depth} 缺少新增内容，从首档起连续写到 advanced`);
      started = true;
    }
    if (!started) throw new Error(`${u.id}.additions 缺少分档内容，请逐档写到 advanced`);
    const signature = JSON.stringify([
      u.kind,
      u.goal.trim(),
      u.pointIds.toSorted(),
      u.leaves.toSorted(),
      u.materials.toSorted(),
      u.review?.questionIds.toSorted(),
    ]);
    if (signatures.has(signature))
      throw new Error(`重复单元 ${u.id}，请合并或在 goal 写清本题不同的条件或目标`);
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
    if (visiting.has(unit.id))
      throw new Error(`${unit.id}.required 或 optional 循环依赖，请移除回指的单元 id`);
    if (visited.has(unit.id)) return;
    visiting.add(unit.id);
    const refs = [...unit.required, ...unit.optional];
    if (new Set(refs).size !== refs.length)
      throw new Error(`${unit.id}.required 与 optional 重复前置，请只保留一次`);
    for (const id of refs) {
      const dep = byId.get(id);
      if (!dep)
        throw new Error(
          `${unit.id}.${unit.required.includes(id) ? "required" : "optional"} 缺少前置 ${id}，请填已有单元短 id`,
        );
      if (
        unit.required.includes(id) &&
        STUDY_DEPTHS.some((d) => unit.additions[d] && !dep.additions[d])
      )
        throw new Error(`${unit.id}.required 低档缺少必要前置，请在 ${id}.additions 补齐相应低档`);
      visit(dep);
    }
    visiting.delete(unit.id);
    visited.add(unit.id);
    ordered.push(unit);
  }
  for (const u of units) visit(u);
  return ordered;
}

export function tierAt(u: StudyUnitDraft, depth: StudyDepth) {
  return u.tiers?.[depth] ?? u.tier;
}

/** 学过的内容给学生看时，首档用单元目标，后面的档用该档新增内容。 */
export function learnedGoal(u: StudyUnitDraft, depth: StudyDepth) {
  return (u.additions[depth] !== firstAddition(u) && u.additions[depth]) || u.goal;
}
const firstAddition = (u: StudyUnitDraft) =>
  STUDY_DEPTHS.map((d) => u.additions[d]).find((text) => text);

/** 同一个单元可同时有已验证的基础、待检查的步骤和新目标。 */
export function lessonParts(u: StudyUnitDraft, depth: StudyDepth) {
  const verified: string[] = [],
    check: string[] = [],
    fresh: string[] = [];
  for (const d of STUDY_DEPTHS) {
    const text = u.additions[d];
    if (text) {
      const status = u.covered?.[d];
      (status === "verified" ? verified : status === "check" ? check : fresh).push(text);
    }
    if (d === depth) break;
  }
  return { verified, check, fresh };
}

/** 原目标用于跨课核对，展示与推进时则以这次要学的内容为准。 */
export function studyGoal(
  unit: StudyUnitDraft,
  arrangement: { mode: string; selected: StudyDepth; startedDepths?: Record<string, StudyDepth> },
) {
  if (arrangement.mode !== "learn" || !unit.covered) return unit.goal;
  const parts = lessonParts(unit, arrangement.startedDepths?.[unit.id] ?? arrangement.selected);
  return parts.fresh.at(-1) ?? parts.check.at(-1) ?? unit.goal;
}
