import {
  type Adjustment,
  createWeek,
  dayOffset,
  editWeek,
  listWeeks,
  type PlanBatch,
  type PlanEdit,
  type WeekPlan,
} from "@vesper/agent";

function byDate(weeks: WeekPlan[], date: string) {
  const matches = weeks.filter((w) => w.start <= date && w.end >= date);
  if (matches.length > 1) throw new Error("周计划日期重叠，请检查计划");
  return matches[0];
}

export function prepareAdjustments(root: string, start: string, items: Adjustment[], now: Date) {
  const batch: PlanBatch = new Map();
  const sunday = dayOffset(start, 6);
  const current = listWeeks(root, start, sunday);
  const reflection = byDate(current, sunday) ?? current.at(-1);
  if (!reflection) throw new Error("找不到本周计划");
  const monday = dayOffset(start, 7);
  const next = listWeeks(root, monday, dayOffset(start, 13));
  const dates = Array.from({ length: 7 }, (_, i) => dayOffset(monday, i));
  if (dates.some((d) => !byDate(next, d))) next.push(createWeek(root, monday, batch));
  function target(date: string) {
    const week = byDate(next, date);
    if (!week || !dates.includes(date)) throw new Error("找不到对应日期的下周计划");
    return week;
  }
  for (const d of dates) target(d);
  const edits = new Map<WeekPlan, PlanEdit[]>();
  function add(w: WeekPlan, edit: PlanEdit) {
    const list = edits.get(w) ?? [];
    list.push(edit);
    edits.set(w, list);
  }
  // 以顺延后的日期查重，避免把刚补的任务也顺延一遍。
  const scheduled = new Set<string>();
  const key = (d: string, s: string, t: string) => JSON.stringify([d, s, t]);
  for (const w of next) {
    for (const { line, raw, subject, date, text, done } of w.tasks) {
      if (!date || !dates.includes(date)) continue;
      const days = items.find((a) => a.shift?.subject === subject)?.shift?.days;
      if (!days || done || /直播|\d{1,2}[:：]\d{2}/.test(text)) {
        scheduled.add(key(date, subject, text));
        continue;
      }
      const dest = dayOffset(date, days);
      const moved = dest < dayOffset(monday, 6) ? dest : null;
      if (moved) scheduled.add(key(moved, subject, text));
      if (moved && target(moved) !== w) {
        add(w, { op: "remove", line, raw });
        add(target(moved), { op: "add", subject, date: moved, text });
      } else add(w, { op: "update", line, raw, date: moved });
    }
  }
  for (const { tasks } of items) {
    for (const t of tasks) {
      const id = key(t.date, t.subject, t.text);
      if (scheduled.has(id)) continue;
      scheduled.add(id);
      add(target(t.date), { op: "add", ...t });
    }
  }
  add(reflection, {
    op: "reflect",
    field: "next",
    text: [reflection.reflection?.next, ...items.map((a) => a.text)].filter(Boolean).join("\n"),
  });
  for (const [w, list] of edits) editWeek(root, w.path, list, now, undefined, w.version, batch);
  return batch;
}

export function quizTask(root: string, weekStart: string) {
  for (const w of listWeeks(root, weekStart, dayOffset(weekStart, 6))) {
    const task = w.tasks.find(
      (t) =>
        !t.done &&
        !t.daily &&
        t.text.startsWith("周日小测") &&
        (!t.date || (t.date >= weekStart && t.date <= dayOffset(weekStart, 6))),
    );
    if (task) return { w, task };
  }
  return null;
}
