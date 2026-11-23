/**
 * 题库完成情况（移植自插件 progress.cjs 的 overview）：按试卷列出每道真题做过几次、最近一次对错、是否在错题本里。
 * 题库页的格子图用它。
 */
import type { BankEvent, BankQuestion } from "./score/types.ts";

export interface ProgressQuestion extends BankQuestion {
  hasAnswer: boolean;
}

export interface PaperProgress {
  paper: string;
  year: number | null;
  questions: {
    id: string;
    number: string | null;
    type: string;
    score: number | null;
    topics: string[];
    hasAnswer: boolean;
    /** 做过几次 */
    count: number;
    /** 错题本里还没归档 */
    mistake: boolean;
    last: {
      correct: boolean | null;
      score: number | null;
      max: number | null;
      at: number;
      source: string;
    } | null;
    sources: string[];
  }[];
}

export function paperProgress(
  subject: string,
  bank: readonly ProgressQuestion[],
  events: ReadonlyMap<string, readonly BankEvent[]>,
  openMistakes: ReadonlySet<string>,
): { subject: string; papers: PaperProgress[]; types: string[] } {
  const papers = new Map<string, PaperProgress>();
  for (const q of bank) {
    if (q.subject !== subject || q.source !== "真题" || !q.paper) continue;
    const p = papers.get(q.paper) ?? { paper: q.paper, year: q.year, questions: [] };
    papers.set(q.paper, p);
    const ev = events.get(q.id) ?? [];
    const last = ev[ev.length - 1] ?? null;
    p.questions.push({
      id: q.id,
      number: q.number,
      type: q.type,
      score: q.score,
      topics: q.topics,
      hasAnswer: q.hasAnswer,
      count: ev.length,
      mistake: openMistakes.has(q.id),
      last: last
        ? {
            correct: last.correct,
            score: last.score,
            max: last.max,
            at: last.at,
            source: last.source,
          }
        : null,
      sources: [...new Set(ev.map((e) => e.source))],
    });
  }
  const list = [...papers.values()].sort((a, b) => (b.year || 0) - (a.year || 0));
  const types = [...new Set(list.flatMap((p) => p.questions.map((q) => q.type)))];
  return { subject, papers: list, types };
}
