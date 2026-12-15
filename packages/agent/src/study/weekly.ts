import type { DatabaseSync } from "node:sqlite";
import { localDay } from "@vesper/core";
import {
  answerTiers,
  correctChoiceOf,
  createSet,
  type ExamQuestion,
  resumeSet,
} from "./practice.ts";
import { atomic, dayOffset, midnight, monday } from "./study-days.ts";
import { practiceOf } from "./today.ts";
import { evidence, knowledge, planPoints, textPoints } from "./weekly-scope.ts";

export { type Adjustment, applyAdjustments, weeklyReview } from "./weekly-review.ts";
export { planTextsFor, scopeOf } from "./weekly-scope.ts";
export { submitWords, weeklyWords } from "./weekly-words.ts";

/** 哪天开始有周测的：在那之前的周日没有小测可补 */
export const WEEKLY_SINCE_KEY = "weekly.since";

export function weekStartFor(sqlite: DatabaseSync, now = new Date()) {
  const start = monday(now);
  if (now.getDay() !== 1) return start;
  const last = dayOffset(start, -7);
  const since = sqlite.prepare("SELECT value FROM settings WHERE key=?").get(WEEKLY_SINCE_KEY);
  if (since && String(JSON.parse(String(since.value))) > dayOffset(start, -1)) return start;
  return weeklySet(sqlite, last)?.status === "submitted" ? start : last;
}

export function weeklySet(sqlite: DatabaseSync, start: string) {
  return sqlite
    .prepare(
      `SELECT s.id,s.status FROM practice_sets s JOIN weekly_reviews w ON s.id=w.set_id WHERE w.week_start=?`,
    )
    .get(start) as { id: string; status: "doing" | "submitted" | "abandoned" } | undefined;
}

type Candidate = {
  id: string;
  subject: string;
  type: string;
  level: number;
  tier: number;
  /** 近年真题留给成套模考，小测、出口题最后才用 */
  reserved: boolean;
  points: string[];
  patterns: string[];
};

function pool(sqlite: DatabaseSync, now: number, weekly = false) {
  const tier = answerTiers(sqlite, now);
  const rows = sqlite
    .prepare(`SELECT q.id,q.subject,q.type,q.answer,q.analysis,q.options,q.material_id,q.year,d.level, length(m.body)>0 has_body
    FROM questions q LEFT JOIN question_difficulty d ON d.question_id=q.id LEFT JOIN materials m ON m.id=q.material_id
    WHERE q.source IN ('真题','习题') AND ((q.subject='数学' AND q.type IN ('单选','填空'))
      OR (q.subject='408' AND q.type='单选') OR (q.subject='英语' AND q.type IN ('阅读','单选','完形','新题型')))
      ORDER BY q.material_ord,cast(q.number as integer),q.rowid`)
    .all() as unknown as {
    id: string;
    subject: string;
    type: string;
    answer: string | null;
    analysis: string | null;
    options: string | null;
    material_id: string | null;
    year: number | null;
    level: number | null;
    has_body: number;
  }[];
  const groups = new Map<string, { ids: string[]; old: boolean; fresh: boolean; valid: boolean }>();
  const candidates: Candidate[] = [];
  for (const q of rows) {
    const options = JSON.parse(q.options ?? "null") as ExamQuestion["options"];
    const valid =
      !!q.answer?.trim() &&
      (q.type === "填空" || (!!options?.length && correctChoiceOf({ ...q, options }).length === 1));
    const t = tier(q.id);
    if (q.subject === "英语" && q.type === "阅读" && q.material_id && q.has_body) {
      const g = groups.get(q.material_id) ?? {
        ids: [] as string[],
        old: q.year != null && q.year < 2018,
        fresh: true,
        valid: true,
      };
      g.ids.push(q.id);
      g.fresh &&= t === 0;
      g.valid &&= valid && t !== 3;
      groups.set(q.material_id, g);
    }
    if (
      !valid ||
      (weekly && (t === 3 || q.subject === "英语" || !q.level || q.level > 4 || q.level < 1))
    )
      continue;
    candidates.push({
      id: q.id,
      subject: q.subject,
      type: q.type,
      tier: t,
      level: q.level ?? 6,
      reserved: (q.year ?? 0) >= 2020,
      points: [],
      patterns: [],
    });
  }
  const labels = knowledge(
    sqlite,
    candidates.map((q) => q.id),
  );
  for (const q of candidates) {
    const k = labels.get(q.id);
    if (k) {
      q.points = [...k.points];
      q.patterns = k.patterns;
    }
  }
  const reading =
    [...groups.values()]
      .filter((g) => g.valid)
      .sort((a, b) => Number(b.fresh) - Number(a.fresh) || Number(b.old) - Number(a.old))[0]?.ids ??
    [];
  return { candidates, reading };
}

function subjectQuiz(
  candidates: Candidate[],
  subject: string,
  current: Set<string>,
  past: Set<string>,
  learned: Set<string>,
  wrong: ReturnType<typeof evidence>["answers"],
) {
  if (![...current].some((p) => p.startsWith(`${subject}/`))) return [];
  const math = subject === "数学";
  const total = math ? 8 : 5,
    reserve = math ? 2 : 1;
  const excluded = new Set(wrong.map((a) => a.id));
  const patterns = new Set(wrong.flatMap((a) => a.patterns)),
    missed = new Set(wrong.flatMap((a) => [...a.points]));
  // 带没学过内容的题（「行列式」题里可能还带着特征值）和留给模考的近年真题放最后用
  const last = new Map(
    candidates.map((q) => [
      q.id,
      2 * Number(!q.points.every((p) => learned.has(p))) + Number(q.reserved),
    ]),
  );
  const list = candidates
    .filter((q) => q.subject === subject && !excluded.has(q.id) && q.points.length)
    .map((q) => ({ q, r: Math.random() }))
    .sort(
      (a, b) =>
        Number(a.q.level === 4) - Number(b.q.level === 4) || a.q.tier - b.q.tier || a.r - b.r,
    )
    .map((x) => x.q);
  const selected = new Set<string>(),
    counts = new Map<string, number>();
  const chapterOf = (p: string) => p.slice(0, p.lastIndexOf("/"));
  // 章之间先均分，章里的考点再轮着来：考点多的章不会把名额占满
  function take(n: number, within: Set<string>, match?: (q: Candidate) => boolean) {
    for (; n > 0; n--) {
      let best: { q: Candidate; chapter: string; cost: number } | undefined;
      for (const q of list) {
        if (selected.has(q.id) || (match && !match(q))) continue;
        const hit = q.points.find((p) => within.has(p)) ?? (match ? q.points[0] : undefined);
        const used = Math.max(...q.points.map((p) => counts.get(p) ?? 0));
        if (!hit || used >= 3) continue;
        const chapter = chapterOf(hit);
        const cost = (counts.get(chapter) ?? 0) * 100 + (last.get(q.id) ?? 0) * 10 + used;
        if (!best || cost < best.cost) best = { q, chapter, cost };
      }
      if (!best) break;
      selected.add(best.q.id);
      for (const p of [best.chapter, ...best.q.points]) counts.set(p, (counts.get(p) ?? 0) + 1);
    }
    return n;
  }
  // 先留出同考法和旧知识，避免本周题抢走唯一能换题的候选。
  const left = take(reserve, current, (q) => q.patterns.some((p) => patterns.has(p)));
  const missing = take(left, missed);
  take(reserve + missing, past);
  take(total - selected.size, current);
  return [...selected];
}

/** 预估和开卷共用选题过程。查看今日页不建立试卷。 */
function weeklyPaper(sqlite: DatabaseSync, week: string, now: Date, planTexts: string[]) {
  const at = now.getTime(),
    day = localDay(now);
  const scope = planPoints(planTexts);
  const recent = evidence(
    sqlite,
    midnight(week),
    Math.min(at + 1, midnight(dayOffset(week, 7))),
    week,
  );
  const current = scope.quiz.size ? scope.quiz : new Set([...scope.planned, ...recent.points]);
  const past = evidence(sqlite, midnight(dayOffset(day, -28)), midnight(dayOffset(day, -6))).points;
  const learned = new Set([...current, ...past, ...evidence(sqlite, 0, at + 1).points]);
  const { candidates, reading } = pool(sqlite, at, true);
  const pick = (subject: string) =>
    subjectQuiz(
      candidates,
      subject,
      current,
      past,
      learned,
      recent.answers.filter(
        (a) =>
          a.subject === subject &&
          a.result !== "correct" &&
          a.result !== "hinted" &&
          [...a.points].some((p) => current.has(p)),
      ),
    );
  const math = pick("数学"),
    cs = pick("408");
  return {
    minutes: Math.round(math.length * 5 + cs.length * 1.5 + (reading.length ? 18 : 0)),
    ids: [...math, ...cs, ...reading],
    points: [...new Set([...scope.planned, ...scope.quiz])],
  };
}

export function weeklyMinutes(sqlite: DatabaseSync, week: string, now: Date, planTexts: string[]) {
  return weeklyPaper(sqlite, week, now, planTexts).minutes;
}

export function createWeekly(
  sqlite: DatabaseSync,
  {
    planTexts,
    now = new Date(),
    planVersion,
  }: { planTexts: string[]; now?: Date; planVersion?: string | null },
) {
  return atomic(sqlite, () => {
    const week = weekStartFor(sqlite, now);
    const prev = weeklySet(sqlite, week);
    if (prev) {
      if (prev.status === "submitted") throw new Error("这周的小测已经交卷了");
      if (prev.status === "abandoned") resumeSet(sqlite, prev.id);
      return prev.id;
    }
    const at = now.getTime();
    const { minutes, ids, points } = weeklyPaper(sqlite, week, now, planTexts);
    const id = createSet(
      sqlite,
      {
        mode: "weekly",
        title: "周日小测",
        subject: "综合",
        minutes,
        ids,
        rule: {
          weekStart: week,
          planVersion,
          points,
        },
      },
      at,
    );
    sqlite
      .prepare("INSERT INTO weekly_reviews(week_start,set_id,created_at) VALUES (?,?,?)")
      .run(week, id, at);
    return id;
  });
}

export function createCheck(
  sqlite: DatabaseSync,
  {
    text,
    subject,
    logId,
    fallback = [],
    now = new Date(),
  }: {
    text: string;
    subject: string;
    logId: string;
    /** 文字里认不出考点时（当天这科没安排任务），用本周计划的范围 */
    fallback?: string[];
    now?: Date;
  },
) {
  return atomic(sqlite, () => {
    const log = sqlite
      .prepare("SELECT status,set_id,subject FROM study_logs WHERE id=?")
      .get(logId);
    if (!log || log.subject !== subject || log.status === "running")
      throw new Error("没有对应的已结束计时");
    if (!["数学", "408", "英语"].includes(subject)) return null;
    if (log.set_id) return String(log.set_id);
    let scope = textPoints(text, subject);
    if (!scope.size)
      scope = new Set([...planPoints(fallback).planned].filter((p) => p.startsWith(`${subject}/`)));
    const types = practiceOf(subject, text)?.types ?? [];
    const ids = pool(sqlite, now.getTime())
      .candidates.filter(
        (q) =>
          q.subject === subject &&
          (subject === "英语" ? types.includes(q.type) : q.points.some((p) => scope.has(p))),
      )
      .sort(
        (a, b) =>
          Number(!a.points.every((p) => scope.has(p))) -
            Number(!b.points.every((p) => scope.has(p))) ||
          Number(a.reserved) - Number(b.reserved) ||
          Number(a.level > 2) - Number(b.level > 2) ||
          a.tier - b.tier ||
          a.level - b.level,
      )
      .slice(0, 2)
      .map((q) => q.id);
    if (ids.length !== 2) return null;
    const id = createSet(
      sqlite,
      { mode: "check", subject, title: "确认题", minutes: 0, ids },
      now.getTime(),
    );
    sqlite.prepare("UPDATE study_logs SET set_id=? WHERE id=?").run(id, logId);
    return id;
  });
}

export function createKickoff(
  sqlite: DatabaseSync,
  { text = "", now = new Date() }: { text?: string; now?: Date } = {},
) {
  const planned = planPoints(text.split("\n"));
  const points = new Set([...planned.planned, ...planned.quiz]);
  const list = pool(sqlite, now.getTime()).candidates.sort(
    (a, b) => Number(a.reserved) - Number(b.reserved) || a.level - b.level || a.tier - b.tier,
  );
  const english = practiceOf("英语", text)?.types ?? [];
  let q = list.find((q) =>
    q.subject === "英语" ? english.includes(q.type) : q.points.some((p) => points.has(p)),
  );
  if (!q) {
    const recent = evidence(sqlite, 0, now.getTime() + 1).answers.reverse();
    for (const a of recent) {
      if (a.result === "correct" || a.result === "hinted") continue;
      q = list.find((q) => q.points.some((p) => a.points.has(p)));
      if (q) break;
    }
  }
  q ??= list[0];
  if (!q) throw new Error("没有合适的热身题");
  return createSet(
    sqlite,
    { mode: "kickoff", subject: q.subject, title: "热身一题", minutes: 10, ids: [q.id] },
    now.getTime(),
  );
}
