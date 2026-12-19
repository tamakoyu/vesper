import {
  learnedGoal,
  lessonParts,
  STUDY_DEPTHS,
  type StudyDepth,
  type StudyTier,
  type StudyUnitDraft,
  studyLevels,
} from "@vesper/core";
import type { Database } from "@vesper/db";
import { answerEvidence, DAY_MS, type Evidence, priorReader, qualifies } from "./scope-evidence.ts";
import type { Arrangement } from "./study-arrangement.ts";
import type { StudyTaskRecord } from "./types.ts";

export interface LessonLink {
  sessionId: string;
  subject: string;
  title: string;
  at: number;
  depth: StudyDepth;
  next?: StudyDepth;
  pointIds: string[];
}
type Lesson = {
  a: Arrangement;
  tasks: StudyTaskRecord[];
  link: LessonLink;
};

const rank = (d: StudyDepth) => STUDY_DEPTHS.indexOf(d);
const same = (a: string[], b: string[]) => a.length === b.length && a.every((id) => b.includes(id));

/** 只读主线。以实际开始的档位为准，改档后只认所有适用单元都学完的最高一档。
 * 未排进本次的高档单元仍留在范围里，升档时会出现。暂停和插卷不串用任务。 */
function lessons(database: Database, subject?: string, sessionId?: string) {
  const rows = database.sqlite
    .prepare(`SELECT w.state,w.session_id,s.subject,w.created_at,
    EXISTS(SELECT 1 FROM widgets q WHERE q.session_id=w.session_id AND q.question_id IS NOT NULL
      AND (q.status='open' OR q.state->>'$.pending'=1)
      AND coalesce(q.payload->>'$.arrangementId',w.id)=w.id) waiting
    FROM widgets w JOIN sessions s ON s.id=w.session_id
    WHERE w.kind='arrangement' AND w.status='answered' AND w.state->>'$.arrangement.mode'='learn'
      AND s.parent_id IS NULL AND s.archived_from IS NULL AND s.origin IS NULL AND s.subject IS NOT NULL
      AND (? IS NULL OR s.subject=?) AND (? IS NULL OR s.id=?)
    ORDER BY w.created_at DESC,w.rowid DESC`)
    .all(subject ?? null, subject ?? null, sessionId ?? null, sessionId ?? null);
  const result: Lesson[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const { arrangement: a, tasks = [] } = JSON.parse(String(row.state)) as {
      arrangement: Arrangement;
      tasks?: StudyTaskRecord[];
    };
    if (
      !a.confirmed ||
      !a.units?.length ||
      !a.source?.length ||
      !a.selected ||
      !Array.isArray(a.levels?.[a.selected]?.later) ||
      !Array.isArray(tasks) ||
      !Array.isArray(a.done)
    )
      continue;
    const pointIds = [...new Set(a.units.flatMap((u) => u.pointIds))];
    const key = JSON.stringify([row.subject, pointIds.toSorted()]);
    if (!pointIds.length || seen.has(key)) continue;
    seen.add(key);
    if (
      row.waiting ||
      a.paused ||
      a.active ||
      a.skipped?.length ||
      a.levels[a.selected].later.length
    )
      continue;
    const started = a.startedDepths;
    const required = a.units.filter((u) => u.additions[a.selected] || a.done?.includes(u.id));
    if (
      !required.length ||
      !required.every(
        (u) =>
          a.done?.includes(u.id) &&
          started?.[u.id] &&
          STUDY_DEPTHS.includes(started[u.id] ?? a.selected) &&
          tasks.some(
            (t) =>
              t.unitId === u.id &&
              (t.status === "done" || t.status === "weak") &&
              t.excluded !== "skip" &&
              (t.teachingIds?.length || t.answerIds?.length),
          ),
      )
    )
      continue;
    const depth = STUDY_DEPTHS.findLast((d) =>
      a.units.every(
        (u) =>
          !u.additions[d] ||
          (started?.[u.id] && rank(started[u.id] ?? "intro") >= rank(d) && a.done.includes(u.id)),
      ),
    );
    if (!depth || !a.units.some((u) => u.additions[depth])) continue;
    const next = STUDY_DEPTHS[rank(depth) + 1];
    const at = Math.max(Number(row.created_at), ...tasks.map((t) => t.finishedAt ?? 0));
    result.push({
      a,
      tasks,
      link: {
        sessionId: String(row.session_id),
        subject: String(row.subject),
        title: a.title,
        at,
        depth,
        pointIds,
        ...(next ? { next } : {}),
      },
    });
  }
  return result.sort((a, b) => b.link.at - a.link.at);
}

export function finishedLessons(database: Database) {
  return lessons(database).map((l) => l.link);
}
export function matchingLesson(
  database: Database,
  subject: string | null,
  ids: string[],
  exclude: string,
) {
  if (!subject || !ids.length) return;
  const selected = new Set(ids);
  const relevant = lessons(database, subject).filter(
    (l) => l.link.sessionId !== exclude && l.link.pointIds.every((id) => selected.has(id)),
  );
  return relevant.find((l) => l.link.pointIds.length === selected.size) ?? relevant[0];
}

function combined(tiers: StudyTier[]): StudyTier {
  if (tiers.length && tiers.every((t) => t === "known")) return "known";
  if (tiers.includes("weak")) return "weak";
  return !tiers.length || tiers.includes("none") ? "none" : "likely";
}

// 同一细点可有多个目标。只有上次该任务下的正式独立作答能免讲该目标。
// 单题只证明实际考到的部分。之后再错、依赖提示、标弱或证据过期都退回验证。
// 订正和撤销直接读当前事件，不缓存判分。小步题没有独立作答资格。
function coverage(
  lesson: Lesson,
  unit: StudyUnitDraft,
  evidence: Evidence[],
  now: number,
  flagged: (id: string) => boolean,
  misses: ReadonlyMap<string, number>,
) {
  const candidates = lesson.a.units.filter(
    (u) => same(u.pointIds, unit.pointIds) && u.goal.trim() === unit.goal.trim(),
  );
  const old = candidates.length === 1 ? candidates[0] : undefined;
  const depth = old && lesson.a.startedDepths?.[old.id];
  const task = old && lesson.tasks.find((t) => t.unitId === old.id);
  if (!old || !depth || !task) return;
  const local = evidence.filter(
    (e) => !e.informal && e.at <= now && e.ids.some((id) => old.pointIds.includes(id)),
  );
  const answers = local.filter(
    (e) => e.session_id === lesson.link.sessionId && task.answerIds?.includes(e.id),
  );
  const last = answers.at(-1);
  const taught =
    !!task.teachingIds?.length &&
    (!task.taught?.length || task.taught.some((p) => old.pointIds.includes(p)));
  if (!last && !taught) return;
  const covered: NonNullable<StudyUnitDraft["covered"]> = {};
  for (const d of STUDY_DEPTHS) {
    if (rank(d) > rank(depth)) break;
    if (!unit.additions[d] || old.additions[d] !== unit.additions[d]) continue;
    const verified =
      last &&
      task.status === "done" &&
      last.at >= (misses.get(old.id) ?? 0) &&
      now - last.at <= (["单选", "多选"].includes(last.type) ? 14 : 30) * DAY_MS &&
      (d === "intro"
        ? last.ids.some((id) => unit.pointIds.includes(id) && qualifies(last, id, d))
        : unit.pointIds.every((id) => qualifies(last, id, d))) &&
      !unit.pointIds.some(flagged) &&
      !local.slice(local.indexOf(last) + 1).some((e) => e.result !== "correct" || e.unknown);
    covered[d] = verified ? "verified" : "check";
  }
  return Object.keys(covered).length ? covered : undefined;
}

// 沿着来源逐课回查，避免上次只学增量就丢失更早的基础，也不能把旧判断当成新证据。
function priorLessons(database: Database, lesson?: Lesson) {
  const chain: { record: Lesson; misses: Map<string, number> }[] = [];
  const seen = new Set<string>();
  let current = lesson;
  while (current && !seen.has(current.link.sessionId)) {
    seen.add(current.link.sessionId);
    // 小步错在正式题之后才需要再检查。小步做对永远不提供免讲依据。
    const rows = database.sqlite
      .prepare(`SELECT payload->>'$.unitId' unit,max(coalesce(answered_at,created_at)) at
      FROM widgets WHERE session_id=? AND payload->>'$.arrangementId'=? AND status='answered'
      AND payload->>'$.step'=1 AND payload->>'$.priorAttempt' IS NOT 1 AND state->>'$.result' IN ('wrong','partial','careless','hinted')
      GROUP BY unit`)
      .all(current.link.sessionId, current.a.id);
    chain.push({
      record: current,
      misses: new Map(rows.map((r) => [String(r.unit), Number(r.at)])),
    });
    const previous: LessonLink | undefined = current.a.previousLesson;
    current = previous ? lessons(database, current.link.subject, previous.sessionId)[0] : undefined;
  }
  return chain;
}

export function evaluatedUnits(
  database: Database,
  units: StudyUnitDraft[],
  now: number,
  selected: StudyDepth,
  lesson?: Lesson,
  evidence = answerEvidence(database),
) {
  const ids = [...new Set(units.flatMap((u) => u.pointIds))];
  const priors = studyLevels(priorReader(database, ids, now, { evidence }));
  const chain = priorLessons(database, lesson);
  return units.map((unit) => {
    const { covered: _old, ...u } = unit;
    const seen: NonNullable<StudyUnitDraft["covered"]> = {};
    for (const { record, misses } of chain) {
      const result = coverage(
        record,
        u,
        evidence,
        now,
        (id) => priors.intro[id]?.tier === "none",
        misses,
      );
      if (!result) continue;
      for (const d of STUDY_DEPTHS) {
        if (!result[d] || seen[d] === "verified") continue;
        if (!seen[d] || result[d] === "verified") seen[d] = result[d];
      }
    }
    const covered = Object.keys(seen).length ? seen : undefined;
    const tiers = studyLevels((d) => {
      const tier = combined(u.pointIds.map((p) => priors[d][p]?.tier ?? "none"));
      if (!lesson || !u.pointIds.some((p) => lesson.link.pointIds.includes(p))) return tier;
      // 细点相同但目标不同、或这一档有未验证的增量，不能据此免讲。
      return tier === "known" && covered?.[d] !== "verified" ? "likely" : tier;
    });
    return { ...u, tiers, tier: tiers[selected], ...(covered ? { covered } : {}) };
  });
}

export function completedLesson(database: Database, id: string, now = Date.now()) {
  const lesson = lessons(database, undefined, id)[0];
  if (!lesson) return;
  const { a, link } = lesson;
  const units = evaluatedUnits(database, a.units, now, link.depth, lesson);
  const independent: string[] = [],
    taught: string[] = [];
  for (const u of units) {
    const depth = a.startedDepths?.[u.id];
    if (!depth) continue;
    if (u.covered?.[depth] === "verified") independent.push(learnedGoal(u, depth));
    else if (lesson.tasks.find((t) => t.unitId === u.id)?.teachingIds?.length)
      taught.push(learnedGoal(u, depth));
  }
  const { next } = link;
  const hint = next && units.find((u) => !u.covered?.[next] && u.additions[next])?.additions[next];
  const widget = database.sqlite
    .prepare(
      "SELECT id FROM widgets WHERE session_id=? AND kind='settle' AND status!='expired' AND created_at>=? AND coalesce(payload->>'$.arrangementId',?)=? ORDER BY rowid DESC LIMIT 1",
    )
    .get(id, link.at, a.id, a.id);
  return { link, independent, taught, hint, settleId: widget?.id as string | undefined };
}

export function historyBrief(units: StudyUnitDraft[], depth: StudyDepth) {
  const parts = units.map((u) => lessonParts(u, depth));
  const short = (texts: string[]) =>
    texts.slice(0, 8).map((t) => (t.length > 56 ? `${t.slice(0, 55)}…` : t));
  return {
    不再重讲直接用: short(parts.flatMap((p) => p.verified)),
    先做一道正式题做对就过错了只补这一步: short(parts.flatMap((p) => p.check)),
    这次新学先讲后练: short(parts.flatMap((p) => p.fresh)),
  };
}

export function lessonForStart(database: Database, id: string) {
  const lesson = lessons(database, undefined, id)[0];
  if (!lesson) throw new Error("还没学完这档，请先接着学。");
  return lesson;
}

// 打开草稿后，原课仍可能在另一端改判。提交或调整时只重算未开讲的单元。
export function refreshLesson(database: Database, a: Arrangement, at: number) {
  if (!a.previousLesson) return a;
  const previous = lessons(database, a.previousLesson.subject, a.previousLesson.sessionId)[0];
  const source = evaluatedUnits(database, a.source, at, a.selected, previous).map((u, i) =>
    a.active === u.id || a.done.includes(u.id) ? (a.source[i] ?? u) : u,
  );
  return { ...a, source };
}
