import type { DatabaseSync } from "node:sqlite";
import { localDay } from "@vesper/core";
import { effortBetween, targetsFor } from "./effort.ts";
import type { SetResult } from "./practice.ts";
import { atomic, dayOffset, midnight } from "./study-days.ts";
import { evidence, knowledge, pointName } from "./weekly-scope.ts";
import type { WordQuiz } from "./weekly-words.ts";

interface QuizItem {
  id: string;
  number: number;
  subject: string;
  point: string;
  name: string;
}
interface Score {
  correct: number;
  total: number;
  got: number;
  max: number;
  elapsedSec: number;
}
interface Point {
  id: string;
  subject: string;
  name: string;
  status: "solid" | "shaky" | "weak" | "untested";
}
export interface Adjustment {
  id: string;
  text: string;
  reason: string;
  shift?: { subject: string; days: number };
  tasks: { date: string; subject: string; text: string }[];
}

function quizOf(sqlite: DatabaseSync, id: string, result: SetResult) {
  const rows = sqlite
    .prepare(
      `SELECT q.id,q.subject,q.type,i.ord FROM practice_set_items i JOIN questions q ON q.id=i.question_id WHERE i.set_id=? ORDER BY i.ord`,
    )
    .all(id);
  const map = knowledge(
    sqlite,
    rows.map((r) => String(r.id)),
  );
  const subjects: Record<string, Score> = {};
  const overconfident: QuizItem[] = [],
    lucky: QuizItem[] = [],
    wrong: QuizItem[] = [];
  for (const row of rows) {
    const id = String(row.id),
      subject = String(row.subject);
    const it = result.items[id];
    if (!it) continue;
    const score = subjects[subject] ?? { correct: 0, total: 0, got: 0, max: 0, elapsedSec: 0 };
    subjects[subject] = score;
    score.total++;
    score.got += it.score;
    score.max += it.max;
    const ok = it.result === "correct";
    if (ok) score.correct++;
    const point = [...(map.get(id)?.points ?? [])][0] ?? "";
    const item = {
      id,
      number: Number(row.ord) + 1,
      subject,
      point,
      name: pointName(point) || String(row.type),
    };
    const confident = result.answers[id]?.confident;
    if (it.result && !ok) {
      wrong.push(item);
      if (confident === true) overconfident.push(item);
    }
    if (ok && confident === false) lucky.push(item);
  }
  let seen = 0,
    seconds = 0;
  for (const s of Object.values(subjects)) {
    seen += s.total;
    const end = Math.round((result.elapsedSec * seen) / rows.length);
    s.elapsedSec = end - seconds;
    seconds = end;
    s.got = Math.round(s.got * 10) / 10;
  }
  return {
    subjects,
    overconfident,
    lucky,
    wrong,
    elapsedSec: result.elapsedSec,
    got: result.got,
    max: result.total,
  };
}

function summary(sqlite: DatabaseSync, weekStart: string, now: Date) {
  const row = sqlite
    .prepare(
      `SELECT w.words,w.applied,w.applied_at,s.rule,s.id,s.result FROM weekly_reviews w JOIN practice_sets s ON s.id=w.set_id WHERE w.week_start=? AND s.status='submitted'`,
    )
    .get(weekStart);
  if (!row) return null;
  const quiz = quizOf(sqlite, String(row.id), JSON.parse(String(row.result)));
  const end = midnight(dayOffset(weekStart, 7));
  const { answers, points: studied } = evidence(sqlite, midnight(weekStart), end, weekStart);
  const planned = JSON.parse(String(row.rule ?? "{}"))?.points ?? [];
  const points: Point[] = [];
  for (const id of new Set<string>([...studied, ...planned])) {
    const attempts = answers.filter((a) => a.points.has(id));
    const days = new Set(
      attempts.filter((a) => a.result === "correct").map((a) => localDay(new Date(a.at))),
    );
    const status = !attempts.length
      ? "untested"
      : days.size >= 2 && attempts.at(-1)?.result === "correct"
        ? "solid"
        : days.size || attempts.some((a) => a.result === "hinted")
          ? "shaky"
          : "weak";
    points.push({ id, name: pointName(id), subject: id.split("/")[0] ?? "其他", status });
  }
  const effort: Record<
    string,
    { verified: number; unverified: number; target: number; independent: number }
  > = {};
  const bucket = (subject: string) =>
    (effort[subject] ??= { verified: 0, unverified: 0, target: 0, independent: 0 });
  for (const [s, target] of Object.entries(targetsFor(sqlite, weekStart)))
    bucket(s).target = 6 * target;
  for (const a of answers) if (a.result === "correct") bucket(a.subject).independent++;
  let verified = 0,
    unverified = 0;
  for (const day of Object.values(effortBetween(sqlite, weekStart, dayOffset(weekStart, 6)))) {
    for (const [subject, time] of Object.entries(day)) {
      const s = bucket(subject);
      s.verified += time.verified;
      s.unverified += time.unverified;
      verified += time.verified;
      unverified += time.unverified;
    }
  }
  for (const s of Object.values(effort)) {
    s.verified = Math.round(s.verified / 60);
    s.unverified = Math.round(s.unverified / 60);
  }
  const batch = JSON.parse(String(row.words ?? "null")) as WordQuiz | null;
  const words = {
    correct: batch?.words.filter((w) => w.correct).length ?? 0,
    total: batch?.words.length ?? 0,
  };
  const at = Math.min(now.getTime(), end - 1);
  const due = sqlite
    .prepare(
      "SELECT count(*) n,min(due) oldest FROM mistakes WHERE archived=0 AND due<=? AND created_at<=?",
    )
    .get(at, at);
  const mistakes = {
    due: Number(due?.n ?? 0),
    overdueDays: due?.oldest == null ? 0 : Math.floor((at - Number(due.oldest)) / 86400000),
  };
  const applied = JSON.parse(String(row.applied ?? "[]")) as string[];
  return {
    weekStart,
    quiz,
    points,
    effort,
    words,
    mistakes,
    applied,
    appliedAt: row.applied_at,
    mostlyUnverified: unverified > verified,
  };
}

function adjustmentsFor(r: NonNullable<ReturnType<typeof summary>>) {
  const adjustments: Adjustment[] = [];
  const covered = new Set<string>();
  const task = (day: number, subject: string, text: string) => ({
    date: dayOffset(r.weekStart, day + 7),
    subject,
    text,
  });
  for (const subject of ["数学", "408"]) {
    const score = r.quiz.subjects[subject];
    if (!score || score.total < 3 || score.correct / score.total >= 0.8) continue;
    const points = [
      ...new Set(
        [...r.quiz.overconfident, ...r.quiz.wrong]
          .filter((q) => q.subject === subject && q.point)
          .map((q) => q.point),
      ),
    ];
    if (!points.length) continue;
    const shift = score.correct / score.total < 0.6;
    const count = (subject === "数学" ? 2 : 1) * (shift ? 1 : 2);
    const tasks = Array.from({ length: count }, (_, i) => {
      const point = points[i % points.length] as string;
      covered.add(point);
      const name = pointName(point);
      return task(i, subject, shift ? `补弱：${name}（同考法 5 题）` : `补弱 20 分钟：${name}`);
    });
    adjustments.push({
      id: `补弱-${subject}-${count}-${points.slice(0, count).join("|")}`,
      text: `${subject === "408" ? "408 " : subject}${shift ? `新课顺延 ${count} 天，先补` : `每次 20 分钟补弱 ${count} 次`}：${points
        .slice(0, count)
        .map(pointName)
        .join("、")}`,
      reason: `周测 ${score.total} 题做对 ${score.correct} 题`,
      ...(shift ? { shift: { subject, days: count } } : {}),
      tasks,
    });
  }
  const retest = [
    ...r.quiz.overconfident.map((q) => q.point),
    ...r.points.filter((p) => p.status === "weak").map((p) => p.id),
  ].find((id) => id && !covered.has(id));
  if (retest) {
    const name = pointName(retest);
    adjustments.push({
      id: `复测-${retest}`,
      text: `复测：${name}`,
      reason: "本周未做对或有把握却出错",
      tasks: [task(2, retest.split("/")[0] ?? "其他", `复测：${name} 换题 2 道`)],
    });
  }
  if (r.mistakes.due >= 10)
    adjustments.push({
      id: "重做",
      text: "每天重做 5 道错题",
      reason: `${r.mistakes.due} 道错题到期`,
      tasks: Array.from({ length: 5 }, (_, i) => task(i, "其他", "重做到期错题 5 道")),
    });
  if (r.mostlyUnverified)
    adjustments.push({
      id: "出口题",
      text: "看完书先做 2 道出口题再停表",
      reason: "未验证时间超过一半",
      tasks: [],
    });
  const untested = r.points.find((p) => p.status === "untested");
  if (untested)
    adjustments.push({
      id: `先测-${untested.id}`,
      text: `先测再学：${untested.name}`,
      reason: "本周没测过",
      tasks: [task(1, untested.subject, `先测再学：${untested.name} 2 题`)],
    });
  return adjustments.slice(0, 3);
}

export function weeklyReview(sqlite: DatabaseSync, weekStart: string, now = new Date()) {
  const current = summary(sqlite, weekStart, now);
  if (!current) throw new Error("这周的小测还没交卷");
  return {
    ...current,
    previous: summary(sqlite, dayOffset(weekStart, -7), now),
    adjustments: adjustmentsFor(current),
  };
}

/** 在同一个事务内核对建议、写计划并保存确认记录。 */
export function applyAdjustments(
  sqlite: DatabaseSync,
  weekStart: string,
  ids: string[],
  now = new Date(),
  write?: (selected: Adjustment[]) => void,
) {
  return atomic(sqlite, () => {
    const review = weeklyReview(sqlite, weekStart, now);
    if (review.appliedAt != null) {
      if (ids.length === review.applied.length && ids.every((id) => review.applied.includes(id)))
        return { applied: review.applied };
      throw new Error("这周已确认过调整");
    }
    const selected = review.adjustments.filter((a) => ids.includes(a.id));
    if (selected.length !== ids.length) throw new Error("调整建议已变化，请刷新");
    write?.(selected);
    const saved = sqlite
      .prepare(
        "UPDATE weekly_reviews SET applied=?,applied_at=? WHERE week_start=? AND applied_at IS NULL",
      )
      .run(JSON.stringify(ids), now.getTime(), weekStart);
    if (!saved.changes) throw new Error("复盘已更新，请刷新");
    return { applied: ids };
  });
}
