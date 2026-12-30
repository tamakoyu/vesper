import { type AnswerResult, STUDY_DEPTHS, type StudyDepth } from "@vesper/core";
import { type Database, readQuestionKnowledge } from "@vesper/db";
import type { ScopeMark, ScopePrior, WidgetPayload, WidgetState } from "./types.ts";

export const DAY_MS = 86_400_000;

interface AnswerRow {
  id: string;
  question_id: string;
  result: AnswerResult;
  at: number;
  point_ids: string | null;
  answer_text: string | null;
  answer_choice: string | null;
  session_id: string | null;
  photo_path: string | null;
  ink_id: string | null;
  type: string;
  difficulty: number | null;
  widget_state: string | null;
  widget_payload: string | null;
  widget_row: number | null;
  widget_at: number | null;
  lesson_depth: StudyDepth | null;
}

/** 学生作答证据保留原题结果。未观察到使用的可选方法不产生证据。 */
export function answerEvidence(database: Database, sessionId?: string) {
  const filter = sessionId === undefined ? "" : " WHERE e.session_id = ?";
  const rows = database.sqlite
    .prepare(
      `SELECT e.id, e.question_id, e.result, e.at, e.point_ids, e.answer_text, e.answer_choice,
              e.session_id, e.photo_path, e.ink_id, q.type, coalesce(e.difficulty, d.level) AS difficulty,
              w.state AS widget_state, w.payload AS widget_payload, w.rowid AS widget_row,
              w.created_at AS widget_at,
              CASE WHEN a.state->>'$.arrangement.mode'='learn'
                THEN coalesce(json_extract(a.state,'$.arrangement.startedDepths.' || json_quote(w.payload->>'$.unitId')), 'intro') END AS lesson_depth
         FROM answer_events e JOIN questions q ON q.id=e.question_id
         LEFT JOIN question_difficulty d ON d.question_id=q.id
         LEFT JOIN widgets w ON w.rowid=(SELECT rowid FROM widgets WHERE session_id=e.session_id AND event_id=e.id LIMIT 1)
         LEFT JOIN widgets a ON a.id=w.payload->>'$.arrangementId' AND a.session_id=e.session_id
         ${filter} ORDER BY e.at, e.rowid`,
    )
    .all(...(sessionId === undefined ? [] : [sessionId])) as unknown as AnswerRow[];
  const questionIds = [...new Set(rows.map((r) => r.question_id))];
  const points = new Map(
    readQuestionKnowledge(database.sqlite, { questionIds }).map((q) => [q.id, q.tested]),
  );
  return rows.map(({ widget_state, widget_payload, ...r }) => {
    const observed: string[] = JSON.parse(r.point_ids ?? "[]") ?? [];
    const tested = points.get(r.question_id) ?? [];
    const state = JSON.parse(widget_state ?? "null") as WidgetState | null;
    const payload = JSON.parse(widget_payload ?? "null") as WidgetPayload | null;
    const route = state?.route;
    const ids = observed.length ? observed : tested;
    return {
      ...r,
      route,
      unknown: state?.unknown === true && !state.corrected,
      phase: payload?.phase,
      informal: !!(payload?.step || payload?.priorAttempt || state?.skipped),
      tested,
      // 只记实际解法用到的可选方法，排除被该解法绕开的目标。
      ids: [
        ...new Set(
          route ? [...ids.filter((id) => !route.skipped.includes(id)), ...route.methods] : ids,
        ),
      ],
    };
  });
}

export type Evidence = ReturnType<typeof answerEvidence>[number];
export const isWrong = (e: Evidence) => e.unknown || e.result === "wrong";
/** 近期失分含部分对和粗心，只用来排先后和提示薄弱，不据此判定不会。 */
export const lostPoints = (e: Evidence) =>
  isWrong(e) || e.result === "partial" || e.result === "careless";
export const isSingle = (e: Evidence) => e.ids.length === 1 && e.tested.length <= 1;

export interface ScopeRow {
  id: string;
  seq: number;
  session_id: string;
  created_at: number;
  answered_at: number | null;
  payload: string;
  state: string | null;
}

export function scopeRows(database: Database, sessionId?: string) {
  return database.sqlite
    .prepare(
      `SELECT id, rowid AS seq, session_id, created_at, answered_at, payload, state
         FROM widgets WHERE kind='scope' ${sessionId === undefined ? "" : "AND session_id=?"}
         ORDER BY created_at, rowid`,
    )
    .all(...(sessionId === undefined ? [] : [sessionId])) as unknown as ScopeRow[];
}

export function evidenceForScope(evidence: Evidence[], row: ScopeRow, next?: ScopeRow) {
  return evidence.filter(
    (e) =>
      e.phase !== null &&
      (e.phase === undefined || e.phase === "diagnose") &&
      (e.widget_row === null
        ? e.at >= row.created_at && (!next || e.at < next.created_at)
        : (e.widget_at ?? e.at) >= row.created_at &&
          e.widget_row > row.seq &&
          (!next || e.widget_row < next.seq)),
  );
}

export function automaticMark(e: Evidence): ScopeMark | undefined {
  if (isWrong(e)) return isSingle(e) ? "weak" : undefined;
  switch (e.result) {
    case "correct":
      return "known";
    case "hinted":
      return "hinted";
    case "partial":
    case "careless":
      return "partial";
  }
}

export function automaticPoints(evidence: Evidence[]) {
  const out = new Map<string, { e: Evidence; mark: ScopeMark }>();
  for (const e of evidence) {
    const mark = automaticMark(e);
    if (!mark) continue;
    for (const id of e.ids) out.set(id, { e, mark });
  }
  return out;
}

function priorConclusions(database: Database, evidence: Evidence[]) {
  const byEvent = new Map(evidence.map((e) => [e.id, e]));
  const bySession = new Map<string, Evidence[]>();
  for (const e of evidence) {
    if (!e.session_id) continue;
    const local = bySession.get(e.session_id) ?? [];
    local.push(e);
    bySession.set(e.session_id, local);
  }
  const scopes = new Map<string, ScopeRow[]>();
  for (const row of scopeRows(database)) {
    const local = scopes.get(row.session_id) ?? [];
    local.push(row);
    scopes.set(row.session_id, local);
  }
  const conclusions = new Map<
    string,
    Map<string, "known" | "weak" | "unverified" | "warmup-miss">
  >();
  for (const [sessionId, rows] of scopes) {
    const local = bySession.get(sessionId) ?? [];
    for (const [index, row] of rows.entries()) {
      const scope = (JSON.parse(row.state ?? "null") as WidgetState | null)?.scope;
      const payload = JSON.parse(row.payload) as WidgetPayload;
      if (payload.purpose === "learning" && !payload.probeCap && !scope?.reasons) continue;
      const auto = automaticPoints(evidenceForScope(local, row, rows[index + 1]));
      for (const id of new Set(payload.scope?.flatMap((g) => g.points.map((p) => p.id)))) {
        const reason = scope?.reasons?.[id];
        const original = reason?.eventId ? byEvent.get(reason.eventId) : undefined;
        const explicit =
          !reason?.automatic &&
          !reason?.carried &&
          !reason?.unmeasured &&
          !(reason?.session && reason.session !== sessionId) &&
          !(!reason && scope?.carried?.points.includes(id)) &&
          (!reason?.eventId || original?.result === reason.result)
            ? scope?.marks?.[id]
            : undefined;
        const derived = auto.get(id);
        const mark = explicit ?? derived?.mark;
        const event = explicit ? original : derived?.e;
        if (!event || !mark || mark === "skip") continue;
        const marks = conclusions.get(event.id) ?? new Map();
        marks.set(
          id,
          scope?.route?.warmup?.includes(id) && isWrong(event)
            ? "warmup-miss"
            : mark === "weak"
              ? "weak"
              : mark === "known" || mark === "inferred"
                ? "known"
                : "unverified",
        );
        conclusions.set(event.id, marks);
      }
    }
  }
  return conclusions;
}

function priorFrom(e: Evidence, tier: ScopePrior["tier"], now: number, text: string): ScopePrior {
  const days = Math.floor((now - e.at) / DAY_MS);
  return {
    tier,
    at: e.at,
    why: `${days ? `${days} 天前` : "今天"}${text}`,
    eventId: e.id,
    ...(e.session_id ? { sessionId: e.session_id } : {}),
    result: e.result,
  };
}

/** 划词标的「薄弱」落在哪些点上、最近什么时候标的 */
function weakMarks(database: Database, now: number) {
  const out = new Map<string, number>();
  for (const row of database.sqlite
    .prepare(
      `SELECT point_ids, created_at FROM session_marks
        WHERE kind = 'weak' AND point_ids IS NOT NULL AND created_at <= ?`,
    )
    .all(now))
    for (const id of JSON.parse(String(row.point_ids)) as string[])
      out.set(id, Math.max(out.get(id) ?? 0, Number(row.created_at)));
  return out;
}

export function pointPriors(
  database: Database,
  ids: string[],
  now: number,
  depth?: StudyDepth,
  options?: { evidence?: Evidence[]; learned?: Readonly<Record<string, number>> },
): Record<string, ScopePrior> {
  return priorReader(database, ids, now, options)(depth);
}

// 1、2 级都在入门范围。扎实至少 3 级，深入和综合沿用 3、4 级下限。
// 难度只作必要条件：须独立答对、实际考到此点，不能靠搭配、推断或低档任务越级。
// 同点的不同教学目标在 study-history 里还要核对单元和该档新增内容。
export function qualifies(e: Evidence, id: string, depth: StudyDepth = "intro") {
  if (e.informal || e.result !== "correct" || isWrong(e) || !e.ids.includes(id)) return false;
  if (depth === "intro") return true;
  return (
    (e.difficulty ?? 0) >= (depth === "advanced" ? 4 : 3) &&
    (!e.lesson_depth || STUDY_DEPTHS.indexOf(e.lesson_depth) >= STUDY_DEPTHS.indexOf(depth)) &&
    (e.tested.includes(id) || (!e.tested.length && isSingle(e)))
  );
}

// 一次读取证据和标记，四档各自筛选。
export function priorReader(
  database: Database,
  ids: string[],
  now: number,
  options?: { evidence?: Evidence[]; learned?: Readonly<Record<string, number>> },
) {
  const evidence = options?.evidence ?? answerEvidence(database);
  const conclusions = priorConclusions(database, evidence);
  const wanted = new Set(ids);
  const byPoint = new Map<string, Evidence[]>();
  for (const e of evidence) {
    if (e.at > now || e.informal) continue;
    for (const id of new Set([...e.ids, ...(conclusions.get(e.id)?.keys() ?? [])])) {
      if (!wanted.has(id)) continue;
      const list = byPoint.get(id) ?? [];
      list.push(e);
      byPoint.set(id, list);
    }
  }

  const flagged = weakMarks(database, now);
  return (depth?: StudyDepth): Record<string, ScopePrior> => {
    const within = (e: Evidence, days: number) => now - e.at <= days * DAY_MS;
    return Object.fromEntries(
      ids.map((id): [string, ScopePrior] => {
        const history = byPoint.get(id) ?? [];
        const scoped = (e: Evidence) => conclusions.get(e.id)?.get(id);
        const missed = (e: Evidence) =>
          scoped(e) === "warmup-miss" || scoped(e) === "weak" || (isSingle(e) && isWrong(e));
        const independent = (e: Evidence) =>
          e.result === "correct" &&
          !isWrong(e) &&
          scoped(e) !== "unverified" &&
          scoped(e) !== "weak";
        // 标过「薄弱」、之后没独立做对过：不算会，下次先确认
        const flaggedAt = flagged.get(id);
        if (flaggedAt !== undefined && !history.some((e) => e.at > flaggedAt && independent(e))) {
          const days = Math.floor((now - flaggedAt) / DAY_MS);
          return [
            id,
            { tier: "none", at: flaggedAt, why: `${days ? `${days} 天前` : "今天"}标了薄弱` },
          ];
        }
        const lastMiss = history.findLastIndex(missed);
        const successes = history
          .slice(lastMiss + 1)
          .filter((e) => independent(e) || scoped(e) === "known");
        // 新档位下，后来的部分对、粗心和多点错题也要再验证，但不把每个搭配点一概标为薄弱。
        const retry = depth
          ? history.findLastIndex((e) => e.result !== "correct" || isWrong(e))
          : -1;
        const qualified = history
          .slice(Math.max(lastMiss, retry) + 1)
          .filter((e) => independent(e) && qualifies(e, id, depth));
        const single = qualified.findLast(
          (e) =>
            (scoped(e) === "known" && within(e, 30)) ||
            (independent(e) &&
              options?.learned?.[id] !== undefined &&
              e.at >= options.learned[id] &&
              within(e, 30)) ||
            (independent(e) &&
              isSingle(e) &&
              ((["填空", "解答"].includes(e.type) && within(e, 30)) ||
                (["单选", "多选"].includes(e.type) && within(e, 14)))),
        );
        const latest = qualified.findLast((e) => independent(e) && within(e, 30));
        const another =
          latest &&
          qualified.findLast(
            (e) => e.question_id !== latest.question_id && independent(e) && within(e, 30),
          );
        if (single && (!another || !latest || single.at >= latest.at))
          return [
            id,
            priorFrom(single, "known", now, scoped(single) === "known" ? "摸底判为会" : "做对"),
          ];
        if (latest && another)
          return [
            id,
            {
              ...priorFrom(latest, "known", now, "做对，近 30 天共做对两道不同的题"),
              supporting: [latest, another].map((e) => ({ eventId: e.id, result: e.result })),
            },
          ];
        const miss = history[lastMiss];
        if (miss && scoped(miss) === "warmup-miss" && !successes.length)
          return [id, { tier: "none", at: miss.at, why: "热身后待确认" }];
        if (
          miss &&
          within(miss, 14) &&
          !history
            .slice(lastMiss + 1)
            .some((e) => independent(e) || e.result === "hinted" || scoped(e) === "known")
        )
          return [
            id,
            priorFrom(
              miss,
              "weak",
              now,
              miss.unknown ? "选了不会" : scoped(miss) === "weak" ? "摸底判为不会" : "做错",
            ),
          ];
        const success = successes.at(-1);
        return [
          id,
          success
            ? priorFrom(success, "likely", now, scoped(success) === "known" ? "摸底判为会" : "做对")
            : { tier: "none" },
        ];
      }),
    );
  };
}

/** 在作答、批改或改判落库后同步当前范围。自动项能从原始事件重建，不压过人工修正。 */
export function saveDiagnosticEvidence(database: Database, widgetId: string) {
  const db = database.sqlite;
  const card = db.prepare("SELECT rowid AS seq,session_id FROM widgets WHERE id=?").get(widgetId);
  if (!card) return;
  const session = String(card.session_id);
  const rows = scopeRows(database, session);
  const index = rows.findLastIndex((r) => r.seq < Number(card.seq));
  const row = rows[index];
  if (!row || row.answered_at === null) return;
  const scope = (JSON.parse(row.state ?? "null") as WidgetState | null)?.scope;
  if (!scope) return;
  const payload = JSON.parse(row.payload) as WidgetPayload;
  const automatic = automaticPoints(
    evidenceForScope(answerEvidence(database, session), row, rows[index + 1]),
  );
  const reasons = scope.reasons ?? {};
  const marks = scope.marks;
  for (const group of payload.scope ?? [])
    for (const { id } of group.points) {
      const prior = reasons[id];
      const found = automatic.get(id);
      if (prior?.automatic) {
        delete marks[id];
        delete reasons[id];
      } else if (
        marks[id] &&
        !prior?.carried &&
        !prior?.unmeasured &&
        (!prior?.eventId || (prior.eventId === found?.e.id && prior.result === found.e.result))
      )
        continue;
      if (!found) continue;
      const { mark, e } = found;
      if (scope.route?.warmup?.includes(id) && isWrong(e)) continue;
      marks[id] = mark;
      reasons[id] = {
        automatic: true,
        eventId: e.id,
        result: e.result,
        text: e.unknown ? "这题选了不会" : "本次作答",
      };
    }
  db.prepare(
    `UPDATE widgets SET state=json_set(state,'$.scope.marks',json(?),'$.scope.reasons',json(?)) WHERE id=?`,
  ).run(JSON.stringify(marks), JSON.stringify(reasons), row.id);
}
