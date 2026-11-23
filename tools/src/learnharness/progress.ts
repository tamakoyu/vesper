/**
 * 插件 progress.cjs 的 events()：把快练 / 模考、会话里记录的原题、错题本重做里做过的题汇总到每道题库题上。
 * 迁移时按这个顺序写 answer_events（同一时刻的几条证据，先后顺序会影响能力模型的起点），
 * 校验时用它直接从 JSON 组装计分输入。
 */
import type { LhData } from "./read.ts";
import { ms } from "./read.ts";

const SOURCE_BY_MODE: Record<string, string> = {
  quick: "快练",
  section: "专项",
  full: "模考",
  english: "英语专项",
};

/** 一条题库题作答事件，带上它在原数据里的来处（迁移用）。 */
export interface LegacyBankEvent {
  qid: string;
  at: string;
  correct: boolean | null;
  score: number | null;
  max: number | null;
  source: string;
  chatId?: string | null;
  difficulty?: number | null;
  pointIds?: string[] | undefined;
  hinted?: boolean | undefined;
  errorType?: string | null;
  from:
    | { kind: "attempt"; attemptId: string; mode: string }
    | { kind: "bankLog"; id: string }
    | { kind: "redo"; mistakeId: string; index: number }
    | { kind: "mistake"; mistakeId: string };
}

export function legacyBankEvents(data: Pick<LhData, "attempts" | "bankLog" | "mistakes">) {
  const map = new Map<string, LegacyBankEvent[]>();
  const add = (e: LegacyBankEvent) => {
    const list = map.get(e.qid) ?? [];
    map.set(e.qid, list);
    list.push(e);
  };
  for (const a of data.attempts) {
    if (a.status !== "done" || !a.results) continue;
    for (const [qid, r] of Object.entries(a.results)) {
      const ans = a.answers?.[qid];
      if (!ans || !(ans.choice || ans.text || ans.hasImages)) continue; // 没作答的不算做过
      add({
        qid,
        at: a.finishedAt ?? "",
        correct: r.correct ?? null,
        score: r.score ?? null,
        max: r.max ?? null,
        source: SOURCE_BY_MODE[a.mode] ?? "练习",
        from: { kind: "attempt", attemptId: a.id, mode: a.mode },
      });
    }
  }
  for (const e of data.bankLog)
    add({
      qid: e.qid,
      at: e.at,
      correct: e.correct,
      score: e.score,
      max: e.max,
      source: e.source,
      chatId: e.chatId,
      difficulty: e.difficulty || null,
      pointIds: e.pointIds,
      hinted: e.hinted,
      from: { kind: "bankLog", id: e.id },
    });
  const open = new Set<string>();
  for (const m of data.mistakes) {
    if (!m.bankId) continue;
    m.history.forEach((h, index) => {
      if (h.correct === true || h.correct === false)
        add({
          qid: m.bankId as string,
          at: h.at,
          correct: h.correct,
          score: null,
          max: null,
          source: "错题重做",
          from: { kind: "redo", mistakeId: m.id, index },
        });
    });
    if (!m.archived) open.add(m.bankId);
    // 会话里记了错题但没单独记录作答的，也算做过一次（做错）。
    // 同一次作答已经有记录的（同一会话的 bankLog，或快练 / 模考交卷时顺带进错题本、时间相近）不重复记
    const t = ms(m.createdAt);
    const same = (map.get(m.bankId) ?? []).some(
      (e) =>
        e.source !== "错题重做" &&
        ((m.chatId && e.chatId === m.chatId) || (t && Math.abs(ms(e.at) - t) < 30 * 60000)),
    );
    if (!same)
      add({
        qid: m.bankId,
        at: m.createdAt,
        correct: false,
        score: null,
        max: null,
        source: m.source || "错题本",
        chatId: m.chatId || null,
        errorType: m.errorType || null,
        from: { kind: "mistake", mistakeId: m.id },
      });
  }
  for (const list of map.values()) list.sort((x, y) => (x.at < y.at ? -1 : 1));
  return { map, open };
}
