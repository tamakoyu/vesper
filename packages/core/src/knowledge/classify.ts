/** 自由文本 → 科目（移植自插件 stats.cjs 的 classify）。按关键词长度累计打分，最高的科目胜出。 */
import { SYLLABUS_LEAVES } from "./points.ts";

const EXTRA_KW: Record<string, string[]> = {
  英语: ["英语", "单词", "阅读", "完形", "翻译", "作文", "长难句", "english", "reading", "essay"],
  政治: ["政治", "马原", "毛中特", "史纲", "思修", "形势与政策", "马克思", "唯物", "辩证"],
  数学: ["高数", "线代", "概率", "数学", "极限", "积分", "微分", "导数", "矩阵"],
  408: ["数据结构", "计组", "组成原理", "操作系统", "计算机网络", "c语言", "算法", "链表", "指针"],
};

// 顺序和插件一致（JS 对象里整数键排在前面）：分数相同时先出现的科目胜出
const KEYWORDS: [string, string[]][] = (() => {
  const by: Record<string, string[]> = {
    408: [...(EXTRA_KW["408"] ?? [])],
    数学: [...(EXTRA_KW.数学 ?? [])],
    英语: [...(EXTRA_KW.英语 ?? [])],
    政治: [...(EXTRA_KW.政治 ?? [])],
  };
  for (const l of SYLLABUS_LEAVES) by[l.subject]?.push(...l.kw.filter((k) => k.length >= 2));
  return Object.entries(by);
})();

/** 返回 数学 / 408 / 英语 / 政治，都对不上返回「其他」。 */
export function classifySubject(text: string): string {
  const t = String(text || "").toLowerCase();
  let best = "其他";
  let bestScore = 0;
  for (const [s, kws] of KEYWORDS) {
    let score = 0;
    for (const k of kws) if (t.includes(k.toLowerCase())) score += k.length;
    if (score > bestScore) {
      best = s;
      bestScore = score;
    }
  }
  return best;
}
