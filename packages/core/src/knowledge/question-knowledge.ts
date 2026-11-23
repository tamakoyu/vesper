/** 一道题考到的细知识点（移植自插件 question-knowledge.cjs）。 */
import { VERIFIED } from "@vesper/subject-packs";
import type { BankQuestion, PointClassification } from "../score/types.ts";
import { exactPoints, validPointIds } from "./points.ts";

export type KnowledgeStatus = "已核对" | "AI归类" | "无可归类" | "待核对";

export interface QuestionKnowledge {
  tested: string[];
  methods: string[];
  /** 没归类时按原标签找到的候选知识点，只用于检索 */
  suggested?: string[];
  status: KnowledgeStatus;
}

/** 只有真题会按年份 + 题号查逐题核对表。 */
const isExercise = (source: string) =>
  source === "习题" || source === "AI 生成" || source === "自编";

export function questionKnowledge(
  q: Pick<BankQuestion, "id" | "subject" | "source" | "year" | "number" | "topics">,
  classifications: Record<string, PointClassification> = {},
): QuestionKnowledge {
  const verified = !isExercise(q.source) && VERIFIED[`${q.subject}/${q.year}/${q.number}`];
  const ids = (names: readonly string[] | undefined) =>
    exactPoints(q.subject, names).map((p) => p.id);
  if (verified)
    return { tested: ids(verified.tested), methods: ids(verified.methods), status: "已核对" };
  const classified = classifications[q.id];
  const tested = validPointIds(classified?.tested, q.subject);
  if (tested.length) {
    return {
      tested,
      methods: validPointIds(classified?.methods, q.subject).filter((id) => !tested.includes(id)),
      status: "AI归类",
    };
  }
  // AI 看过但判断没有可归的知识点（纯计算练习、超纲题）：不再排进待归类
  if (classified?.empty)
    return { tested: [], methods: [], suggested: ids(q.topics), status: "无可归类" };
  // 原标签只能当检索线索，判断不了确实考到
  return { tested: [], methods: [], suggested: ids(q.topics), status: "待核对" };
}
