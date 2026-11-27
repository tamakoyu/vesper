/**
 * 内置科目包：数学一、408、英语一、政治的考纲、细知识点、大纲对照、分值框架和考研词表。
 * 数据在 data/ 下，最初由 tools/src/extract-plugin-pack.ts 从 learnharness-kaoyan 插件导出，之后直接改 JSON。
 * 校验：pnpm --filter @vesper/subject-packs test
 */

import contrastJson from "../data/concept-contrast-408.json" with { type: "json" };
import frameJson from "../data/frame.json" with { type: "json" };
import calculationJson from "../data/math-calculation.json" with { type: "json" };
import formulasJson from "../data/math-formulas.json" with { type: "json" };
import outlineJson from "../data/outline.json" with { type: "json" };
import pointsJson from "../data/points.json" with { type: "json" };
import syllabusJson from "../data/syllabus.json" with { type: "json" };
import verifiedJson from "../data/verified.json" with { type: "json" };
import wordlistJson from "../data/wordlist/kaoyan-words.json" with { type: "json" };
import type { ConceptContrast408, MathCalculation, MathFormula } from "./specialty.ts";

/** 计分用的大科目（题目、考点 id 的第一段）。 */
export const PACK_SUBJECTS = ["数学", "408", "英语", "政治"] as const;
export type PackSubject = (typeof PACK_SUBJECTS)[number];

export const PACK_VERSION = "2026.11-1";

/** 考纲树：科目 → 模块 → 章 → 考点（叶子带检索关键词）。 */
export interface SyllabusLeaf {
  name: string;
  kw: string[];
}
export interface SyllabusNode {
  name: string;
  children: (SyllabusNode | SyllabusLeaf)[];
}
export interface SyllabusSubject extends SyllabusNode {
  subject: PackSubject;
}
export const SYLLABUS = syllabusJson as SyllabusSubject[];

/** 考点 id（`数学/高等数学/函数、极限、连续/函数的概念与性质`）→ 细知识点（第一个是正式名，aliases 是别名和旧名）。 */
export const POINT_DETAILS = pointsJson as Record<string, { name: string; aliases?: string[] }[]>;

/** 大纲条目 → 细知识点正式名。 */
export interface OutlineEntry {
  subject: PackSubject;
  chapter: string;
  item: string;
  points: string[];
}
export const OUTLINE = outlineJson as OutlineEntry[];

/** 英语、政治的分值框架叶子：按题型 / 关键词归题，share 是模块内的分值比例。 */
export interface FrameLeafDef {
  name: string;
  kw?: string[];
  share?: number;
  kind?: "vocab";
  band?: string;
  match?: { part?: string; read?: boolean; topic?: string };
}
export interface FrameSubjectDef {
  key: PackSubject;
  name: string;
  max: number;
  modules: { name: string; max: number; chapters: { name: string; leaves: FrameLeafDef[] }[] }[];
}
export const FRAME = frameJson as unknown as {
  /** 数学 / 408 各模块分值（模块内考点分值按真题统计） */
  moduleMax: Record<string, Record<string, number>>;
  english: FrameSubjectDef;
  politics: FrameSubjectDef;
};

export const MATH_CALCULATION = calculationJson as MathCalculation[];
export const MATH_FORMULAS: MathFormula[] = formulasJson;
export const CONCEPT_CONTRAST_408 = contrastJson as ConceptContrast408[];

/** 逐题核过的知识点：`科目/年份/题号` → 知识点正式名。 */
export const VERIFIED = verifiedJson as Record<string, { tested: string[]; methods?: string[] }>;

/** 考研词表（KyleBing/english-vocabulary，BSD-3-Clause，见 data/wordlist/kaoyan-words.LICENSE）。 */
export const WORDLIST = wordlistJson as {
  words: string[];
  /** 默认真题词频（题库里英语真题不足 10 套时用） */
  freq: Record<string, number>;
  /** 属于初中词汇的部分，默认按已掌握计 */
  basic: string[];
};

/** 相邻细点的边界：冲突组的判定定义、是非特征和决策规则，近邻组。重标时使用。 */
export { default as BOUNDARIES } from "../data/boundaries.json" with { type: "json" };
/** 题库里确实没有考它的题的细点：自编单步诊断题和迁移题，不挂原题（patternId 为 gap） */
export { default as GAP_DRILLS } from "../data/gap-drills.json" with { type: "json" };
/** 试点专题主考缺口的逐项核查：候选题、依据步骤和处置结论。 */
export { default as GAP_REVIEW } from "../data/gap-review.json" with { type: "json" };
export { default as PILOT_DRILLS } from "../data/pilot-drills.json" with { type: "json" };
/** 两个试标专题的教学草稿，等待独立复核。题号指向数学一的具体卷别。 */
export { default as PILOT_PATTERNS } from "../data/pilot-patterns.json" with { type: "json" };
/** 整库重标阶段 3 生成的教学卡和练习：模型草稿，练习答案经独立重做（能算数的还数值核对）后才收。 */
export { default as TEACHING_CARDS } from "../data/teaching-cards.json" with { type: "json" };
export { default as TEACHING_CARDS_408 } from "../data/teaching-cards-408.json" with {
  type: "json",
};
export { default as TEACHING_DRILLS } from "../data/teaching-drills.json" with { type: "json" };
export { default as TEACHING_DRILLS_408 } from "../data/teaching-drills-408.json" with {
  type: "json",
};
export type {
  ConceptContrast408,
  MathCalculation,
  MathFormula,
  MathMotherQuestion,
} from "./specialty.ts";
