import type { DatabaseSync } from "node:sqlite";
import { localDay, newId } from "@vesper/core";
import { abandonSet } from "./practice.ts";
import { atomic, dayDistance, dayOffset, midnight } from "./study-days.ts";
import { createCheck } from "./weekly.ts";
import { scopeOf } from "./weekly-scope.ts";

export interface TimeItem {
  name: string;
  minutes: number;
}

const ITEMS_KEY = "study.timeItems";
const defaults: TimeItem[] = [
  { name: "数学", minutes: 90 },
  { name: "408", minutes: 60 },
  { name: "英语", minutes: 30 },
];

function validateItems(value: unknown): TimeItem[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 8)
    throw new Error("专注项目要有 1–8 项");
  const names = new Set<string>();
  return value.map((item, i) => {
    const name = typeof item?.name === "string" ? item.name.trim() : "";
    if (!name || [...name].length > 8) throw new Error(`第 ${i + 1} 项的名字需要 1–8 个字`);
    if (names.has(name)) throw new Error(`第 ${i + 1} 项的名字重复`);
    names.add(name);
    const minutes = item.minutes;
    if (!Number.isInteger(minutes) || minutes < 0 || minutes > 600)
      throw new Error(`第 ${i + 1} 项的分钟数应为 0–600 的整数`);
    return { name, minutes };
  });
}

export function timeItems(sqlite: DatabaseSync): TimeItem[] {
  const read = sqlite.prepare("SELECT value FROM settings WHERE key=?");
  const row = read.get(ITEMS_KEY);
  if (row) return validateItems(JSON.parse(String(row.value)));

  // 按原界面顺序迁移（对象枚举会把数字键 408 提到最前面）。旧版上限为 1440。
  const old = JSON.parse(String(read.get("study.targets")?.value ?? "{}"));
  const items = defaults.map(({ name, minutes }) => {
    const saved = old?.[name];
    return { name, minutes: Number.isInteger(saved) ? Math.max(0, Math.min(saved, 600)) : minutes };
  });
  const result = sqlite
    .prepare("INSERT INTO settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO NOTHING")
    .run(ITEMS_KEY, JSON.stringify(items), Date.now());
  return result.changes ? items : validateItems(JSON.parse(String(read.get(ITEMS_KEY)?.value)));
}

export function saveTimeItems(sqlite: DatabaseSync, value: unknown, expected?: unknown) {
  const items = validateItems(value);
  return atomic(sqlite, () => {
    if (
      expected !== undefined &&
      JSON.stringify(validateItems(expected)) !== JSON.stringify(timeItems(sqlite))
    )
      throw new Error("专注项目被别处改过了，请再核对一下");
    const running = sqlite.prepare("SELECT subject FROM study_logs WHERE status='running'").get();
    if (running && !items.some((item) => item.name === running.subject))
      throw new Error(`请先停止「${running.subject}」计时`);
    sqlite
      .prepare(`INSERT INTO settings(key,value,updated_at) VALUES(?,?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`)
      .run(ITEMS_KEY, JSON.stringify(items), Date.now());
    return items;
  });
}

type Seconds = { verified: number; unverified: number };
type Segment = { start: number; end: number; seconds: number };

/** 在本地午夜切段。用累计秒数的差分，跨天、跨科及分别查两天的总秒数保持一致。 */
function split(
  { start, end, seconds }: Segment,
  lo: number,
  hi: number,
  add: (day: string, seconds: number) => void,
) {
  if (!(seconds > 0) || end < lo || start >= hi) return;
  if (end <= start) {
    if (end >= lo && end < hi) add(localDay(new Date(end)), seconds);
    return;
  }
  const cumulative = (t: number) => Math.round((seconds * (t - start)) / (end - start));
  let t = Math.max(start, lo);
  while (t < end && t < hi) {
    const day = localDay(new Date(t));
    const next = Math.min(end, midnight(dayOffset(day, 1)));
    const n = cumulative(next) - cumulative(t);
    if (n > 0) add(day, n);
    t = next;
  }
}

export function cappedElapsed(elapsed: number, minutes: number, count: number) {
  return Math.max(0, Math.min(Math.round(elapsed) || 0, minutes > 0 ? minutes * 120 : count * 900));
}

export function effortBetween(sqlite: DatabaseSync, from: string, to: string) {
  const lo = midnight(from),
    hi = midnight(dayOffset(to, 1));
  const days: Record<string, Record<string, Seconds>> = {};
  const add = (day: string, subject: string, verified: boolean, seconds: number) => {
    if (!(seconds > 0)) return;
    days[day] ??= Object.create(null);
    const subjects = days[day] as Record<string, Seconds>;
    const target = subjects[subject || "其他"] ?? { verified: 0, unverified: 0 };
    subjects[subject || "其他"] = target;
    target[verified ? "verified" : "unverified"] += seconds;
  };
  const answered = new Set(
    sqlite
      .prepare(`SELECT a.at,coalesce(s.parent_id,s.id) root FROM answer_events a
    JOIN sessions s ON s.id=a.session_id WHERE a.at>=? AND a.at<?`)
      .all(lo, hi)
      .map((r) => `${r.root}|${localDay(new Date(Number(r.at)))}`),
  );
  for (const r of sqlite
    .prepare(`SELECT t.started_at start,t.ended_at end,t.seconds,coalesce(s.parent_id,s.id) root,
    CASE WHEN s.parent_id IS NULL THEN s.subject ELSE p.subject END subject FROM study_time t
    JOIN sessions s ON s.id=t.session_id LEFT JOIN sessions p ON p.id=s.parent_id WHERE t.ended_at>=? AND t.started_at<?`)
    .all(lo, hi))
    split(r as Segment, lo, hi, (day, n) =>
      add(day, String(r.subject ?? ""), answered.has(`${r.root}|${day}`), n),
    );

  for (const r of sqlite
    .prepare(`SELECT started_at start,ended_at end,seconds,subject,status FROM study_logs
    WHERE status!='running' AND ended_at>=? AND started_at<?`)
    .all(lo, hi))
    split({ ...(r as Segment), seconds: Math.min(7200, Number(r.seconds)) }, lo, hi, (day, n) =>
      add(day, String(r.subject), r.status === "verified", n),
    );

  // 错题重做单独记在 activity，重做作答没有套题。旧库若有 redo 套题不重复累计。
  for (const r of sqlite
    .prepare(
      `SELECT at,subject,minutes FROM activity WHERE kind='redo' AND at>=? AND at-minutes*60000<?`,
    )
    .all(lo, hi)) {
    const end = Number(r.at),
      seconds = Math.round(Number(r.minutes) * 60);
    split({ start: end - seconds * 1000, end, seconds }, lo, hi, (day, n) =>
      add(day, String(r.subject), true, n),
    );
  }
  for (const r of sqlite
    .prepare(`SELECT s.started_at,s.submitted_at,s.minutes,json_extract(s.result,'$.elapsedSec') elapsed,
    json_group_array(q.subject) subjects FROM practice_sets s JOIN practice_set_items i ON s.id=i.set_id JOIN questions q ON i.question_id=q.id
    WHERE s.status='submitted' AND s.submitted_at>=? AND s.started_at<?
    AND NOT (s.mode='redo' AND EXISTS (SELECT 1 FROM activity a WHERE a.kind='redo' AND a.at=s.submitted_at AND a.subject=s.subject))
    GROUP BY s.id`)
    .all(lo, hi)) {
    const subjects = JSON.parse(String(r.subjects)) as string[];
    const seconds = cappedElapsed(Number(r.elapsed), Number(r.minutes), subjects.length);
    const counts = new Map<string, number>();
    for (const subject of subjects) counts.set(subject, (counts.get(subject) ?? 0) + 1);
    split(
      { start: Number(r.started_at), end: Number(r.submitted_at), seconds },
      lo,
      hi,
      (day, n) => {
        let k = 0;
        const share = (i: number) => Math.round((n * i) / subjects.length);
        for (const [subject, count] of counts) {
          add(day, subject, true, share(k + count) - share(k));
          k += count;
        }
      },
    );
  }
  for (const r of sqlite
    .prepare("SELECT date,seconds FROM momo_days WHERE date BETWEEN ? AND ?")
    .all(from, to))
    add(String(r.date), "英语", true, Number(r.seconds));
  return days;
}

/** 按日历日算间隔。没有学习记录的新用户不自动进入保底日。 */
export function quietDays(sqlite: DatabaseSync, now = new Date()) {
  const last = sqlite
    .prepare(`SELECT max(t) t FROM (
    SELECT at t FROM answer_events UNION ALL SELECT ended_at FROM study_time WHERE seconds>0
    UNION ALL SELECT coalesce(ended_at,?) FROM study_logs WHERE seconds>0 OR status='running'
    UNION ALL SELECT at FROM activity WHERE minutes>0 AND kind!='momo'
    UNION ALL SELECT submitted_at FROM practice_sets WHERE status='submitted' AND json_extract(result,'$.elapsedSec')>0
  ) WHERE t<=?`)
    .get(now.getTime(), now.getTime())?.t;
  return last == null ? 0 : dayDistance(localDay(new Date(Number(last))), localDay(now));
}

export function startStudyLog(
  sqlite: DatabaseSync,
  subject: string,
  label: string,
  now = new Date(),
) {
  return atomic(sqlite, () => {
    if (!timeItems(sqlite).some((item) => item.name === subject))
      throw new Error("请选择现有的专注项目");
    const id = newId(now.getTime());
    const scope = scopeOf(label, subject);
    const inserted = sqlite
      .prepare(`INSERT INTO study_logs(id,subject,label,point,started_at,status) VALUES(?,?,?,?,?,'running')
    ON CONFLICT(status) WHERE status='running' DO NOTHING`)
      .run(id, subject, label, scope.points[0] ?? scope.chapters[0] ?? null, now.getTime());
    if (!inserted.changes) throw new Error("已有进行中的计时");
    return id;
  });
}

export function finishStudyLog(
  sqlite: DatabaseSync,
  id: string,
  check: boolean,
  now = new Date(),
  fallback: string[] = [],
) {
  return atomic(sqlite, () => {
    const log = sqlite
      .prepare(`UPDATE study_logs SET status='unverified',ended_at=?,seconds=max(0,round((?-started_at)/1000.0))
      WHERE id=? AND status='running' RETURNING subject,label`)
      .get(now.getTime(), now.getTime(), id);
    if (!log) throw new Error("计时已结束或不存在");
    return {
      setId: check
        ? createCheck(sqlite, {
            text: String(log.label),
            subject: String(log.subject),
            logId: id,
            fallback,
            now,
          })
        : null,
    };
  });
}

export function deleteStudyLog(sqlite: DatabaseSync, id: string) {
  atomic(sqlite, () => {
    const row = sqlite.prepare("DELETE FROM study_logs WHERE id=? RETURNING set_id").get(id);
    if (!row) throw new Error("找不到这段计时");
    // 保留已交卷的作答和成绩。未交卷的出口题随计时一起退出待办。
    if (row.set_id) abandonSet(sqlite, String(row.set_id));
  });
}

export function todayEffort(sqlite: DatabaseSync, now = new Date()) {
  const date = localDay(now);
  const running =
    sqlite
      .prepare(
        "SELECT id,subject,label,point,started_at startedAt FROM study_logs WHERE status='running'",
      )
      .get() ?? null;
  const pending = sqlite
    .prepare(`SELECT s.id,s.mode,s.subject,l.id logId FROM practice_sets s LEFT JOIN study_logs l ON l.set_id=s.id
    WHERE s.status='doing' AND (s.mode IN ('weekly','kickoff') OR (s.mode='check' AND l.id IS NOT NULL)) ORDER BY s.started_at DESC`)
    .all();
  const subjects = effortBetween(sqlite, date, date)[date];
  return {
    date,
    items: timeItems(sqlite).map((item) => ({
      ...item,
      ...(subjects?.[item.name] ?? { verified: 0, unverified: 0 }),
    })),
    running,
    quietDays: quietDays(sqlite, now),
    checks: pending.filter((s) => s.mode === "check"),
    pending,
  };
}
