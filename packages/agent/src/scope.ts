import {
  GAP_PATTERN,
  gapReview,
  guessPoints,
  POINT_BY_ID,
  POINTS_BY_LEAF,
  PROBE_MINUTES,
  type QuestionKnowledge,
  requestedTopic,
  routeMinutesText,
  type StudySetup,
  type StudyTier,
  teachingUse,
  topicMethods,
  topicScope,
} from "@vesper/core";
import {
  type Database,
  type MessagePart,
  messages,
  questionCounts,
  readQuestionKnowledge,
  type SessionTimer,
  widgets,
} from "@vesper/db";
import { and, desc, eq, sql } from "drizzle-orm";
import { buildRoute, isSplitRoute, type RouteDestination } from "./route.ts";
import {
  continuation,
  learningTimes,
  openingKind,
  routeBank,
  routeHistory,
  routeProbeCap,
  routeSetup,
} from "./route-data.ts";
import {
  answerEvidence,
  automaticPoints,
  DAY_MS,
  type Evidence,
  evidenceForScope,
  isSingle,
  isWrong,
  pointPriors,
  type ScopeRow,
  scopeRows,
} from "./scope-evidence.ts";
import { learningSetup } from "./study-flow.ts";
import { paceFactor } from "./study-time.ts";
import type {
  ScopeGroup,
  ScopeMark,
  ScopePrior,
  ScopeReason,
  ScopeRoute,
  ToolContext,
  ToolDef,
  WidgetPayload,
  WidgetState,
  WidgetView,
} from "./types.ts";
import { createWidget, getWidget } from "./widgets.ts";

const str = (v: unknown) => (typeof v === "string" ? v : "");
const leafOf = (pointId: string) => pointId.split("#")[0] ?? pointId;

export function pointStats(database: Database, ids: string[]) {
  const requested = new Set(ids);
  const out = new Map<string, { n: number; ok: number }>();
  for (const e of answerEvidence(database))
    for (const id of e.ids) {
      if (!requested.has(id)) continue;
      const stat = out.get(id) ?? { n: 0, ok: 0 };
      stat.n++;
      if (e.result === "correct") stat.ok++;
      out.set(id, stat);
    }
  return out;
}

export const statText = (s: { n: number; ok: number } | undefined) =>
  s ? `${s.n} 次作答，整题独立答对 ${s.ok} 次` : "没测过";

/** 缺主考题的细点可用的取证办法：教学草稿里的单步诊断（绑定原题）和缺口核查结论。 */
export function pointDiagnostics(
  bank: readonly {
    id: string;
    paper: string | null;
    number: string | null;
    teaching?: { id: string } | undefined;
  }[],
  pointId: string,
) {
  const use = teachingUse(pointId);
  const review = gapReview(pointId);
  type Diagnostic = { drillId: string; originalId: string | null; 原题: string; 针对: string };
  const drills = use.drills.flatMap((d): Diagnostic[] => {
    if (d.patternId === GAP_PATTERN)
      return [
        {
          drillId: d.id,
          originalId: null,
          原题: "自编（题库里没有考它的题）",
          针对: d.observation,
        },
      ];
    const original = bank.find((q) => q.teaching?.id === d.patternId);
    return original
      ? [
          {
            drillId: d.id,
            originalId: original.id,
            原题: `${original.paper ?? ""} 第${original.number ?? "?"}题`,
            针对: d.observation,
          },
        ]
      : [];
  });
  return {
    drills,
    roles: use.roles,
    ...(review ? { review: `${review.verdict}：${review.action}` } : {}),
  };
}

export function toolDegree(
  database: Database,
  subject: string,
  bank: readonly QuestionKnowledge[] = readQuestionKnowledge(database.sqlite, { subject }),
) {
  const related = new Map<string, Set<string>>();
  for (const q of bank) {
    for (const id of [...q.tested, ...q.methods]) {
      const set = related.get(id) ?? new Set<string>();
      for (const target of q.tested) if (leafOf(target) !== leafOf(id)) set.add(leafOf(target));
      related.set(id, set);
    }
  }
  return new Map([...related].map(([id, s]) => [id, s.size]));
}

/** 标注的方法只在对应解法中使用，同题共现只作为候选。 */
export function toolsOfLeaf(
  database: Database,
  leafId: string,
  bank = readQuestionKnowledge(database.sqlite, { subject: leafId.split("/")[0] ?? "" }),
) {
  const counts = new Map<string, { id: string; n: number; method: number }>();
  for (const q of bank) {
    if (!q.tested.some((id) => leafOf(id) === leafId)) continue;
    for (const id of new Set([...q.methods, ...q.tested])) {
      if (leafOf(id) === leafId) continue;
      const entry = counts.get(id) ?? { id, n: 0, method: 0 };
      entry.n++;
      if (q.methods.includes(id)) entry.method++;
      counts.set(id, entry);
    }
  }
  return [...counts.values()].sort((a, b) => b.method - a.method || b.n - a.n);
}

export function scopeSession(database: Database, sessionId: string) {
  const row = database.sqlite
    .prepare(
      `SELECT subject, setup, timer, phase, archived_from,
              (SELECT parts FROM messages WHERE session_id = sessions.id AND role = 'user'
                ORDER BY seq LIMIT 1) AS opening
         FROM sessions WHERE id=?`,
    )
    .get(sessionId);
  const setup = JSON.parse(String(row?.setup ?? "null")) as StudySetup | null;
  const timer = JSON.parse(String(row?.timer ?? "null")) as SessionTimer | null;
  // 无文字的图片不能猜科目。看图后已建路线的，从路线上的完整细点 id 读取。
  let subject = (row?.subject as string | null) ?? "";
  if (!subject && setup?.version === 2) {
    const active = database.sqlite
      .prepare(
        "SELECT json_extract(payload,'$.scope[0].points[0].id') AS point FROM widgets WHERE session_id=? AND kind='scope' ORDER BY rowid DESC LIMIT 1",
      )
      .get(sessionId);
    subject = POINT_BY_ID.get(str(active?.point))?.subject ?? "";
  }
  return {
    subject: subject || (setup?.version === 2 ? "" : "数学"),
    setup,
    /** 没选类型时，按他开头那句话说的是学还是复习 */
    spoken: openingKind(row?.opening),
    /** 到时间后选的「再学多久」，路线按加过的时间算 */
    extra: timer?.extra ?? 0,
    phase: row?.phase,
    archived: !!row?.archived_from,
  };
}

export function scopePointIds(widget: WidgetView) {
  return [...new Set(widget.payload.scope?.flatMap((g) => g.points.map((p) => p.id)))];
}

export function diagnosticCap(minutes: number | null | undefined) {
  if (minutes === null) return 40;
  if (minutes === undefined) return 12;
  if (minutes < 60) return 6;
  if (minutes < 120) return 12;
  return minutes < 240 ? 20 : 30;
}

function diagnosticQuestions(database: Database, scope: ScopeRow, next?: ScopeRow) {
  if (scope.answered_at === null) return [];
  return database.sqlite
    .prepare(`SELECT w.id, w.question_id, w.event_id, w.status, json_extract(w.state,'$.pending') AS pending FROM widgets w
      LEFT JOIN messages m ON m.id=w.message_id
      WHERE w.session_id=? AND w.rowid>? AND w.rowid<? AND w.created_at>=?
        AND w.kind IN ('choice','multi','blank','essay') AND w.question_id IS NOT NULL
        AND json_extract(w.payload,'$.step') IS NOT 1
        AND (CASE WHEN json_type(w.payload,'$.phase') IS NOT NULL
             THEN json_extract(w.payload,'$.phase')
             ELSE coalesce((SELECT p.phase FROM session_phases p
               WHERE p.session_id=w.session_id AND p.at<=w.created_at
               ORDER BY p.at DESC, p.rowid DESC LIMIT 1), m.phase) END)='diagnose'
      ORDER BY w.created_at, w.rowid`)
    .all(scope.session_id, scope.seq, next?.seq ?? Number.MAX_SAFE_INTEGER, scope.answered_at) as {
    id: string;
    question_id: string;
    event_id: string | null;
    pending: 1 | null;
    status: WidgetView["status"];
  }[];
}

export function diagnosisAttempts(
  database: Database,
  scope: ScopeRow,
  evidence: Evidence[],
  next?: ScopeRow,
) {
  const events = new Map(evidence.map((e) => [e.id, e]));
  return diagnosticQuestions(database, scope, next).map((q) => ({
    ...q,
    evidence: q.event_id ? events.get(q.event_id) : undefined,
  }));
}

function diagnosisFollowUp(
  attempts: ReturnType<typeof diagnosisAttempts>,
  ids: string[],
  marks: Record<string, ScopeMark>,
  reasons: Record<string, ScopeReason>,
) {
  const unresolved: string[] = [];
  const skipped = new Set<string>();
  for (const [index, { evidence }] of attempts.entries()) {
    if (!evidence || !isWrong(evidence) || isSingle(evidence)) continue;
    const involved = evidence.ids.filter((id) => ids.includes(id));
    if (involved.some((id) => marks[id] === "weak" && reasons[id]?.eventId === evidence.id))
      continue;
    const follow = attempts
      .slice(index + 1)
      .find(({ evidence: e }) => e && isSingle(e) && involved.some((id) => e.ids.includes(id)));
    for (const id of involved) {
      if (marks[id]) continue;
      if (follow) skipped.add(id);
      else unresolved.push(id);
    }
  }
  return { followUp: [...new Set(unresolved)].filter((id) => !skipped.has(id)), skipped };
}

function isCarried(scope: WidgetState["scope"], id: string) {
  const reason = scope?.reasons?.[id];
  return !!(reason?.carried || reason?.session || (!reason && scope?.carried?.points.includes(id)));
}

function persistRoute(database: Database, id: string, route: ScopeRoute, expected?: ScopeRoute) {
  const { details, ...stored } = route;
  const condition = expected ? " AND json_extract(state,'$.scope.route')=json(?)" : "";
  database.sqlite
    .prepare(
      `UPDATE widgets SET state=json_set(state,'$.scope.route',json(?)) WHERE id=?${condition}`,
    )
    .run(JSON.stringify(stored), id, ...(expected ? [JSON.stringify(expected)] : []));
}

function routeView(
  database: Database,
  row: ScopeRow,
  groups: ScopeGroup[],
  stored: ScopeRoute,
  session: ReturnType<typeof scopeSession>,
  setup: Pick<ScopeRoute, "kind" | "depth" | "minutes">,
  tiers: Record<string, StudyTier>,
  resume: ReturnType<typeof continuation>,
  retest: Set<string>,
  marks: Record<string, ScopeMark>,
  reasons: Record<string, ScopeReason>,
  measured: Evidence[],
  attempts: ReturnType<typeof diagnosisAttempts>,
  local: Evidence[],
) {
  const learning = (JSON.parse(row.payload) as WidgetPayload).purpose === "learning";
  const bank = routeBank(database, session.subject, groups, row.created_at);
  const assessed = new Set(measured.flatMap((e) => e.ids));
  const ungraded = [...new Set(attempts.filter((q) => !q.evidence).map((q) => q.question_id))];
  if (ungraded.length)
    for (const q of readQuestionKnowledge(database.sqlite, { questionIds: ungraded }))
      for (const id of q.tested) assessed.add(id);
  const taught = learningTimes(
    database,
    { ...row, phase: session.phase },
    bank.points,
    local,
    stored.frozenNow ?? stored.now,
  );
  const changed =
    stored.kind !== setup.kind || stored.depth !== setup.depth || stored.minutes !== setup.minutes;
  const frozen =
    !!session.phase &&
    session.phase !== "diagnose" &&
    (stored.frozenNow !== undefined || stored.now.length > 0 || stored.later.length > 0) &&
    !changed;
  const frozenNow = frozen ? (stored.frozenNow ?? stored.now) : undefined;
  const extended =
    session.extra > (stored.timerExtra ?? 0) &&
    stored.minutes !== null &&
    setup.minutes !== null &&
    setup.minutes > stored.minutes;
  const locked = new Set([
    ...assessed,
    ...Object.keys(taught),
    ...(frozenNow ?? (extended ? stored.now : [])),
  ]);
  const completed = new Set<string>();
  const effective = { ...tiers };
  for (const id of bank.points) {
    const mark = marks[id];
    const reason = reasons[id];
    if (retest.has(id) && !mark) effective[id] = "none";
    if (reason?.carried) continue;
    if (mark === "known" || mark === "inferred") {
      effective[id] = "known";
      if (reason?.result === "correct") completed.add(id);
    } else if (mark === "weak" || mark === "partial" || mark === "hinted") {
      effective[id] = "weak";
    }
    const taughtAt = taught[id];
    if (
      taughtAt !== undefined &&
      local.some(
        (e) =>
          e.at >= taughtAt &&
          e.result === "correct" &&
          !isWrong(e) &&
          e.ids.includes(id) &&
          (e.phase === "teach" || e.phase === "practice" || e.phase === undefined),
      )
    )
      completed.add(id);
  }
  const { now, later, ...details } = buildRoute({
    ...bank,
    purpose: learning ? "learning" : "diagnosis",
    ...setup,
    tiers: effective,
    lastBatch: resume?.confirm ?? [],
    pins: { ...Object.fromEntries([...retest].map((id) => [id, "now"] as const)), ...stored.pins },
    locked: [...locked],
    assessed: [...assessed],
    spent: attempts.length * PROBE_MINUTES,
    frozen,
    factor: paceFactor(database, session.subject, setup.kind),
  });
  return {
    ...setup,
    now,
    later,
    pins: stored.pins,
    ...(frozenNow ? { frozenNow } : {}),
    ...(session.extra ? { timerExtra: session.extra } : {}),
    ...(!learning && stored.warmup?.length ? { warmup: stored.warmup } : {}),
    details: {
      ...details,
      completed: (details.budget === null ? [...now, ...details.done] : now).filter(
        (id) => completed.has(id) || (reasons[id]?.carried && tiers[id] === "known"),
      ),
      ...(session.setup?.minutes === undefined && details.budget !== null
        ? { assumedTime: true }
        : {}),
      ...(resume ? { resume } : {}),
    },
  } satisfies ScopeRoute;
}

function saveRouteIfChanged(
  database: Database,
  id: string,
  route: ScopeRoute,
  activeRoute: ScopeRoute,
) {
  const { details: _view, ...computed } = route;
  const { details: _storedView, ...stored } = activeRoute;
  if (JSON.stringify(computed) !== JSON.stringify(stored))
    persistRoute(database, id, computed, stored);
}

function deriveScope(
  database: Database,
  w: WidgetView,
  row: ScopeRow,
  next: ScopeRow | undefined,
  local: Evidence[],
  all: Evidence[],
  session: ReturnType<typeof scopeSession>,
  writeRoute: boolean,
) {
  const scope = w.state?.scope;
  const ids = scopePointIds(w);
  const marks: Record<string, ScopeMark> = {};
  const reasons: Record<string, ScopeReason> = {};
  const prior: Record<string, ScopePrior> = {};
  const auto: NonNullable<NonNullable<WidgetState["scope"]>["auto"]> = {};
  const fixed = !!w.payload.arrangementVersion;
  const learning =
    w.payload.purpose === "learning" &&
    !(fixed && w.payload.probeCap && session.phase === "diagnose");
  if (fixed && learning)
    return { widget: w, attempts: [], followUp: [], warm: [], overBudget: false };
  const retest = new Set(learning ? [] : scope?.retest);
  const events = new Map(all.map((e) => [e.id, e]));
  const activeRoute = scope?.route && !session.archived ? scope.route : undefined;
  const past = activeRoute
    ? all.filter((e) => e.session_id !== row.session_id || e.at < row.created_at)
    : all;
  const setup = activeRoute
    ? routeSetup(session.setup, ids, past, row.created_at, session.extra, session.spoken)
    : undefined;
  const history = setup ? routeHistory(database, row, w.payload, session.subject, all) : undefined;
  const priors = setup
    ? pointPriors(database, ids, row.created_at, setup.depth, {
        evidence: past,
        ...(history ? { learned: history.learned } : {}),
      })
    : undefined;
  const tiers: Record<string, StudyTier> = Object.fromEntries(
    ids.map((id) => {
      const p = priors?.[id];
      const initial = scope?.prior?.[id];
      // 原作答改判时撤回带入结论，留给这次重新确认。
      const corrected =
        initial?.eventId && p?.eventId === initial.eventId && p.result !== initial.result;
      return [id, corrected ? "none" : (p?.tier ?? "none")];
    }),
  );
  if (learning) {
    const resume = continuation(history?.last, tiers);
    if (resume) resume.confirm = [];
    const route =
      activeRoute && setup
        ? routeView(
            database,
            row,
            w.payload.scope ?? [],
            activeRoute,
            session,
            setup,
            tiers,
            resume,
            retest,
            marks,
            reasons,
            [],
            [],
            local,
          )
        : undefined;
    if (route && activeRoute && writeRoute) saveRouteIfChanged(database, w.id, route, activeRoute);
    const widget: WidgetView = {
      ...w,
      state: { scope: { marks, prior: priors ?? {}, ...(route ? { route } : {}) } },
    };
    return { widget, attempts: [], followUp: [], warm: [], overBudget: false };
  }
  const evidence = evidenceForScope(local, row, next);
  const automatic = automaticPoints(evidence);
  const attempts = diagnosisAttempts(database, row, evidence, next);
  const warmupPoints = activeRoute?.warmup ?? [];
  const tested = new Map(
    readQuestionKnowledge(database.sqlite, {
      questionIds: [...new Set(attempts.map((q) => q.question_id))],
    }).map((q) => [q.id, q.tested]),
  );
  const warmupFailed = new Set(
    warmupPoints.filter((id) => {
      const latest = attempts.findLast((q) => q.evidence?.ids.includes(id));
      return !!latest?.evidence && isWrong(latest.evidence);
    }),
  );
  for (const id of warmupFailed) tiers[id] = "none";
  const resume = continuation(history?.last, tiers);
  const confirming = new Set(resume?.confirm);
  const valid = (eventId: string, result: Evidence["result"] | undefined) =>
    events.get(eventId)?.result === result && events.has(eventId);
  for (const id of ids) {
    const historical = priors?.[id] ?? scope?.prior?.[id];
    if (
      historical &&
      historical.tier !== "none" &&
      (!activeRoute || tiers[id] !== "none") &&
      (!historical.eventId || valid(historical.eventId, historical.result)) &&
      historical.supporting?.every((e) => valid(e.eventId, e.result)) !== false
    )
      prior[id] = historical;
    const stored = scope?.marks?.[id];
    const reason = scope?.reasons?.[id];
    const carried = isCarried(scope, id);
    const last = evidence.findLast((e) => e.ids.includes(id));
    // 老存档的界面仍可展示整题证据。H7 的多点错题没有细点结论。
    if (last) auto[id] = last.result;
    if (warmupFailed.has(id)) continue;
    if (
      stored &&
      !carried &&
      !reason?.automatic &&
      !reason?.unmeasured &&
      (!reason?.eventId || valid(reason.eventId, reason.result))
    ) {
      marks[id] = stored;
      if (reason) reasons[id] = reason;
      continue;
    }
    const found = automatic.get(id);
    if (found) {
      const { e, mark } = found;
      marks[id] = mark;
      reasons[id] = {
        text: e.unknown ? "这题选了不会" : "本次作答",
        eventId: e.id,
        result: e.result,
      };
    } else if (
      activeRoute &&
      (prior[id]?.tier === "known" || prior[id]?.tier === "weak") &&
      !retest.has(id) &&
      !confirming.has(id)
    ) {
      const p = prior[id];
      marks[id] = p.tier === "known" ? "known" : "weak";
      reasons[id] = {
        text: p.why ?? "",
        carried: true,
        ...(p.sessionId ? { session: p.sessionId } : {}),
        ...(p.eventId ? { eventId: p.eventId } : {}),
        ...(p.result ? { result: p.result } : {}),
      };
    } else if (
      !activeRoute &&
      stored &&
      carried &&
      !retest.has(id) &&
      (!historical || prior[id]) &&
      (!reason?.eventId || valid(reason.eventId, reason.result))
    ) {
      marks[id] = stored;
      if (reason) reasons[id] = { ...reason, carried: true };
    } else {
      const unmeasured = reason?.unmeasured ? reason.text : scope?.unmeasured?.[id];
      if (unmeasured) {
        marks[id] = "skip";
        reasons[id] = { text: unmeasured };
      }
    }
  }
  const { followUp, skipped } = diagnosisFollowUp(attempts, ids, marks, reasons);
  for (const id of skipped) {
    marks[id] = "skip";
    reasons[id] = { text: "多点题未能确定此处，已另测一道单点题。" };
  }
  const route = fixed
    ? activeRoute
    : activeRoute && setup
      ? routeView(
          database,
          row,
          w.payload.scope ?? [],
          activeRoute,
          session,
          setup,
          tiers,
          resume,
          retest,
          marks,
          reasons,
          evidence,
          attempts,
          local,
        )
      : undefined;
  if (!fixed && route && activeRoute && writeRoute)
    saveRouteIfChanged(database, w.id, route, activeRoute);
  const split = !!route && isSplitRoute(route.kind, route.minutes);
  const selected =
    fixed && route
      ? route.now
      : split
        ? route.now
        : route?.details
          ? [...route.details.queue, ...route.details.done]
          : ids;
  const decided = selected.filter((id) => marks[id]).length;
  const cap = diagnosticCap(route ? route.minutes : session.setup?.minutes);
  const progress = {
    asked: attempts.length,
    answered: attempts.filter((q) => q.status === "answered").length,
    cap: w.payload.probeCap ?? routeProbeCap(cap, route?.details?.budget ?? null),
    left: selected.length - decided,
    decided,
    total: selected.length,
  };
  const widget: WidgetView = {
    ...w,
    state: {
      ...w.state,
      scope: { ...scope, marks, reasons, auto, prior, progress, ...(route ? { route } : {}) },
    },
  };
  // 热身：上次学会、隔了一天以上的点，这次还没出过题的
  const asked = new Set(attempts.flatMap((q) => tested.get(q.question_id) ?? []));
  const warm =
    !fixed && split && (route.minutes ?? 0) >= 30
      ? warmupPoints.filter(
          (id) => tiers[id] === "known" && !retest.has(id) && !asked.has(id) && !auto[id],
        )
      : [];
  const budget = w.payload.probeBudget;
  const overBudget =
    budget &&
    budget.limit !== null &&
    Number(
      database.sqlite
        .prepare(
          "SELECT coalesce(sum(seconds),0) AS s FROM study_time WHERE session_id=? AND phase='diagnose'",
        )
        .get(row.session_id)?.s,
    ) /
      60 +
      budget.next >
      budget.limit + 1e-8;
  return {
    widget,
    attempts,
    overBudget,
    followUp: followUp.filter((id) => selected.includes(id)),
    warm,
  };
}

function scopeEvidence(database: Database, sessionId: string, list: WidgetView[]) {
  const local = answerEvidence(database, sessionId);
  const shared = list.some(
    (w) =>
      w.state?.scope?.route ||
      Object.values(w.state?.scope?.reasons ?? {}).some((r) => r.carried || r.session) ||
      Object.values(w.state?.scope?.prior ?? {}).some((p) => p.eventId),
  );
  return {
    local,
    all: shared ? answerEvidence(database) : local,
    session: scopeSession(database, sessionId),
  };
}

export function withScopeAuto(database: Database, sessionId: string, list: WidgetView[]) {
  if (!list.some((w) => w.kind === "scope")) return list;
  const rows = scopeRows(database, sessionId);
  const { local, all, session } = scopeEvidence(database, sessionId, list);
  return list.map((w) => {
    if (w.kind !== "scope") return w;
    const index = rows.findIndex((row) => row.id === w.id);
    const row = rows[index];
    return row
      ? deriveScope(
          database,
          w,
          row,
          rows[index + 1],
          local,
          all,
          session,
          index === rows.length - 1,
        ).widget
      : w;
  });
}

async function scopeProgress(database: Database, sessionId: string) {
  const row = scopeRows(database, sessionId).at(-1);
  if (!row) return;
  const w = await getWidget(database, row.id);
  if (!w) return;
  const { local, all, session } = scopeEvidence(database, sessionId, [w]);
  return deriveScope(database, w, row, undefined, local, all, session, true);
}

export async function diagnosisProgress(database: Database, sessionId: string) {
  if (learningSetup(scopeSession(database, sessionId).setup)) return;
  const status = await scopeProgress(database, sessionId);
  if (status?.widget.payload.probeCap && scopeSession(database, sessionId).phase === "diagnose")
    return status;
  return status?.widget.payload.purpose === "learning" ? undefined : status;
}

export function probePointIds(widget: WidgetView) {
  if (widget.payload.probeCap) return widget.state?.scope?.route?.now ?? [];
  if (widget.payload.purpose === "learning") return [];
  const route = widget.state?.scope?.route;
  return route && isSplitRoute(route.kind, route.minutes)
    ? route.now
    : route?.details
      ? [...route.details.queue, ...route.details.done]
      : scopePointIds(widget);
}

export async function currentScope(ctx: Pick<ToolContext, "database" | "sessionId">) {
  return (await scopeProgress(ctx.database, ctx.sessionId))?.widget;
}

/** 只有已确认的全会全面摸底安排才会给学习路线写入重测范围。 */
export function arrangedRetest(widget: WidgetView) {
  return !!(widget.payload.arrangementVersion && widget.state?.scope?.retest?.length);
}

export function diagnosisStop(status: Awaited<ReturnType<typeof diagnosisProgress>>) {
  const progress = status?.widget.state?.scope?.progress;
  if (!status || !progress) return;
  // 上限按发出题数计算，断线接回最后一道时仍要等本题作答、判分。
  if (
    arrangedRetest(status.widget) &&
    status.attempts.some((q) => q.status === "open" || q.pending)
  )
    return;
  if (status.overBudget) return "剩余测底时间不够下一题";
  if (!progress.left && !status.warm.length) return "这次要测的点都有结论了";
  const route = status.widget.state?.scope?.route?.details;
  if (
    route?.budget !== null &&
    route?.budget !== undefined &&
    route.teachingMinutes >= route.budget
  )
    return "这次的讲练时间已排满";
  if (progress.asked >= progress.cap) return `已到 ${progress.cap} 题上限`;
  if (status.attempts.slice(-3).filter((q) => q.evidence && isWrong(q.evidence)).length === 3)
    return "已连续 3 题做不出来";
}

function latestStudentText(ctx: ToolContext) {
  const latest = ctx.database.sqlite
    .prepare(
      "SELECT parts FROM messages WHERE session_id=? AND role='user' ORDER BY seq DESC LIMIT 1",
    )
    .get(ctx.sessionId);
  const parts = JSON.parse(String(latest?.parts ?? "[]")) as MessagePart[];
  return parts
    .flatMap((p) => {
      if (p.type === "text") return [p.text];
      if (p.type !== "answer") return [];
      // 控件作答消息还含题面和正确选项，只读学生填写的原文。
      const row = ctx.database.sqlite
        .prepare("SELECT state FROM widgets WHERE session_id=? AND id=?")
        .get(ctx.sessionId, p.widgetId);
      const state = JSON.parse(String(row?.state ?? "null")) as WidgetState | null;
      return [state?.text ?? "", ...(state?.choice ?? [])];
    })
    .join("\n");
}

export async function prepareScopePlan(ctx: ToolContext, studentEnded = false) {
  const status = await diagnosisProgress(ctx.database, ctx.sessionId);
  if (!status) return;
  const { widget } = status;
  if (status.attempts.some((q) => q.status === "open" || q.pending))
    return { isError: true, output: "先完成上一道测底题的作答和判分。" };
  const remaining = probePointIds(widget).filter((id) => !widget.state?.scope?.marks[id]);
  const pending = [...new Set([...status.warm, ...remaining])];
  if (!pending.length) return;
  const stopped = diagnosisStop(status);
  const student =
    !stopped &&
    (studentEnded ||
      /今天到这里|先到这里|到此为止|提前结束|时间到了|结束测底|直接给(?:我)?(?:摸底|现状)?报告|(?:^|[，。！？、\s])(?:(?:已经|这次|今天|测)?够了|(?:不用|不要|不必|别)(?:再|继续)?测了?)(?:$|[，。！？、\s])/.test(
        latestStudentText(ctx),
      ));
  if (!stopped && !student)
    return {
      output: { 待交代: pending, 说明: "还有待测的点，先用 next_probe。" },
      isError: true,
    };
  const raw = ctx.database.sqlite.prepare("SELECT state FROM widgets WHERE id=?").get(widget.id);
  const scope = (JSON.parse(String(raw?.state ?? "null")) as WidgetState | null)?.scope;
  const marks = { ...scope?.marks };
  const reasons = { ...scope?.reasons };
  const unmeasured = { ...scope?.unmeasured };
  const text = student ? "学生提前结束。" : `${stopped}。`;
  for (const id of remaining) {
    // 重测未完成时保留历史依据，撤销后仍可恢复。
    if (isCarried(scope, id) || scope?.retest?.includes(id)) unmeasured[id] = text;
    else {
      marks[id] = "skip";
      reasons[id] = { text, unmeasured: true };
    }
  }
  ctx.database.sqlite
    .prepare(
      `UPDATE widgets SET state=json_set(coalesce(state,'{}'), '$.scope.marks', json(?),
      '$.scope.reasons', json(?), '$.scope.unmeasured', json(?)) WHERE id=?`,
    )
    .run(JSON.stringify(marks), JSON.stringify(reasons), JSON.stringify(unmeasured), widget.id);
  const updated = await currentScope(ctx);
  if (updated) ctx.emit({ type: "widget", widget: updated, update: true });
}

export async function retestScopePoint(
  database: Database,
  widgetId: string,
  pointId: string,
  on: boolean,
) {
  const row = database.sqlite
    .prepare("SELECT session_id FROM widgets WHERE id=? AND kind='scope'")
    .get(widgetId);
  if (!row) throw new Error("找不到测底导图");
  const sessionId = String(row.session_id);
  if (scopeSession(database, sessionId).archived) throw new Error("存档会话只读");
  const original = await getWidget(database, widgetId);
  const [effective] = original ? withScopeAuto(database, sessionId, [original]) : [];
  if (original?.payload.purpose === "learning") throw new Error("学习路线不支持重测");
  const scope = effective?.state?.scope;
  if (
    !effective ||
    !scopePointIds(effective).includes(pointId) ||
    (!scope?.reasons?.[pointId]?.carried && !scope?.retest?.includes(pointId))
  )
    throw new Error("只能重测带入结论的细点");
  const state = database.sqlite.prepare("SELECT state FROM widgets WHERE id=?").get(widgetId);
  const stored = JSON.parse(String(state?.state ?? "{}")) as WidgetState;
  const retest = new Set(stored.scope?.retest);
  if (on) retest.add(pointId);
  else retest.delete(pointId);
  database.sqlite
    .prepare("UPDATE widgets SET state=json_set(state, '$.scope.retest', json(?)) WHERE id=?")
    .run(JSON.stringify([...retest]), widgetId);
  const updated = await getWidget(database, widgetId);
  const [view] = updated ? withScopeAuto(database, sessionId, [updated]) : [];
  if (!view) throw new Error("找不到测底导图");
  return view;
}

function routeReport(widget: WidgetView) {
  const route = widget.state?.scope?.route;
  const details = route?.details;
  if (!route || !details) return {};
  const label = (id: string) => ({
    id,
    名称: POINT_BY_ID.get(id)?.name ?? id,
    ...(widget.payload.purpose === "learning"
      ? { 讲法: details.compressible?.includes(id) ? "压缩讲解，一两句加一个你来一步" : "先讲后练" }
      : { 结论: widget.state?.scope?.marks[id] ?? "待测" }),
  });
  const resume = details.resume;
  const minutes = widget.payload.arrangementVersion ? (n: number) => `${n} 分钟` : routeMinutesText;
  return {
    路线: {
      整体: minutes(details.totalMinutes),
      这次: route.now.map(label),
      这次预计: minutes(details.thisMinutes),
      以后: route.later.map(label),
      以后预计: minutes(details.laterMinutes),
      以后还有: route.later.length,
      已会: details.done.map(label),
      计划优先: route.now.filter((id) => !details.completed.includes(id)).map(label),
      ...(!widget.payload.arrangementVersion
        ? { 占近年真题分: `${Math.round(details.share * 100)}%` }
        : {}),
      大概还要几次: details.sessionsLeft,
      ...(resume
        ? {
            上次: {
              学过: resume.learned,
              已会: resume.mastered,
              ...(widget.payload.purpose === "learning"
                ? {}
                : { 没确认: resume.confirm.map(label) }),
            },
          }
        : {}),
      ...(route.later[0] ? { 下次从这里接上: label(route.later[0]) } : {}),
    },
  };
}

export async function setScopeRoutePin(
  database: Database,
  widgetId: string,
  pointId: string,
  to: RouteDestination | null,
) {
  const row = database.sqlite
    .prepare("SELECT session_id FROM widgets WHERE id=? AND kind='scope'")
    .get(widgetId);
  if (!row) throw new Error("找不到路线");
  const sessionId = String(row.session_id);
  if (scopeSession(database, sessionId).archived) throw new Error("存档会话只读");
  const original = await getWidget(database, widgetId);
  const [effective] = original ? withScopeAuto(database, sessionId, [original]) : [];
  if (original?.payload.arrangementVersion) throw new Error("请从学习安排调整范围");
  const route = effective?.state?.scope?.route;
  if (
    !effective ||
    !route ||
    !isSplitRoute(route.kind, route.minutes) ||
    !route.details?.queue.includes(pointId)
  )
    throw new Error("只能调整路线中的待学细点");
  const raw = database.sqlite.prepare("SELECT state FROM widgets WHERE id=?").get(widgetId);
  const stored = (JSON.parse(String(raw?.state ?? "null")) as WidgetState | null)?.scope?.route;
  if (!stored) throw new Error("找不到路线");
  const pins = { ...stored.pins };
  if (to === null) delete pins[pointId];
  else pins[pointId] = to;
  persistRoute(database, widgetId, { ...stored, pins });
  const updated = await getWidget(database, widgetId);
  const [view] = updated ? withScopeAuto(database, sessionId, [updated]) : [];
  if (!view) throw new Error("找不到路线");
  return view;
}

/** 开头热身最多几道，5 分钟内 */
const WARMUP_MAX = 3;

const MARKS: ScopeMark[] = ["known", "weak", "inferred", "skip", "hinted", "partial", "uncertain"];

export function buildScopeTools(): ToolDef[] {
  // biome-ignore lint/suspicious/noExplicitAny: 每个工具的参数类型不同
  const tools: ToolDef<any>[] = [
    {
      name: "find_points",
      description:
        "把一个概念、一道题里用到的方法、或者学生说的「我不会 xx」对到细知识点：返回细知识点 id、所属考点、通用度、学生做过几题对几题。学生拿一道具体的题来问时，先用它把题目涉及的知识点找全。",
      parameters: {
        type: "object",
        properties: {
          terms: {
            type: "array",
            items: { type: "string" },
            description: '要找的概念，一个一项，比如 ["极坐标", "二重积分 对称性", "变限积分求导"]',
          },
          subject: { type: "string" },
        },
        required: ["terms"],
      },
      summary: (a: { terms?: string[] }) => `找知识点 · ${(a.terms ?? []).join("、")}`,
      run: async (ctx, a: { terms?: string[]; subject?: string }) => {
        const subject = str(a.subject) || scopeSession(ctx.database, ctx.sessionId).subject;
        if (!subject)
          return { isError: true, output: "【证据不足】先从原题或附件核对科目，再指定 subject。" };
        const found = new Map<string, string>();
        for (const t of (a.terms ?? []).map(str).filter(Boolean).slice(0, 10)) {
          const words = t.split(/\s+/).filter(Boolean);
          // 名字或别名里同时含有这一项的所有词
          for (const p of [...POINT_BY_ID.values()]) {
            if (p.subject !== subject) continue;
            const names = [p.name, ...p.aliases];
            if (names.some((n) => words.every((w) => n.includes(w)))) found.set(p.id, t);
          }
          for (const p of guessPoints(subject, t)) found.set(p.id, t);
        }
        if (!found.size) return { output: "没找到对应的细知识点，换个说法（用教材里的叫法）" };
        const ids = [...found.keys()].slice(0, 30);
        const stats = pointStats(ctx.database, ids);
        const degree = toolDegree(ctx.database, subject);
        return {
          output: ids.map((id) => {
            const p = POINT_BY_ID.get(id);
            return {
              细知识点: p?.name,
              id,
              考点: leafOf(id).split("/").slice(-2).join(" · "),
              对应: found.get(id),
              通用度: degree.get(id) ?? 0,
              学生做过: statText(stats.get(id)),
            };
          }),
        };
      },
    },
    {
      name: "show_scope",
      description:
        "程序按学习情况生成路线。从零学习只排教学路线，不测底、不问范围、不结束回合，接着 plan_init。仅诊断用途才画测底导图：按考点分组列出细知识点，包括这个主题本身的考点（core）和做题要用到的别的考点的工具知识点（tool）。学生可以确认或者说要调整。调用后这一回合结束。历史已会、已知不会的点直接带入，学生要求重测的点填 retest。确认后用 next_probe 选题；作答会自动更新结论。",
      parameters: {
        type: "object",
        properties: {
          title: {
            type: "string",
            description: "这次的主题，比如「二重积分」「这道题：2016 数一 T15」",
          },
          topic: {
            type: "string",
            description: "整章或专题填开场资料或 exam_focus 里的范围；单题留空",
          },
          points: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string", description: "细知识点 id" },
                role: { type: "string", enum: ["core", "tool"] },
                why: {
                  type: "string",
                  description: "为什么要学或测它，一句话（「高频」「到处要用」「你上次错过」）",
                },
              },
              required: ["id"],
            },
          },
          question: { type: "string", description: "仅诊断用途的范围确认问题" },
          retest: {
            type: "array",
            items: { type: "string" },
            description: "只用于诊断，学生点名要求重测的细点 id",
          },
        },
        required: ["title"],
      },
      summary: (a: { points?: unknown[] }) => `给出范围 · ${a.points?.length ?? 0} 个知识点`,
      run: async (
        ctx,
        a: {
          title: string;
          topic?: string;
          points?: { id: string; role?: string; why?: string }[];
          question?: string;
          retest?: string[];
        },
      ) => {
        const session = scopeSession(ctx.database, ctx.sessionId);
        const learning = learningSetup(session.setup);
        const groups = new Map<string, ScopeGroup>();
        const bad: string[] = [];
        const candidates = [...(a.points ?? [])];
        const byPoint = POINT_BY_ID.get(candidates[0]?.id ?? "")?.subject;
        const byName =
          session.subject || byPoint
            ? []
            : ["数学", "408"].filter(
                (s) => topicScope(s, str(a.topic) || str(a.title)).points.length,
              );
        const subject = session.subject || byPoint || (byName.length === 1 ? byName[0] : "");
        if (!subject)
          return {
            isError: true,
            output: "【证据不足】先从原题或附件核对科目，用 find_points 指定 subject 核对细点。",
          };
        const lastUser = await ctx.database.db
          .select({ parts: messages.parts })
          .from(messages)
          .where(and(eq(messages.sessionId, ctx.sessionId), eq(messages.role, "user")))
          .orderBy(desc(messages.seq))
          .get();
        const request =
          lastUser?.parts
            .flatMap((p) => (p.type === "text" || p.type === "answer" ? [p.text] : []))
            .join("\n") ?? "";
        const named = requestedTopic(subject, request);
        const catalog = topicScope(subject, named || a.topic || a.title);
        const coreIds = new Set(catalog.points.map((p) => p.id));
        if (a.topic || catalog.points.length) {
          if (!catalog.points.length)
            return {
              output: `请先确认范围：${catalog.choices.join("、") || a.topic}`,
              isError: true,
            };
          const bank = learning ? [] : readQuestionKnowledge(ctx.database.sqlite, { subject });
          const counts = questionCounts(bank);
          const required = [];
          for (const p of catalog.points) {
            if (learning) {
              required.push({ id: p.id, role: "core" });
              continue;
            }
            const count = counts.tested.get(p.id) ?? 0;
            const diag = count ? undefined : pointDiagnostics(bank, p.id);
            const extra = diag?.drills.length
              ? `，可用单步诊断 ${diag.drills.map((d) => d.drillId).join("、")}`
              : diag?.review
                ? `，${diag.review.split("：")[0]}`
                : "";
            required.push({
              id: p.id,
              role: "core",
              why: count ? `主考题 ${count} 道` : `缺主考标注题${extra}`,
            });
          }
          candidates.unshift(...required);
          for (const item of topicMethods(catalog.points.map((p) => p.id))) {
            candidates.push({
              id: item.id,
              role: "tool",
              why: `相关解法：${item.适用考法.join("、")}`,
            });
          }
        }
        for (const it of candidates) {
          const p = POINT_BY_ID.get(str(it.id));
          if (!p) {
            bad.push(str(it.id));
            continue;
          }
          const leaf = leafOf(p.id);
          const role = coreIds.size
            ? coreIds.has(p.id)
              ? "core"
              : "tool"
            : it.role === "tool"
              ? "tool"
              : "core";
          if (role === "tool" && groups.get(`core|${leaf}`)?.points.some((x) => x.id === p.id))
            continue;
          if (role === "core") {
            const tools = groups.get(`tool|${leaf}`);
            if (tools) {
              tools.points = tools.points.filter((point) => point.id !== p.id);
              if (!tools.points.length) groups.delete(`tool|${leaf}`);
            }
          }
          const key = `${role}|${leaf}`;
          const g = groups.get(key) ?? {
            leaf,
            name: leaf.split("/").pop() ?? leaf,
            role,
            points: [],
          };
          if (!g.points.some((x) => x.id === p.id))
            g.points.push({ id: p.id, name: p.name, ...(str(it.why) ? { why: str(it.why) } : {}) });
          groups.set(key, g);
        }
        if (bad.length)
          return {
            output: `这些不是细知识点 id：${bad.join("、")}。用 exam_focus 或 find_points 给的 id。`,
            isError: true,
          };
        if (!groups.size) return { output: "至少一个细知识点", isError: true };
        // 本身的考点在前；同一考点里按考纲顺序
        const order = (id: string) =>
          (POINTS_BY_LEAF.get(leafOf(id)) ?? []).findIndex((p) => p.id === id);
        const scope = [...groups.values()]
          .map((g) => ({ ...g, points: g.points.sort((x, y) => order(x.id) - order(y.id)) }))
          .sort((x, y) => (x.role === y.role ? 0 : x.role === "core" ? -1 : 1));
        const topic = catalog.points.length ? named || str(a.topic) || str(a.title) : undefined;
        const ids = [...new Set(scope.flatMap((g) => g.points.map((p) => p.id)))];
        const now = ctx.now();
        const all = learning ? [] : answerEvidence(ctx.database);
        const setup = routeSetup(session.setup, ids, all, now, session.extra, session.spoken);
        const route: ScopeRoute = { ...setup, now: [], later: [], pins: {} };
        const payload: WidgetPayload = {
          purpose: learning ? "learning" : "diagnosis",
          stem: learning ? "学习路线" : str(a.question) || "就测这些吗？",
          title: named || str(a.title),
          ...(topic ? { topic } : {}),
          scope,
        };
        if (learning) {
          const widget = await createWidget(
            ctx.database,
            {
              sessionId: ctx.sessionId,
              messageId: ctx.messageId,
              kind: "scope",
              questionId: null,
              payload,
              state: { scope: { marks: {}, route } },
            },
            now,
          );
          const view = (await currentScope(ctx)) ?? widget;
          ctx.emit({ type: "widget", widget: view });
          return {
            output: {
              说明:
                session.phase === "plan"
                  ? "按这次的点直接 plan_init，不测底、不热身。"
                  : "学习路线已就绪。无需确认范围，不测底、不热身。用 set_phase 进入 plan，按这次的点 plan_init。",
              ...routeReport(view),
            },
          };
        }
        const { learned, last } = routeHistory(
          ctx.database,
          { seq: Number.MAX_SAFE_INTEGER, session_id: ctx.sessionId, created_at: now },
          payload,
          subject,
          all,
        );
        const priors = pointPriors(ctx.database, ids, now, setup.depth, { evidence: all, learned });
        const prior: Record<string, ScopePrior> = {};
        const marks: Record<string, ScopeMark> = {};
        const reasons: Record<string, ScopeReason> = {};
        const retest: string[] = [];
        for (const [id, p] of Object.entries(priors)) {
          if (p.tier === "none") continue;
          prior[id] = p;
          if (p.tier === "likely") continue;
          marks[id] = p.tier;
          reasons[id] = {
            text: p.why ?? "",
            carried: true,
            ...(p.eventId ? { eventId: p.eventId } : {}),
            ...(p.sessionId ? { session: p.sessionId } : {}),
            ...(p.result ? { result: p.result } : {}),
          };
          if (Array.isArray(a.retest) && a.retest.includes(id)) retest.push(id);
        }
        if (isSplitRoute(setup.kind, setup.minutes) && (setup.minutes ?? 0) >= 30) {
          const { importance } = routeBank(ctx.database, subject, scope, now);
          const warmup = ids
            .filter(
              (id) =>
                priors[id]?.tier === "known" &&
                last?.points.includes(id) &&
                now - (priors[id]?.at ?? now) >= DAY_MS &&
                !retest.includes(id),
            )
            .sort((x, y) => (importance[y]?.score ?? 0) - (importance[x]?.score ?? 0))
            .slice(0, WARMUP_MAX);
          if (warmup.length) route.warmup = warmup;
        }
        const widget = await createWidget(
          ctx.database,
          {
            sessionId: ctx.sessionId,
            messageId: ctx.messageId,
            kind: "scope",
            questionId: null,
            payload,
            state: { scope: { marks, reasons, prior, retest, route } },
          },
          now,
        );
        const [view] = withScopeAuto(ctx.database, ctx.sessionId, [widget]);
        ctx.emit({ type: "widget", widget: view ?? widget });
        const effective = view?.state?.scope;
        const count = (tier: ScopePrior["tier"]) =>
          ids.filter((id) => (effective?.prior?.[id]?.tier ?? "none") === tier).length;
        const pending = probePointIds(view ?? widget).filter((id) => !effective?.marks[id]);
        return {
          output: {
            说明: "测底范围已给学生，等他确认；确认后用 next_probe。",
            控件: widget.id,
            四档: {
              已会: count("known"),
              已知不会: count("weak"),
              大概会: count("likely"),
              没测过: count("none"),
            },
            这次测: retest,
            待测: pending,
            ...(route.warmup
              ? { 热身: route.warmup.map((id) => POINT_BY_ID.get(id)?.name ?? id) }
              : {}),
            ...routeReport(view ?? widget),
            ...(session.setup?.minutes === undefined
              ? { 时间安排: "暂按 1 小时排，可以改学习设置。" }
              : {}),
          },
          terminal: true,
        };
      },
    },
    {
      name: "scope_report",
      description: "读取学习路线的这次、以后和各点讲法。诊断用途另返回测底结论和依据。",
      parameters: { type: "object", properties: {} },
      summary: () => "查看本次路线",
      run: async (ctx) => {
        const w = await currentScope(ctx);
        if (!w) return { output: "还没有范围，请用 show_scope" };
        if (w.payload.purpose === "learning" && !w.state?.scope?.progress)
          return { output: { 专题: w.payload.title, ...routeReport(w) } };
        const evidence = answerEvidence(ctx.database, ctx.sessionId);
        return {
          output: {
            专题: w?.payload.title,
            ...routeReport(w),
            ...(w.state?.scope?.carried
              ? {
                  接着上次: `带入会话 ${w.state.scope.carried.sessionId} 的 ${w.state.scope.carried.points.length} 项结论`,
                }
              : {}),
            细点: w?.payload.scope?.flatMap((g) =>
              g.points.map((p) => ({
                id: p.id,
                名称: p.name,
                结论: w.state?.scope?.marks[p.id] ?? "待验证",
                预判: w.state?.scope?.prior?.[p.id]?.tier,
                判断依据:
                  w.state?.scope?.reasons?.[p.id]?.text ?? w.state?.scope?.prior?.[p.id]?.why,
                关联作答: w.state?.scope?.reasons?.[p.id]?.eventId,
                引用步骤: w.state?.scope?.reasons?.[p.id]?.quote,
                近期作答: evidence
                  .filter((e) => e.ids.includes(p.id))
                  .slice(-3)
                  .map((e) => ({
                    eventId: e.id,
                    questionId: e.question_id,
                    result: e.result,
                    学生文字: e.answer_text?.slice(0, 600),
                    ...(e.route ? { 采用解法: e.route.signal } : {}),
                    选项: e.answer_choice,
                    at: e.at,
                  })),
              })),
            ),
            最近作答: evidence
              .slice(-3)
              .map((e) => ({ eventId: e.id, questionId: e.question_id, result: e.result })),
          },
        };
      },
    },
    {
      name: "scope_mark",
      description:
        "仅在诊断范围里按实际作答证据修正例外。单点做错或不会已有自动结论，不重复标。多点答错需引用实际步骤才能标 weak。发现蒙对可标 uncertain。其余可标 inferred、partial、hinted 或 skip，写清依据。",
      parameters: {
        type: "object",
        properties: {
          marks: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                mark: { type: "string", enum: MARKS },
                reason: { type: "string", description: "具体到学生哪一步，或说明跳过原因" },
                quote: {
                  type: "string",
                  description: "多点题判不会时引用学生的实际步骤，手写和拍照可引用图中的文字",
                },
                eventId: { type: "string", description: "scope_report 提供的作答 ID，可关联改判" },
              },
              required: ["id", "mark", "reason"],
            },
          },
        },
        required: ["marks"],
      },
      summary: (a: { marks?: { mark: string }[] }) => {
        const n = (m: string) => (a.marks ?? []).filter((x) => x.mark === m).length;
        const parts = [
          n("partial") && `部分掌握 ${n("partial")}`,
          n("hinted") && `提示后会 ${n("hinted")}`,
          n("uncertain") && `待验证 ${n("uncertain")}`,
          n("known") && `会 ${n("known")}`,
          n("inferred") && `推断会 ${n("inferred")}`,
          n("weak") && `不会 ${n("weak")}`,
          n("skip") && `不测 ${n("skip")}`,
        ].filter(Boolean);
        return `标了测底结论 · ${parts.join("、")}`;
      },
      run: async (
        ctx,
        a: {
          marks?: { id: string; mark: string; reason?: string; quote?: string; eventId?: string }[];
        },
      ) => {
        const row = await ctx.database.db
          .select()
          .from(widgets)
          .where(and(eq(widgets.sessionId, ctx.sessionId), eq(widgets.kind, "scope")))
          .orderBy(desc(widgets.createdAt), sql`widgets.rowid DESC`)
          .get();
        if (!row) return { output: "这次会话还没有测底范围，先用 show_scope", isError: true };
        const payload = row.payload as WidgetPayload;
        if (
          payload.purpose === "learning" &&
          !(payload.probeCap && scopeSession(ctx.database, ctx.sessionId).phase === "diagnose")
        )
          return { output: "学习路线不能标诊断结论，请用 scope_report 查看路线。", isError: true };
        const inScope = new Set(
          ((row.payload as { scope?: ScopeGroup[] }).scope ?? []).flatMap((g) =>
            g.points.map((p) => p.id),
          ),
        );
        const state = (row.state ?? {}) as NonNullable<WidgetView["state"]>;
        const marks = { ...state.scope?.marks };
        const reasons = { ...state.scope?.reasons };
        const evidence = answerEvidence(ctx.database, ctx.sessionId);
        const outside: string[] = [];
        for (const m of a.marks ?? []) {
          if (
            !inScope.has(str(m.id)) ||
            (payload.arrangementVersion && !state.scope?.route?.now.includes(m.id))
          ) {
            outside.push(str(m.id));
            continue;
          }
          if (!MARKS.includes(m.mark as ScopeMark) || !str(m.reason).trim())
            return { output: "请给出有效结论和具体依据", isError: true };
          const applicable = evidence.filter((e) => e.ids.includes(m.id));
          const event = m.eventId ? evidence.find((e) => e.id === m.eventId) : applicable.at(-1);
          if (m.eventId && !event) return { output: "作答 ID 不属于本会话", isError: true };
          const assessed = m.mark !== "uncertain" && m.mark !== "skip";
          if (assessed && !event)
            return {
              output: "尚无可关联的作答。请选择 uncertain 或 skip 并说明原因。",
              isError: true,
            };
          if (event && assessed) {
            if (event.route?.skipped.includes(m.id) && m.mark !== "hinted")
              return {
                output: `这次作答用的是「${event.route.signal}」这条解法，没有用到这个方法。保留待验证，或另出单点题。`,
                isError: true,
              };
            if (
              (m.mark === "known" && (event.result !== "correct" || isWrong(event))) ||
              (m.mark === "inferred" && isWrong(event)) ||
              (m.mark === "weak" && !isWrong(event)) ||
              (m.mark === "hinted" && event.result !== "hinted")
            )
              return {
                output: "细点判断与关联作答的判分不符，请核对作答或保留待验证。",
                isError: true,
              };
            const applicablePoint = event.ids.includes(m.id);
            if (!applicablePoint && (m.mark === "weak" || m.mark === "known"))
              return { output: "这次作答并未考到该细点。", isError: true };
            const indirect =
              !isSingle(event) || !applicablePoint || ["单选", "多选"].includes(event.type);
            const needsQuote =
              m.mark === "weak" ? !isSingle(event) : m.mark !== "known" && indirect;
            // 手写 / 拍照的作答，步骤在图里，服务端核对不了原文：写出引用就行（模型看得到图）；
            // 打字的作答照旧要逐字出现在作答里
            const quote = m.quote?.trim() ?? "";
            const pictured = !!(event.photo_path || event.ink_id);
            if (needsQuote && (!quote || (!pictured && !event.answer_text?.includes(quote))))
              return {
                output: pictured
                  ? "请在 quote 里写出图上实际写的那一步。仅有选项或推测的错因先标 uncertain。"
                  : "请引用该次作答确实写出的步骤（quote 要逐字出现在他打的字里）。仅有选项或推测的错因先标 uncertain。",
                isError: true,
              };
          }
          if (
            reasons[m.id]?.automatic &&
            marks[m.id] === m.mark &&
            reasons[m.id]?.eventId === event?.id
          )
            continue;
          marks[m.id] = m.mark as ScopeMark;
          reasons[m.id] = {
            text: str(m.reason),
            ...(m.quote ? { quote: m.quote } : {}),
            ...(event ? { eventId: event.id, result: event.result } : {}),
          };
        }
        ctx.database.sqlite
          .prepare(
            `UPDATE widgets SET state=json_set(coalesce(state,'{}'), '$.scope.marks', json(?),
           '$.scope.reasons', json(?)) WHERE id=?`,
          )
          .run(JSON.stringify(marks), JSON.stringify(reasons), row.id);
        const view = await currentScope(ctx);
        if (view) ctx.emit({ type: "widget", widget: view, update: true });
        const left = view ? probePointIds(view).filter((id) => !view.state?.scope?.marks[id]) : [];
        return {
          output: `已标。${outside.length ? `不在范围里的没标：${outside.join("、")}。` : ""}还没结论的 ${left.length} 个${left.length ? `：${left.map((id) => POINT_BY_ID.get(id)?.name ?? id).join("、")}` : ""}。`,
        };
      },
    },
  ];
  return tools as ToolDef[];
}
