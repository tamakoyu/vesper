import type { StudyMode } from "@vesper/core";
import type { Database } from "@vesper/db";
import type { Arrangement } from "./study-arrangement.ts";
import type { StudyTaskRecord, WidgetView } from "./types.ts";

export function tasksFor(database: Database, card: string): StudyTaskRecord[] {
  const row = database.sqlite
    .prepare("SELECT state->'$.tasks' AS tasks FROM widgets WHERE id=?")
    .get(card);
  return JSON.parse(String(row?.tasks ?? "[]"));
}

export function timerDisabled(database: Database) {
  return !!database.sqlite
    .prepare("SELECT 1 FROM settings WHERE key='study.timer' AND value='false'")
    .get();
}

export function startTask(database: Database, id: string, a: Arrangement) {
  const unit = a.units.find((u) => u.id === a.active);
  if (!unit) return;
  const tasks = tasksFor(database, a.id);
  const prior = tasks.find((t) => t.unitId === unit.id);
  if (prior && prior.status !== "todo") return;
  if (prior) tasks.splice(tasks.indexOf(prior), 1);
  const level = unit.levels[a.startedDepths?.[unit.id] ?? a.selected];
  tasks.push({
    ...prior,
    sessionId: id,
    arrangementVersion: a.version,
    unitId: unit.id,
    status: "doing",
    baseSeconds: level.rawMinutes * 60,
    estimatedSeconds: level.estimatedMinutes * 60,
    actualSeconds: 0,
    answerIds: prior?.answerIds ?? [],
    ...(timerDisabled(database) ? { excluded: "off" as const } : {}),
  });
  saveTasks(database, a.id, tasks);
}

export function saveTasks(database: Database, card: string, tasks: StudyTaskRecord[]) {
  database.sqlite
    .prepare("UPDATE widgets SET state=json_set(state,'$.tasks',json(?)) WHERE id=?")
    .run(JSON.stringify(tasks), card);
}

/** 实际用时只取有效段的和。检查点覆盖、空闲回退和重复提交都不能叠加。 */
export function updateTask(
  database: Database,
  a: Arrangement,
  change: (t: StudyTaskRecord) => void,
) {
  const tasks = tasksFor(database, a.id);
  const t = tasks.find((t) => t.unitId === a.active && t.status === "doing");
  if (!t) return;
  t.actualSeconds = Number(
    database.sqlite
      .prepare("SELECT coalesce(sum(seconds),0) n FROM study_time WHERE session_id=? AND node_id=?")
      .get(t.sessionId, `${a.planId ?? a.id}:${t.unitId}`)?.n,
  );
  t.actualSeconds = Math.max(0, t.actualSeconds - (t.priorSeconds ?? 0));
  change(t);
  saveTasks(database, a.id, tasks);
  return t;
}

export function recordTaskAnswer(
  database: Database,
  a: Arrangement,
  widget: WidgetView,
  duration?: number,
) {
  updateTask(database, a, (t) => {
    if (widget.eventId && !t.answerIds.includes(widget.eventId)) t.answerIds.push(widget.eventId);
    if (widget.state?.skipped) t.excluded = "skip";
    else if (widget.state?.unknown && (duration === undefined || duration < 10_000))
      t.excluded = "instant";
  });
}

// 讲解类、做题类、查漏纠错类。先试本情况，再合并同类，再用同科全部任务。
const similar: Record<StudyMode, StudyMode> = {
  learn: "explain",
  explain: "learn",
  practice: "challenge",
  challenge: "practice",
  refresh: "paper-review",
  "paper-review": "refresh",
};

export function taskPace(database: Database, subject: string | null, mode: StudyMode) {
  const samples = database.sqlite
    .prepare(`
    WITH completed AS (
      SELECT w.state->>'$.arrangement.mode' mode, t.value->>'$.finishedAt' finish,
        (t.value->>'$.actualSeconds')*1.0/(t.value->>'$.baseSeconds') ratio
      FROM widgets w JOIN sessions s ON s.id=w.session_id, json_each(w.state,'$.tasks') t
      WHERE w.kind='arrangement' AND s.subject IS ? AND t.value->>'$.status'='done'
        AND t.value->>'$.excluded' IS NULL AND t.value->>'$.actualSeconds'>=60
        AND t.value->>'$.baseSeconds'>0 AND t.value->>'$.finishedAt' IS NOT NULL
    )
    SELECT mode,ratio FROM (SELECT *, row_number() OVER (PARTITION BY mode ORDER BY finish DESC) rn FROM completed)
    WHERE rn<=20 ORDER BY finish DESC`)
    .all(subject);
  for (const pool of [
    samples.filter((s) => s.mode === mode),
    samples.filter((s) => s.mode === mode || s.mode === similar[mode]),
    samples,
  ]) {
    const values = pool.slice(0, 20).map((s) => Number(s.ratio));
    if (values.length >= 5) return paceMedian(values);
  }
  return 1;
}

export function paceMedian(values: number[]) {
  values.sort((a, b) => a - b);
  const mid = values.length >> 1;
  const median = ((values[mid] as number) + (values[(values.length - 1) >> 1] as number)) / 2;
  return Math.round(Math.min(2, Math.max(0.5, median)) * 100) / 100;
}

/** 专项选题和发题共用同一份进度，补讲的小步不消耗正式题或复验。 */
export function practiceSlot(database: Database, sessionId: string, a: Arrangement) {
  if (
    database.sqlite
      .prepare(
        "SELECT 1 FROM widgets WHERE session_id=? AND question_id IS NOT NULL AND (status='open' OR state->>'$.pending'=1) AND (payload->>'$.arrangementId' IS NULL OR payload->>'$.arrangementId'=?)",
      )
      .get(sessionId, a.id)
  )
    return "waiting";
  const { current, checked } = practiceCounts(database, a);
  if (!current) return "formal";
  const unit = a.units.find((u) => u.id === a.active);
  if (current.result && unit?.exercise?.retest && !checked) return "retest";
  // 可以同批结束旧单元、开始下一单元后再选。执行时仍按当时的活动单元校验。
  return a.levels[a.selected].now.some((id) => id !== a.active && !a.done.includes(id))
    ? "advance"
    : "done";
}

/** 按已发出的控件统计，重复判分、纠正、重排不会增加题数。 */
export function practiceCounts(database: Database, a: Arrangement) {
  const rows = database.sqlite
    .prepare(`SELECT payload->>'$.unitId' unit,
    payload->>'$.retest' retest, state->>'$.result' result
    FROM widgets WHERE payload->>'$.practiceId'=? AND question_id IS NOT NULL
    AND status!='expired' AND payload->>'$.step' IS NOT 1 AND payload->>'$.priorAttempt' IS NOT 1`)
    .all(a.id);
  const formal = rows.filter((r) => !r.retest);
  const current = formal.findLast((r) => r.unit === a.active);
  return {
    issued: formal.length,
    answered: formal.filter((r) => r.result).length,
    correct: formal.filter((r) => r.result === "correct").length,
    retests: rows.length - formal.length,
    current,
    checked: rows.some((r) => r.unit === a.active && r.retest),
  };
}
