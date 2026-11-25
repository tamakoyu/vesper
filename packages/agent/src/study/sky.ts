/**
 * 拾星页要的、计分引擎之外的两样（移植自插件 score.cjs 的 questionsOf 和 coverageList）：
 * 某个考点的真题（没做过的、主考的、近年的排前面），和考点下每个细知识点的掌握状态。
 */
import type { DatabaseSync } from "node:sqlite";
import {
  type AnswerResult,
  createScoreEngine,
  OUTLINE_ITEMS_OF_POINT,
  POINT_BY_ID,
  POINTS_BY_LEAF,
  RESULT_Q,
} from "@vesper/core";
import { loadScoreInputs } from "@vesper/db";

export function leafQuestions(sqlite: DatabaseSync, leafId: string, limit = 10, now = Date.now()) {
  const engine = createScoreEngine(loadScoreInputs(sqlite), { now: () => now });
  const f = engine.frame();
  const last = new Map<string, { n: number; result: AnswerResult }>();
  for (const r of sqlite
    .prepare("SELECT question_id q, result FROM answer_events ORDER BY at")
    .all() as { q: string; result: AnswerResult }[]) {
    const x = last.get(r.q);
    last.set(r.q, { n: (x?.n ?? 0) + 1, result: r.result });
  }
  const hits: {
    id: string;
    paper: string | null;
    number: string | null;
    type: string;
    score: number | null;
    year: number;
    w: number;
    d: number;
    done: number;
    lastCorrect: boolean | null;
  }[] = [];
  for (const q of f.qMap.values()) {
    if (q.source !== "真题") continue;
    const m = f.mapQ(q).find((h) => h.id === leafId);
    if (!m) continue;
    const ev = last.get(q.id);
    hits.push({
      id: q.id,
      paper: q.paper,
      number: q.number,
      type: q.type,
      score: q.score,
      year: q.year ?? 0,
      w: m.w,
      d: engine.qDiff(q),
      done: ev?.n ?? 0,
      lastCorrect: ev
        ? ev.result === "correct" || ev.result === "hinted"
          ? true
          : ev.result === "wrong" || ev.result === "careless"
            ? false
            : null
        : null,
    });
  }
  hits.sort((a, b) => (a.done ? 1 : 0) - (b.done ? 1 : 0) || b.w - a.w || b.year - a.year);
  return {
    total: hits.length,
    done: hits.filter((h) => h.done).length,
    items: hits.slice(0, limit),
  };
}

/** 会话里记的题目是整段题干：去掉公式，只留开头一句 */
const short = (t: string) => {
  const x = t
    .replace(/\$\$[\s\S]*?\$\$/g, "…")
    .replace(/\$[^$]*\$/g, "…")
    .replace(/\s+/g, " ")
    .trim();
  return x.length > 28 ? `${x.slice(0, 28)}…` : x;
};

const COV_STATUS: Record<string, string> = {
  taught: "已讲待测",
  practiced: "部分做对",
};
const covStatus = (q: number, hinted: boolean) =>
  q >= 1 ? (hinted ? "提示后做对" : "独立做对") : q > 0 ? "部分做对" : "答错待复测";

/** 考点下每个细知识点最近的状态：会话里记的（讲过）和作答推出来的合在一起，按时间取最新 */
export function leafCoverage(sqlite: DatabaseSync, leafIds: string[], now = Date.now()) {
  const engine = createScoreEngine(loadScoreInputs(sqlite), { now: () => now });
  const f = engine.frame();
  const freq = engine.pointFreq();
  const events: { pointId: string; status: string; at: number; question: string }[] = [];
  for (const r of sqlite
    .prepare(
      `SELECT c.point_id, c.status, c.at, c.question FROM coverage c WHERE c.status != 'skipped'`,
    )
    .all() as { point_id: string; status: string; at: number; question: string | null }[])
    events.push({
      pointId: r.point_id,
      status: COV_STATUS[r.status] ?? r.status,
      at: Number(r.at),
      question: short(r.question ?? ""),
    });
  const qs = sqlite.prepare(
    `SELECT e.question_id q, e.result, e.score, e.max_score, e.at, e.point_ids, q.subject, q.paper, q.number, q.book
       FROM answer_events e JOIN questions q ON q.id = e.question_id WHERE q.subject IN ('数学','408')`,
  );
  for (const e of qs.all() as Record<string, unknown>[]) {
    const quality =
      e.score != null && e.max_score
        ? Math.max(0, Math.min(1, Number(e.score) / Number(e.max_score)))
        : RESULT_Q[e.result as AnswerResult];
    const subject = String(e.subject);
    const own = (JSON.parse(String(e.point_ids ?? "null")) as string[] | null)?.filter(
      (id) => POINT_BY_ID.get(id)?.subject === subject,
    );
    const tested = own?.length ? own : (f.knowledge.get(String(e.q))?.tested ?? []);
    const where = e.paper ?? e.book;
    for (const pointId of tested)
      events.push({
        pointId,
        status: covStatus(quality, e.result === "hinted"),
        at: Number(e.at),
        question: where ? `${where} 第${e.number ?? "?"}题` : "会话里的题",
      });
  }
  events.sort((a, b) => a.at - b.at);
  const latest = new Map<string, (typeof events)[number]>();
  const tests = new Map<string, number>();
  for (const e of events) {
    const prev = latest.get(e.pointId);
    if (e.status !== "已讲待测") tests.set(e.pointId, (tests.get(e.pointId) ?? 0) + 1);
    if (e.status !== "已讲待测" || !prev) latest.set(e.pointId, e);
  }
  return leafIds.flatMap((leaf) =>
    (POINTS_BY_LEAF.get(leaf) ?? []).map((p) => {
      const l = latest.get(p.id);
      return {
        id: p.id,
        name: p.name,
        leaf,
        status: l?.status ?? "未测",
        at: l?.at ?? null,
        question: l?.question ?? null,
        tests: tests.get(p.id) ?? 0,
        recent: freq.get(p.id) ?? 0,
        outline: (OUTLINE_ITEMS_OF_POINT.get(p.id) ?? []).map((i) => i.item),
        extension: !OUTLINE_ITEMS_OF_POINT.has(p.id),
        pending: p.name.includes("待核"),
      };
    }),
  );
}
