/**
 * 会话结算（plan.md 5.1「结算」，交互见 docs/motion.md）：AI 回看整段会话，按计分考点给评估；
 * 学生确认前可以改，每改一次都按真实数据重算一遍拾星（真实数据上一次约 0.15 秒）；确认后写进 settlements。
 *
 * 结算记录的格式沿用插件：每个考点 { leaf, kind, result, q, n, level, note }，计分引擎里
 * 讲解只抬起点，练习按半权重计；逐题记过的题由作答事件单独计分，不在结算里重复算（提示词里讲清楚）。
 * 一个会话只留一份结算：再结算时替换旧的。
 */
import {
  createScoreEngine,
  type FrameLeafInfo,
  newId,
  POINT_BY_ID,
  type ScoreInputs,
  type SettlementItem,
} from "@vesper/core";
import {
  type Database,
  loadScoreInputs,
  messages,
  readQuestionKnowledge,
  runSync,
  sessions,
  settlements,
} from "@vesper/db";
import { desc, eq } from "drizzle-orm";
import { SETTLE_LEVELS, type SettleItem, type SettleLevel, type SettlePreview } from "./types.ts";

/** 评估档 → 掌握程度（和插件一致） */
export const RESULT_Q: Record<SettleLevel, number> = {
  没懂: 0.1,
  勉强: 0.4,
  基本会: 0.75,
  熟练: 1,
};
const SUBJECTS = ["数学", "408", "英语", "政治"];

function frameLeaves(database: Database): FrameLeafInfo[] {
  const inputs = loadScoreInputs(database.sqlite);
  return [...createScoreEngine(inputs).frame().leaves.values()];
}

/** 给模型看的考点目录：一行一个，编号 K1、K2……（只列这次会话的科目；科目不明就全列） */
export function leafCatalog(database: Database, subject: string | null) {
  const subjects = subject && SUBJECTS.includes(subject) ? [subject] : SUBJECTS;
  const leaves = frameLeaves(database).filter((l) => subjects.includes(l.subject));
  const codes = new Map(leaves.map((l, i) => [`K${i + 1}`, l]));
  const text = [...codes]
    .map(([code, l]) => `${code} ${l.subject}·${l.module}·${l.chapter}·${l.name}`)
    .join("\n");
  return { text, codes, leaves };
}

/** 模型给的考点（编号、id 或名字）→ 计分考点；认不出返回 null */
export function resolveLeaf(
  cat: ReturnType<typeof leafCatalog>,
  point: string,
): FrameLeafInfo | null {
  const p = point.trim();
  if (!p) return null;
  const byCode = cat.codes.get(p.toUpperCase().split(/\s/)[0] ?? "");
  if (byCode) return byCode;
  const byId = cat.leaves.find((l) => l.id === p || l.id === p.split("#")[0]);
  if (byId) return byId;
  const exact = cat.leaves.filter((l) => l.name === p);
  if (exact.length === 1) return exact[0] as FrameLeafInfo;
  const loose = cat.leaves.filter((l) => l.name.includes(p) || p.includes(l.name));
  return loose.length === 1 ? (loose[0] as FrameLeafInfo) : null;
}

/**
 * 这次会话里独立做对过计分题的考点（提示后做对、「你来一步」不算）。
 * 做对的题里有没标考点的，就说不准，返回 null。
 */
export function provenLeaves(database: Database, sessionId: string): Set<string> | null {
  const out = new Set<string>();
  for (const { q } of database.sqlite
    .prepare(
      "SELECT DISTINCT question_id AS q FROM answer_events WHERE session_id = ? AND result = 'correct'",
    )
    .all(sessionId) as { q: string }[]) {
    const tested = readQuestionKnowledge(database.sqlite, { questionId: q })[0]?.tested ?? [];
    if (!tested.length) return null;
    for (const p of tested) out.add(POINT_BY_ID.get(p)?.leaf ?? (p.split("#")[0] as string));
  }
  return out;
}

/** 某一行能选的评估档 */
export const levelsOf = (kind: SettleItem["kind"]): readonly SettleLevel[] =>
  kind === "taught" ? SETTLE_LEVELS.slice(0, 3) : SETTLE_LEVELS;

export function toSettlementItems(items: SettleItem[], results: SettleLevel[]): SettlementItem[] {
  return items.map((it, i) => {
    const r = results[i] ?? "勉强";
    return {
      leaf: it.leaf,
      kind: it.kind,
      result: r,
      q: RESULT_Q[r],
      n: it.kind === "practice" ? it.n : 0,
      level: it.level,
      note: it.note,
    };
  });
}

/** 检查学生改过的评估：长度对得上、每一档都在这一行允许的范围里 */
export function checkResults(items: SettleItem[], results: unknown): SettleLevel[] {
  if (!Array.isArray(results) || results.length !== items.length)
    throw new Error("评估和结算表对不上，刷新一下再试");
  return results.map((r, i) => {
    const it = items[i] as SettleItem;
    if (!levelsOf(it.kind).includes(r as SettleLevel))
      throw new Error(`「${it.name}」的评估只能是 ${levelsOf(it.kind).join(" / ")}`);
    return r as SettleLevel;
  });
}

/**
 * 按这份评估确认之后拾星会怎样：现在的总分、替换掉这个会话旧结算之后的总分、每个考点的变化。
 */
export function previewSettlement(
  database: Database,
  session: { id: string; title: string | null },
  items: SettleItem[],
  results: SettleLevel[],
  coversUpTo: number,
  now: number,
): SettlePreview {
  const inputs = loadScoreInputs(database.sqlite);
  const before = createScoreEngine(inputs, { now: () => now });
  const a = before.evaluate(now, { detail: false });
  const next: ScoreInputs = {
    ...inputs,
    settlements: [
      ...inputs.settlements.filter((s) => s.chatId !== session.id),
      {
        id: "preview",
        chatId: session.id,
        at: coversUpTo,
        title: session.title,
        by: "ai",
        v: 3,
        items: toSettlementItems(items, results),
      },
    ],
  };
  const after = createScoreEngine(next, { now: () => now });
  const b = after.evaluate(now, { detail: false });
  const d = after.diff(a, b);
  const byLeaf = new Map(d.items.map((x) => [x.id, x.delta]));
  return {
    before: a.total,
    after: b.total,
    deltas: items.map((it) => byLeaf.get(it.leaf) ?? 0),
  };
}

/** 会话最后一条消息的时间：结算覆盖到这里（之后有新内容就提示再结算） */
export async function lastMessageAt(database: Database, sessionId: string, fallback: number) {
  const r = await database.db
    .select({ at: messages.createdAt })
    .from(messages)
    .where(eq(messages.sessionId, sessionId))
    .orderBy(desc(messages.seq))
    .get();
  return r?.at.getTime() ?? fallback;
}

/** 确认结算：替换这个会话的旧结算，记下结算时间。 */
export function saveSettlement(
  database: Database,
  s: {
    sessionId: string;
    title: string | null;
    subject: string | null;
    items: SettleItem[];
    results: SettleLevel[];
    ai: SettleLevel[];
    summary: string;
    coversUpTo: number;
    now: number;
  },
) {
  const changed = s.results.some((r, i) => r !== s.ai[i]);
  runSync(
    database.sqlite,
    database.db.delete(settlements).where(eq(settlements.sessionId, s.sessionId)),
  );
  runSync(
    database.sqlite,
    database.db.insert(settlements).values({
      id: newId(s.now),
      sessionId: s.sessionId,
      title: s.title,
      subject: s.subject,
      by: changed ? "user" : "ai",
      items: toSettlementItems(s.items, s.results),
      summary: s.summary || null,
      version: 3,
      coversUpTo: new Date(s.coversUpTo),
      settledAt: new Date(s.now),
    }),
  );
  runSync(
    database.sqlite,
    database.db
      .update(sessions)
      .set({ lastSettledAt: new Date(s.now) })
      .where(eq(sessions.id, s.sessionId)),
  );
  return changed;
}
