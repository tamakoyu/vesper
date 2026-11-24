/** 只读核查正式题库。--details 输出待复核题号与目录缺口，便于筛选试标样本。 */
import { DatabaseSync } from "node:sqlite";
import { gapReview, POINTS, teachingUse, topicScope } from "@vesper/core";
import { questionCounts, readQuestionKnowledge } from "@vesper/db";
import { parseArgs } from "./args.ts";

const args = parseArgs(process.argv.slice(2));
if (typeof args.db !== "string") throw new Error("需要 --db <vesper.db>");
const topic = typeof args.topic === "string" ? args.topic : undefined;
const topicIds = topic ? new Set(topicScope("数学", topic).points.map((p) => p.id)) : undefined;
if (topicIds && !topicIds.size) throw new Error(`没有名为「${topic}」的专题`);
const sqlite = new DatabaseSync(args.db, { readOnly: true });
try {
  const bank = readQuestionKnowledge(sqlite);
  for (const subject of new Set([...bank.map((q) => q.subject), ...POINTS.map((p) => p.subject)])) {
    if (topicIds && subject !== "数学") continue;
    const items = bank.filter((q) => q.subject === subject);
    const points = POINTS.filter((p) => p.subject === subject && (!topicIds || topicIds.has(p.id)));
    const counts = questionCounts(items);
    if (!points.length) {
      console.log(
        JSON.stringify({
          科目: subject,
          题数: items.length,
          目录细点: 0,
          说明: "该科目沿用分值框架，未接入细点覆盖核查",
        }),
      );
      continue;
    }
    const pending = items.filter((q) => q.needsReview || q.status === "待核对");
    const missingTeaching = items.filter((q) => !q.teaching);
    const missing = points.filter((p) => !counts.tested.has(p.id));
    const teaching = new Map(points.map((p) => [p.id, teachingUse(p.id)]));
    const reachable = (id: string) => !!teaching.get(id)?.roles.length;
    const drilled = (id: string) => !!teaching.get(id)?.drills.length;
    console.log(
      JSON.stringify({
        科目: subject,
        ...(topic ? { 专题: topic } : {}),
        题数: items.length,
        目录细点: points.length,
        主考覆盖: points.filter((p) => counts.tested.has(p.id)).length,
        方法覆盖: points.filter((p) => counts.methods.has(p.id)).length,
        只有方法题: missing.filter((p) => counts.methods.has(p.id)).length,
        主考和方法均缺: missing.filter((p) => !counts.methods.has(p.id)).length,
        教学草稿涉及细点: points.filter((p) => reachable(p.id)).length,
        有单步诊断细点: points.filter((p) => drilled(p.id)).length,
        缺主考且无教学或诊断: missing.filter(
          (p) => !counts.methods.has(p.id) && !reachable(p.id) && !drilled(p.id),
        ).length,
        已核查缺口: missing.filter((p) => gapReview(p.id)).length,
        已核对: items.filter((q) => q.status === "已核对").length,
        重标: items.filter((q) => q.status === "重标").length,
        AI归类: items.filter((q) => q.status === "AI归类").length,
        无可归类: items.filter((q) => q.status === "无可归类").length,
        待核对: items.filter((q) => q.status === "待核对").length,
        有按小问教学标注: items.length - missingTeaching.length,
        待补教学标注: missingTeaching.length,
        来源冲突: items.filter((q) => q.needsReview && !q.parts.some((x) => x.status === "需复核"))
          .length,
        重标需复核: items.filter((q) => q.parts.some((x) => x.status === "需复核")).length,
        ...(args.details
          ? {
              逐点覆盖: points.map((p) => ({
                id: p.id,
                主考题: counts.tested.get(p.id) ?? 0,
                方法题: counts.methods.get(p.id) ?? 0,
              })),
              待补教学标注题号: missingTeaching.map((q) => q.id),
              缺主考题: missing.map((p) => p.id),
              缺口核查: missing.map((p) => {
                const use = teaching.get(p.id);
                const review = gapReview(p.id);
                return {
                  id: p.id,
                  方法题: counts.methods.get(p.id) ?? 0,
                  教学角色: use?.roles ?? [],
                  诊断题: use?.drills.map((d) => d.id) ?? [],
                  ...(review
                    ? {
                        结论: review.verdict,
                        依据题: review.candidates.map((c) => c.ref),
                        处置: review.action,
                      }
                    : { 结论: "未核查" }),
                };
              }),
              待核记录: pending.map((q) => ({
                id: q.id,
                paper: q.paper,
                number: q.number,
                status: q.status,
                conflict: q.needsReview,
              })),
            }
          : {}),
      }),
    );
  }
} finally {
  sqlite.close();
}
