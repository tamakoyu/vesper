import { POINT_BY_ID } from "@vesper/core";
import type { Database } from "@vesper/db";
import { type Arrangement, readArrangement, studyContinuation } from "./study-arrangement.ts";
import { tasksFor } from "./study-tasks.ts";
import type { WidgetPayload, WidgetState } from "./types.ts";

function widgetData(database: Database, id?: string) {
  const row = id && database.sqlite.prepare("SELECT payload,state FROM widgets WHERE id=?").get(id);
  if (!row) return;
  return {
    payload: JSON.parse(String(row.payload)) as WidgetPayload,
    state: JSON.parse(String(row.state)) as WidgetState,
  };
}

function distribution(keys: string[]) {
  const counts = new Map<string, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return Object.fromEntries([...counts].sort((a, b) => b[1] - a[1]));
}

/** 按作答事件去重。批改只读最新行。专项复验单列，不改变正式题分母。 */
function statistics(database: Database, id: string, a: Arrangement) {
  const db = database.sqlite;
  const grade = widgetData(database, a.gradingId);
  const seen = new Set<string>();
  const unjudgedNos: string[] = [];
  const scoreUnknownNos: string[] = [];
  const labels = new Map<string, string>();
  const errors: string[] = [];
  const pending = new Map<string, string>();
  // 测底题不属于单元，按考点等后面的复验来销。
  const probed = new Map<string, string[]>();
  const tested = (questionId: unknown) =>
    db
      .prepare("SELECT point_id FROM question_points WHERE question_id=? AND relation='tested'")
      .all(String(questionId))
      .map((p) => String(p.point_id));
  let denominator = 0,
    correct = 0,
    issued = 0,
    answered = 0,
    retests = 0,
    skipped = 0;
  function judge(result: WidgetState["result"], no: string, cause: string) {
    if (!result) {
      unjudgedNos.push(no);
      return;
    }
    denominator++;
    if (result === "correct") correct++;
    else if (cause) errors.push(cause);
  }
  for (const [i, r] of (grade?.payload.rows ?? []).entries()) {
    const st = grade?.state.rows?.[i];
    if (st && seen.has(st.eventId)) continue;
    if (st) seen.add(st.eventId);
    issued++;
    answered++;
    if (st?.score == null) scoreUnknownNos.push(r.no);
    judge(st?.result, r.no, r.diagnosis || r.errorType || r.note);
  }
  const rows = db
    .prepare(`SELECT w.id,w.question_id,w.event_id,w.payload,w.state,m.error_type,m.diagnosis
    FROM widgets w LEFT JOIN mistakes m ON m.first_event_id=w.event_id
    WHERE w.session_id=? AND w.question_id IS NOT NULL AND w.status!='expired'
    AND coalesce(w.payload->>'$.arrangementId',w.payload->>'$.practiceId')=? AND w.payload->>'$.step' IS NOT 1 ORDER BY w.rowid`)
    .all(id, a.id);
  for (const row of rows) {
    const p = JSON.parse(String(row.payload)) as WidgetPayload;
    const st = JSON.parse(String(row.state ?? "{}")) as WidgetState | null;
    const event = String(row.event_id ?? "");
    if (event && seen.has(event)) continue;
    if (event) seen.add(event);
    const key = p.unitId || String(row.id);
    if (p.retest || p.drill?.stage === "transfer") {
      retests++;
      if (st?.result === "correct") {
        pending.delete(key);
        const now = tested(row.question_id);
        for (const [probe, ids] of probed)
          if (ids.length && ids.every((i) => now.includes(i))) pending.delete(probe);
      }
      continue;
    }
    issued++;
    labels.set(String(row.id), String(issued));
    if (st?.skipped) {
      skipped++;
      continue;
    }
    if (st?.result || st?.pending) answered++;
    judge(st?.result, String(issued), String(row.diagnosis || row.error_type || ""));
    if (st?.result && st.result !== "correct") {
      pending.set(key, String(row.id));
      if (!p.unitId) probed.set(key, tested(row.question_id));
    }
  }
  const scope = widgetData(database, a.routeId)?.state.scope;
  const points = [...new Set(a.units.flatMap((u) => u.pointIds))];
  const marks = scope?.marks ?? {};
  const untested = points.filter((p) => !marks[p] || marks[p] === "skip");
  const gaps = points.filter(
    (p) => marks[p] && !["known", "inferred", "skip"].includes(String(marks[p])),
  );
  const total = Number(
    db.prepare("SELECT sum(seconds) n FROM study_time WHERE session_id=?").get(id)?.n ?? 0,
  );
  const seconds = Math.round(
    (a.previousSeconds ?? 0) + Math.max(0, total - (a.offsetSeconds ?? 0)),
  );
  const causes = distribution(errors);
  return {
    issued,
    answered,
    skipped,
    correct,
    denominator,
    accuracy: denominator ? correct / denominator : null,
    unjudgedNos,
    scoreUnknownNos,
    seconds,
    retests,
    pendingRetests: [...pending.values()],
    pendingNos: [...pending.values()].map((k) => labels.get(k) ?? k),
    causes,
    frequent: Object.keys(causes).filter((k) => (causes[k] ?? 0) > 1),
    ...(grade ? { grading: grade.state.gradingSummary } : {}),
    ...(a.mode === "refresh"
      ? { mastery: distribution(points.map((p) => marks[p] ?? "untested")), gaps, untested }
      : {}),
  };
}

export function latestAssessment(database: Database, id: string) {
  const r = database.sqlite
    .prepare(
      "SELECT id FROM widgets WHERE session_id=? AND kind='settle' AND status!='expired' ORDER BY rowid DESC LIMIT 1",
    )
    .get(id);
  return r ? { id: String(r.id), ...widgetData(database, String(r.id)) } : undefined;
}

/** 只从安排里的可见讲解和学生另发的正文取证，控件作答、开场草稿和批改行永不作为口头题。 */
export function studySummary(database: Database, id: string) {
  const a = readArrangement(database, id);
  if (!a?.confirmed || a.paused) return;
  const prior = latestAssessment(database, id);
  const used = new Set(prior?.payload?.settle?.evidence ?? []);
  const taught = new Map<string, string[]>();
  const oral = new Map<string, string[]>();
  const add = (map: Map<string, string[]>, leaf: string, ids: string[]) => {
    const fresh = ids.filter((i) => !used.has(i));
    if (fresh.length) map.set(leaf, [...new Set([...(map.get(leaf) ?? []), ...fresh])]);
  };
  const tasks = tasksFor(database, a.id);
  const units = new Map(a.units.map((u) => [u.id, u]));
  for (const t of tasks) {
    if (t.excluded === "skip" || t.status === "skipped" || t.status === "todo") continue;
    const u = units.get(t.unitId);
    if (!u) continue;
    const leaves = t.taught?.length
      ? [...new Set(t.taught.flatMap((p) => POINT_BY_ID.get(p)?.leaf ?? []))]
      : u.leaves.length === 1
        ? u.leaves
        : [];
    for (const leaf of leaves) add(taught, leaf, t.teachingIds ?? []);
    for (const leaf of u.leaves)
      add(
        oral,
        leaf,
        (t.responses ?? []).filter((x) => !x.recorded).map((x) => x.id),
      );
  }
  const kind = a.probeOnly
    ? "probe"
    : a.mode === "practice"
      ? "practice"
      : a.mode === "paper-review" && a.selected === "intro"
        ? "grading"
        : a.mode === "explain" && a.selected === "intro"
          ? "original"
          : taught.size || oral.size
            ? "assessment"
            : "summary";
  const next = studyContinuation(database, id)?.units[0];
  return {
    kind,
    stats: statistics(database, id, a),
    next,
    evidence:
      kind === "assessment"
        ? { taught: Object.fromEntries(taught), oral: Object.fromEntries(oral) }
        : undefined,
  };
}

export function closingInstructions(report: NonNullable<ReturnType<typeof studySummary>>) {
  const { stats: s, kind, evidence, next } = report;
  const detail = {
    probe: { 掌握分布: s.mastery, 主要缺口: s.gaps, 未测: s.untested },
    practice: {
      正式题: s.issued,
      已答: s.answered,
      跳过: s.skipped,
      正确: s.correct,
      分母: s.denominator,
      正确率: s.accuracy,
      未判定题号: s.unjudgedNos,
      有效秒: s.seconds,
      高频错误: s.frequent,
      错因分布: s.causes,
      复验: s.retests,
      待复验题号: s.pendingNos,
    },
    grading: {
      批改: s.grading,
      得分未知题号: s.scoreUnknownNos,
      未判定题号: s.unjudgedNos,
      正确率: s.accuracy,
    },
    original: "只讲原题，只写解题关键、实际卡点和可迁移的方法。",
    assessment: { 可评估证据: evidence },
    summary: "没有新增可评估内容，只用一两句总结。",
  }[kind];
  return `程序收尾数据（按记录引用，数字不用自行推算，null 表示未确定，ID 不展示给学生）：${JSON.stringify(detail)}。${kind === "assessment" ? "只对有证据的考点调用 settle。" : "只简报，不调用 settle，不出表。"}${next ? `下次接着「${next.goal}」。` : ""}`;
}
