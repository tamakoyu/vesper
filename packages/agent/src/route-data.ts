import {
  defaultBudget,
  displayStudyMinutes,
  POINTS,
  PROBE_MINUTES,
  routeKind,
  type StudyDepth,
  type StudyKind,
  type StudySetup,
  type StudyTier,
  spokenKind,
  TEACHING_PATTERNS,
} from "@vesper/core";
import type { MessagePart } from "@vesper/db";
import { type Database, readQuestionKnowledge } from "@vesper/db";
import { buildRoute, type RouteImportance } from "./route.ts";
import { answerEvidence, type Evidence, pointPriors, type ScopeRow } from "./scope-evidence.ts";
import { arrangementProgress, readArrangement } from "./study-arrangement.ts";
import { paceFactor } from "./study-time.ts";
import type { RouteContinuation, ScopeGroup, WidgetPayload, WidgetState } from "./types.ts";

const ORDER = new Map(POINTS.map((p, i) => [p.id, i]));

function corePoints(groups: ScopeGroup[]) {
  return new Set(groups.filter((g) => g.role === "core").flatMap((g) => g.points.map((p) => p.id)));
}

export function orderedRoutePoints(groups: ScopeGroup[]) {
  return [...new Set(groups.flatMap((g) => g.points.map((p) => p.id)))].sort(
    (a, b) => (ORDER.get(a) ?? Number.MAX_SAFE_INTEGER) - (ORDER.get(b) ?? Number.MAX_SAFE_INTEGER),
  );
}

/** 会话第一句话里说的是学还是复习 */
export function openingKind(parts: unknown) {
  return spokenKind(
    (JSON.parse(String(parts ?? "[]")) as MessagePart[])
      .flatMap((p) => (p.type === "text" ? [p.text] : []))
      .join("\n"),
  );
}

export function routeSetup(
  setup: StudySetup | null,
  points: string[],
  evidence: Evidence[],
  at: number,
  extra = 0,
  spoken?: "chapter-study" | "chapter-review",
) {
  const seen = new Set(evidence.filter((e) => e.at <= at).flatMap((e) => e.ids));
  const reviewed = points.filter((id) => seen.has(id)).length;
  const base = defaultBudget(setup);
  const minutes: number | null = base === null ? null : base + extra;
  return {
    kind:
      routeKind(setup) ??
      spoken ??
      (points.length && reviewed * 2 >= points.length ? "chapter-review" : "chapter-study"),
    depth: setup?.depth ?? "solid",
    minutes,
  } as const;
}

/** 只取同一小问所有解法都需要的前置。路线限于已选范围，开场还要提示跨章前置。 */
export function requiredPoints(
  subject: string,
  points: string[],
  bank: ReturnType<typeof readQuestionKnowledge>,
  external: boolean,
) {
  const wanted = new Set(points);
  const prereqs: Record<string, Set<string>> = {};
  function addPrereqs(parts: (typeof TEACHING_PATTERNS)[number]["parts"]) {
    for (const { targets, routes } of parts) {
      const required =
        routes[0]?.requires.filter((id) => routes.every((r) => r.requires.includes(id))) ?? [];
      for (const target of targets) {
        if (!wanted.has(target)) continue;
        for (const id of required) {
          if (id === target || (!external && !wanted.has(id))) continue;
          prereqs[target] ??= new Set();
          prereqs[target].add(id);
        }
      }
    }
  }
  for (const pattern of TEACHING_PATTERNS)
    if (pattern.subject === subject) addPrereqs(pattern.parts);
  for (const q of bank) if (q.source === "真题" && q.teaching) addPrereqs(q.teaching.parts);
  return prereqs;
}

export function routeBank(database: Database, subject: string, groups: ScopeGroup[], at: number) {
  const points = orderedRoutePoints(groups);
  const core = corePoints(groups);
  const importance: Record<string, RouteImportance> = Object.fromEntries(
    points.map((id) => [id, { score: 0, recent: 0, needed: 0, tested: false }]),
  );
  const bank = readQuestionKnowledge(database.sqlite, { subject });
  const prereqs = requiredPoints(subject, points, bank, false);
  const scores = new Map(
    (
      database.sqlite
        .prepare("SELECT id, year, score FROM questions WHERE subject=? AND source='真题'")
        .all(subject) as { id: string; year: number | null; score: number | null }[]
    ).map((q) => [q.id, q]),
  );
  const since = new Date(at).getFullYear() - 9;
  for (const q of bank) {
    const exam = scores.get(q.id);
    if (!exam) continue;
    const recent = (exam.year ?? 0) >= since;
    // 多个主考点平分一道题的分值，避免重复计算整卷分值。
    const score = (exam.score ?? 0) / Math.max(1, q.tested.length);
    const used = new Set(q.methods);
    for (const id of q.tested) {
      const info = importance[id];
      if (!info) continue;
      info.tested = true;
      if (!core.has(id)) continue;
      info.score += score * (recent ? 2 : 1);
      if (recent) info.recent += score;
    }
    if (!q.tested.some((id) => core.has(id))) continue;
    for (const part of q.teaching?.parts ?? []) {
      if (!part.targets.some((id) => core.has(id))) continue;
      for (const route of part.routes)
        for (const id of [...route.methods, ...route.requires]) used.add(id);
    }
    for (const id of used) {
      const info = importance[id];
      if (info && !core.has(id)) info.score += 0.5 * (recent ? 2 : 1);
    }
  }
  for (const required of Object.values(prereqs))
    for (const id of required) {
      const info = importance[id];
      if (info) info.needed++;
    }
  return {
    points,
    importance,
    prereqs: Object.fromEntries(Object.entries(prereqs).map(([id, deps]) => [id, [...deps]])),
  };
}

export function routeOverlap(a: WidgetPayload, b: WidgetPayload) {
  if (a.topic && b.topic && a.topic === b.topic) return true;
  const x = corePoints(a.scope ?? []);
  const y = corePoints(b.scope ?? []);
  return (
    x.size > 0 &&
    y.size > 0 &&
    2 * [...x].filter((id) => y.has(id)).length >= Math.max(x.size, y.size)
  );
}

interface RouteHistoryRow extends ScopeRow {
  subject: string | null;
  title: string;
  setup: string | null;
  opening: string | null;
  phase: string | null;
  updated_at: number;
}

function historyRows(database: Database, cutoff: number) {
  return database.sqlite
    .prepare(`SELECT w.id, w.rowid AS seq, w.session_id, w.created_at, w.answered_at,
     w.payload, w.state, s.title, s.subject, s.setup, s.phase, s.updated_at,
     (SELECT parts FROM messages WHERE session_id = s.id AND role = 'user' ORDER BY seq LIMIT 1) AS opening
    FROM widgets w JOIN sessions s ON s.id=w.session_id
    WHERE w.kind='scope' AND w.created_at<=? AND s.archived_from IS NULL AND s.origin IS NULL
      AND s.parent_id IS NULL
    ORDER BY w.created_at DESC, w.rowid DESC`)
    .all(cutoff) as unknown as RouteHistoryRow[];
}

export function learningTimes(
  database: Database,
  row: { session_id: string; created_at: number; phase: unknown },
  selected: readonly string[],
  evidence: Evidence[],
  fallback = selected,
) {
  if (!selected.length) return {};
  const idSet = new Set(selected);
  const phase = database.sqlite
    .prepare(`SELECT min(at) AS at FROM session_phases
    WHERE session_id=? AND at>=? AND phase IN ('teach','practice')`)
    .get(row.session_id, row.created_at);
  const planned = database.sqlite
    .prepare(`SELECT n.point_ids, n.status, coalesce(m.created_at,n.done_at) AS at
    FROM plan_nodes n JOIN plans p ON p.id=n.plan_id LEFT JOIN messages m ON m.id=n.message_id
    WHERE p.session_id=? AND p.created_at>=?`)
    .all(row.session_id, row.created_at);
  const local = evidence.filter((e) => e.session_id === row.session_id && e.at >= row.created_at);
  const entered = typeof phase?.at === "number" ? phase.at : undefined;
  const started =
    entered !== undefined ||
    row.phase === "teach" ||
    row.phase === "practice" ||
    local.some((e) => e.phase === "teach" || e.phase === "practice");
  if (!started) return {};
  const times: Record<string, number> = {};
  function add(id: string, at: number) {
    if (idSet.has(id)) times[id] = Math.min(at, times[id] ?? at);
  }
  let hasPointIds = false;
  for (const node of planned) {
    const ids = JSON.parse(String(node.point_ids ?? "[]")) as string[] | null;
    if (!ids?.length) continue;
    hasPointIds = true;
    if (node.status === "doing" || node.status === "done" || node.status === "weak")
      for (const id of ids) add(id, Number(node.at ?? entered ?? row.created_at));
  }
  for (const e of local) {
    if (
      e.phase === "teach" ||
      e.phase === "practice" ||
      (e.phase === undefined && entered !== undefined && e.at >= entered)
    )
      for (const id of e.ids) add(id, e.at);
  }
  if (!hasPointIds) for (const id of fallback) add(id, entered ?? row.created_at);
  return times;
}

function priorBatch(database: Database, row: RouteHistoryRow, evidence: Evidence[]) {
  const payload = JSON.parse(row.payload) as WidgetPayload;
  const scope = (JSON.parse(row.state ?? "null") as WidgetState | null)?.scope;
  return learningTimes(
    database,
    row,
    scope?.route?.now ?? orderedRoutePoints(payload.scope ?? []),
    evidence,
  );
}

export function routeHistory(
  database: Database,
  row: Pick<ScopeRow, "session_id" | "created_at" | "seq">,
  payload: WidgetPayload,
  subject: string,
  evidence: Evidence[],
) {
  const matches = historyRows(database, row.created_at).filter(
    (candidate) =>
      candidate.session_id !== row.session_id &&
      candidate.subject === subject &&
      candidate.seq < row.seq &&
      routeOverlap(payload, JSON.parse(candidate.payload) as WidgetPayload),
  );
  const learned: Record<string, number> = {};
  let last: { id: string; points: string[] } | undefined;
  for (const candidate of matches) {
    const points = priorBatch(database, candidate, evidence);
    if (candidate === matches[0]) last = { id: candidate.session_id, points: Object.keys(points) };
    for (const [id, at] of Object.entries(points)) learned[id] = Math.min(learned[id] ?? at, at);
  }
  return { learned, last };
}

export function continuation(
  last: { id: string; points: string[] } | undefined,
  tiers: Record<string, StudyTier>,
): RouteContinuation | undefined {
  if (!last?.points.length) return undefined;
  const covered = last.points.filter((id) => tiers[id] !== undefined);
  if (!covered.length) return undefined;
  return {
    sessionId: last.id,
    learned: covered.length,
    mastered: covered.filter((id) => tiers[id] === "known").length,
    confirm: covered.filter((id) => tiers[id] === "none" || tiers[id] === "weak"),
  };
}

export function listUnfinishedRoutes(database: Database, now = Date.now()) {
  const evidence = answerEvidence(database);
  const seen: { subject: string; payload: WidgetPayload }[] = [];
  const sessions = new Set<string>();
  const items: {
    title: string;
    topic: string;
    subject: string;
    known: number;
    total: number;
    remainingMinutes: number;
    targetMinutes?: number | null;
    kind: StudyKind;
    depth: StudyDepth;
    sessionId: string;
    at: number;
  }[] = [];
  const rows = historyRows(database, now).sort(
    (a, b) => b.updated_at - a.updated_at || b.seq - a.seq,
  );
  for (const row of rows) {
    if (sessions.has(row.session_id)) continue;
    sessions.add(row.session_id);
    const payload = JSON.parse(row.payload) as WidgetPayload;
    if (
      !row.subject ||
      !payload.scope?.length ||
      seen.some((s) => s.subject === row.subject && routeOverlap(payload, s.payload))
    )
      continue;
    const { subject } = row;
    if (payload.arrangementVersion) {
      const a = readArrangement(database, row.session_id);
      const route = (JSON.parse(row.state ?? "null") as WidgetState | null)?.scope?.route;
      if (!a?.confirmed || a.paused || !route || a.routeId !== row.id || route.kind === "question")
        continue;
      const level = a.levels[a.selected];
      const { done, spent } = arrangementProgress(database, row.session_id) ?? a;
      const pending = new Set([...level.now, ...level.later].filter((k) => !done.includes(k)));
      if (!pending.size) continue;
      const title = payload.title || row.title;
      seen.push({ subject, payload });
      items.push({
        title,
        topic: payload.topic || title,
        subject,
        known: done.length,
        total: done.length + pending.size,
        remainingMinutes: displayStudyMinutes(Math.max(level.laterMinutes, level.minutes - spent)),
        targetMinutes: a.targetMinutes,
        kind: route.kind,
        depth: a.selected,
        sessionId: row.session_id,
        at: row.updated_at,
      });
      if (items.length === 3) break;
      continue;
    }
    const bank = routeBank(database, subject, payload.scope, now);
    const setup = routeSetup(
      JSON.parse(row.setup ?? "null") as StudySetup | null,
      bank.points,
      evidence,
      row.created_at,
      0,
      openingKind(row.opening),
    );
    if (setup.kind === "question") continue;
    seen.push({ subject, payload });
    const { learned } = routeHistory(database, row, payload, subject, evidence);
    for (const [id, at] of Object.entries(priorBatch(database, row, evidence)))
      learned[id] = Math.min(learned[id] ?? at, at);
    const tiers = Object.fromEntries(
      Object.entries(
        pointPriors(database, bank.points, now, setup.depth, { evidence, learned }),
      ).map(([id, p]) => [id, p.tier]),
    );
    const learning = payload.purpose === "learning";
    // 续学入口只估未走完的部分。重新建路线时仍保留已会点，压缩讲解。
    const remaining = learning
      ? bank.points.filter((id) => learned[id] === undefined || tiers[id] !== "known")
      : bank.points;
    const route = buildRoute({
      ...bank,
      points: remaining,
      purpose: payload.purpose ?? "diagnosis",
      ...setup,
      tiers,
      lastBatch: [],
      pins: {},
      factor: paceFactor(database, subject, setup.kind),
    });
    if (!route.now.length && !route.later.length) continue;
    const title = payload.title || row.title;
    items.push({
      title,
      topic: payload.topic || title,
      subject,
      known: route.done.length + bank.points.length - remaining.length,
      total: route.done.length + route.queue.length + bank.points.length - remaining.length,
      remainingMinutes: route.totalMinutes,
      kind: setup.kind,
      depth: setup.depth,
      sessionId: row.session_id,
      at: row.updated_at,
    });
    if (items.length === 3) break;
  }
  return items;
}

export type UnfinishedRoute = ReturnType<typeof listUnfinishedRoutes>[number];

export function routeProbeCap(base: number, budget: number | null) {
  return budget === null ? base : Math.min(base, Math.floor(budget / 3 / PROBE_MINUTES));
}
