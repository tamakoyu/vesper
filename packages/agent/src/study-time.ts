/**
 * 计时器（docs/h8-timer-design.md）：按会话记真正在学的时间，电脑和 iPad 是同一个表。
 * 状态在内存里，每 30 秒和状态变化时写进 study_time（重启最多丢 30 秒）。
 * 一段连续计时一行，换阶段、换计划节点、跨天切段，这样每个节点实际花多久也有了。
 */
import {
  displayStudyMinutes,
  newId,
  pointMinutes,
  routeKind,
  STUDY_MODES,
  type StudyKind,
  type StudyMode,
  type StudySetup,
  studyBudget,
  studyGoal,
} from "@vesper/core";
import type { Database, SessionTimer } from "@vesper/db";
import {
  type Arrangement,
  readArrangement,
  reflowArrangement,
  supportsArrangement,
} from "./study-arrangement.ts";
import { paceMedian, taskPace, tasksFor, updateTask } from "./study-tasks.ts";
import { WIDGET_ASKS } from "./types.ts";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
/** 隔这么久没走表就是电脑睡了，不算 */
const SLEEP = 90 * SECOND;
/** 没动静多久算离开：看讲解 / 有题开着（可能在纸上算） */
const IDLE_READING = 5 * MINUTE;
const IDLE_ANSWERING = 15 * MINUTE;
/** 没动静的那一段里，算进去的只有最后一次动静之后的这么久 */
const IDLE_CREDIT = MINUTE;
const SAVE_EVERY = 30 * SECOND;
/** 「算进去」留多久 */
const RECLAIM_FOR = 10 * MINUTE;
/** 离开太短不提示 */
const AWAY_MIN = 2 * MINUTE;
/** 计划提前学完，至少还剩这么多才提示 */
const EARLY_MIN = 10;
const PACE_POINTS = 20;
const PACE_MIN_POINTS = 5;

export type TimerPause = "waiting" | "off" | "manual" | "idle" | "away" | "target";
export type TimerKind = "input" | "view" | "hidden" | "leave";

export interface TimerDue {
  kind: "time" | "early";
  targetMinutes: number;
  /** 这次的点：学会几个 / 一共几个 */
  done: number;
  total: number;
  spareMinutes: number;
  hasLater?: boolean;
}

export interface TimerState {
  sessionId: string;
  running: boolean;
  busy: boolean;
  /** 为什么没在走；running 时是 null。off = 这次打开后还没开始 */
  paused: TimerPause | null;
  seconds: number;
  /** null = 不限，只往上计 */
  targetMinutes: number | null;
  /** 刚才离开、没算进去的秒数 */
  awaySeconds: number;
  awayFrom?: number;
  due: TimerDue | null;
}

interface Segment {
  id: string;
  startedAt: number;
  ms: number;
  phase: string | null;
  nodeId: string | null;
}

interface Clock {
  /** 已经落库、已经结束的段 */
  savedMs: number;
  arranged: boolean;
  segment: Segment | null;
  paused: TimerPause | null;
  /** 到点时包含可能回退的空闲秒数，等下一次动静或空闲判定。 */
  provisionalTarget: boolean;
  lastTick: number;
  lastActivity: number;
  lastSave: number;
  viewers: Map<string, Set<string>>;
  busy: Set<string>;
  /** 上一次自动暂停从什么时候起没算 */
  awayFrom: number | null;
  away: { from: number; to: number; until: number } | null;
  due: TimerDue | null;
}

/** 会话的时间目标：学习设置的时间加上「再学多久」。没选时间、排过路线的按 1 小时；不限或没有路线返回 null */
export function timerTarget(
  setup: StudySetup | null,
  timer: SessionTimer | null,
  hasRoute: boolean,
): number | null {
  const base = setup?.minutes === undefined ? (hasRoute ? 60 : null) : setup.minutes;
  return base === null ? null : base + (timer?.extra ?? 0);
}

export interface TimerDeps {
  database: Database;
  now?: () => number;
  /** 计时开没开（设置里能关） */
  enabled?: () => boolean;
  /** 这次的点学到几个 / 一共几个 */
  routeProgress?: (
    sessionId: string,
  ) => Promise<{ done: number; total: number; hasLater?: boolean } | null>;
  changed?: (sessionId: string) => void;
}

export class StudyTimer {
  private readonly clocks = new Map<string, Clock>();
  /** 控件第一次出现时会话走到多少毫秒，算每题用时 */
  private readonly shown = new Map<string, { sessionId: string; ms: number }>();
  private readonly now: () => number;

  constructor(private readonly deps: TimerDeps) {
    this.now = deps.now ?? (() => Date.now());
  }

  private get sqlite() {
    return this.deps.database.sqlite;
  }

  private on() {
    return this.deps.enabled?.() ?? true;
  }

  /** 支线的时间算在主线上；存档和没有的会话不计时 */
  private root(sessionId: string): string | null {
    const row = this.sqlite
      .prepare("SELECT parent_id, archived_from FROM sessions WHERE id = ?")
      .get(sessionId);
    if (!row || row.archived_from) return null;
    if (!row.parent_id) return sessionId;
    const parent = this.sqlite
      .prepare("SELECT id, archived_from FROM sessions WHERE id = ?")
      .get(row.parent_id);
    return parent && !parent.archived_from ? String(parent.id) : null;
  }

  private clock(sessionId: string): Clock {
    const known = this.clocks.get(sessionId);
    if (known) return known;
    const total = this.sqlite
      .prepare("SELECT coalesce(sum(seconds), 0) AS s FROM study_time WHERE session_id = ?")
      .get(sessionId)?.s;
    const at = this.now();
    const clock: Clock = {
      savedMs: Number(total) * SECOND,
      arranged: supportsArrangement(this.deps.database, sessionId),
      segment: null,
      paused: "off",
      provisionalTarget: false,
      lastTick: at,
      lastActivity: at,
      lastSave: at,
      viewers: new Map(),
      busy: new Set(),
      awayFrom: null,
      away: null,
      due: null,
    };
    this.clocks.set(sessionId, clock);
    return clock;
  }

  private where(sessionId: string, arrangement?: Arrangement | null) {
    if (this.clocks.get(sessionId)?.arranged) {
      const a =
        arrangement === undefined ? readArrangement(this.deps.database, sessionId) : arrangement;
      const phase = this.sqlite
        .prepare("SELECT phase FROM sessions WHERE id=?")
        .get(sessionId)?.phase;
      return {
        phase: (phase as string | null) ?? null,
        nodeId: a?.active && !a.paused ? `${a.planId ?? a.id}:${a.active}` : null,
      };
    }
    const row = this.sqlite
      .prepare(
        `SELECT s.phase, (SELECT n.id FROM plan_nodes n JOIN plans p ON p.id = n.plan_id
                          WHERE p.session_id = s.id AND p.active = 1 AND n.status = 'doing'
                          ORDER BY n.ord LIMIT 1) AS node
           FROM sessions s WHERE s.id = ?`,
      )
      .get(sessionId);
    return {
      phase: (row?.phase as string | null) ?? null,
      nodeId: (row?.node as string | null) ?? null,
    };
  }

  private save(sessionId: string, clock: Clock) {
    const { segment } = clock;
    if (!segment) return;
    const seconds = Math.round(segment.ms / SECOND);
    clock.lastSave = clock.lastTick;
    if (!seconds) return;
    this.sqlite
      .prepare(
        `INSERT INTO study_time (id, session_id, started_at, ended_at, seconds, phase, node_id)
         SELECT ?, id, ?, ?, ?, ?, ? FROM sessions WHERE id = ? AND archived_from IS NULL
         ON CONFLICT (id) DO UPDATE SET ended_at = excluded.ended_at, seconds = excluded.seconds`,
      )
      .run(
        segment.id,
        segment.startedAt,
        segment.startedAt + segment.ms,
        seconds,
        segment.phase,
        segment.nodeId,
        sessionId,
      );
  }

  private open(sessionId: string, clock: Clock, at: number, where = this.where(sessionId)) {
    clock.segment = {
      id: newId(at),
      startedAt: at,
      ms: 0,
      phase: where.phase,
      nodeId: where.nodeId,
    };
  }

  private close(sessionId: string, clock: Clock) {
    const { segment } = clock;
    if (!segment) return;
    this.save(sessionId, clock);
    // 落库的是整秒，内存里按同样的数累计，重启前后一致
    clock.savedMs += Math.round(segment.ms / SECOND) * SECOND;
    clock.segment = null;
  }

  private pause(sessionId: string, clock: Clock, why: TimerPause, from: number) {
    this.close(sessionId, clock);
    clock.paused = why;
    clock.awayFrom = why === "idle" || why === "away" ? from : null;
  }

  private openQuestion(sessionId: string, arrangement?: Arrangement | null) {
    return !!this.sqlite
      .prepare(
        `SELECT 1 FROM widgets w JOIN sessions s ON s.id = w.session_id
          WHERE (s.id = ?1 OR s.parent_id = ?1) AND s.archived_from IS NULL
            AND (w.payload->>'$.arrangementId' IS NULL OR w.payload->>'$.arrangementId' = ?2)
            AND w.status = 'open' AND w.kind IN (${WIDGET_ASKS.map((k) => `'${k}'`).join(",")}) LIMIT 1`,
      )
      .get(sessionId, arrangement?.id ?? null);
  }

  /** 一段跨本地午夜时，午夜前后的秒数分别入账。 */
  private accrue(sessionId: string, clock: Clock, to: number, limit = Infinity) {
    while (clock.segment) {
      const segment = clock.segment;
      const end = segment.startedAt + segment.ms;
      const remaining = limit - this.total(clock);
      if (remaining <= 0 || to <= end) break;
      const midnight = new Date(end);
      midnight.setHours(24, 0, 0, 0);
      const boundary = midnight.getTime();
      const until = Math.min(to, boundary, end + remaining);
      segment.ms += until - end;
      if (until < boundary) break;
      this.close(sessionId, clock);
      this.open(sessionId, clock, boundary, segment);
    }
  }

  /** 撤回暂记的空闲时间，包括此前已经切段落库的部分。 */
  private rewindIdle(sessionId: string, clock: Clock, cutoff: number) {
    const segment = clock.segment;
    if (segment) {
      segment.ms = Math.max(0, Math.min(segment.ms, cutoff - segment.startedAt));
      if (!Math.round(segment.ms / SECOND))
        this.sqlite.prepare("DELETE FROM study_time WHERE id = ?").run(segment.id);
    }
    const rows = this.sqlite
      .prepare(
        "SELECT id, started_at, seconds FROM study_time WHERE session_id = ? AND ended_at > ? AND id IS NOT ?",
      )
      .all(sessionId, cutoff, segment?.id ?? null);
    for (const row of rows) {
      const seconds = Math.max(0, Math.round((cutoff - Number(row.started_at)) / SECOND));
      if (seconds)
        this.sqlite
          .prepare("UPDATE study_time SET ended_at = ?, seconds = ? WHERE id = ?")
          .run(cutoff, seconds, String(row.id));
      else this.sqlite.prepare("DELETE FROM study_time WHERE id = ?").run(String(row.id));
      clock.savedMs += (seconds - Number(row.seconds)) * SECOND;
    }
  }

  /** 把表走到现在：睡眠、没动静、跨天、换阶段都在这里处理 */
  private advance(sessionId: string, clock: Clock, row = this.timerRow(sessionId)) {
    const from = clock.lastTick;
    const at = Math.max(from, this.now());
    clock.lastTick = at;
    if (row?.waiting) {
      if (clock.paused !== "waiting") {
        this.pause(sessionId, clock, "waiting", at);
        clock.away = null;
        clock.provisionalTarget = false;
        clock.due = null;
      }
      return;
    }
    if (clock.paused === "waiting" && this.on()) this.run(sessionId, clock);
    const limit = row?.limit ?? Infinity;
    if (clock.paused === "target" && this.total(clock) < limit) {
      clock.provisionalTarget = false;
      this.run(sessionId, clock);
    }
    if (!clock.segment && !clock.provisionalTarget) {
      if (this.total(clock) >= limit) this.pause(sessionId, clock, "target", at);
      return;
    }
    const slept = at - from > SLEEP;
    const still = at - clock.lastActivity;
    if (
      !clock.busy.size &&
      still >= IDLE_READING &&
      (!this.openQuestion(sessionId, row?.a) || still >= IDLE_ANSWERING)
    ) {
      const cutoff = Math.min(slept ? from : at, clock.lastActivity + IDLE_CREDIT);
      this.accrue(sessionId, clock, cutoff, limit);
      this.rewindIdle(sessionId, clock, cutoff);
      clock.provisionalTarget = false;
      this.pause(
        sessionId,
        clock,
        this.total(clock) >= limit ? "target" : slept ? "away" : "idle",
        cutoff,
      );
      return;
    }
    if (slept) {
      clock.provisionalTarget = false;
      this.pause(sessionId, clock, this.total(clock) >= limit ? "target" : "away", from);
      return;
    }
    if (!clock.segment) return;
    this.accrue(sessionId, clock, at, limit);
    if (clock.busy.size) clock.lastActivity = at;
    if (this.total(clock) >= limit) {
      const end = clock.segment.startedAt + clock.segment.ms;
      clock.provisionalTarget = end > clock.lastActivity + IDLE_CREDIT;
      this.pause(sessionId, clock, "target", end);
      clock.away = null;
      return;
    }
    const next = this.where(sessionId, row?.a);
    const segment = clock.segment;
    if (segment.phase !== next.phase || segment.nodeId !== next.nodeId) {
      this.close(sessionId, clock);
      this.open(sessionId, clock, at, next);
    } else if (at - clock.lastSave >= SAVE_EVERY) this.save(sessionId, clock);
  }

  private run(sessionId: string, clock: Clock) {
    const at = clock.lastTick;
    if (clock.awayFrom !== null) {
      const from = clock.awayFrom;
      clock.away = at - from >= AWAY_MIN ? { from, to: at, until: at + RECLAIM_FOR } : null;
      clock.awayFrom = null;
    }
    clock.paused = null;
    this.open(sessionId, clock, at);
    clock.lastActivity = at;
  }

  /** 学生发消息、作答就是在学：开始计时，手动暂停的也接着走（免得忘了点继续） */
  start(sessionId: string) {
    const id = this.on() ? this.root(sessionId) : null;
    if (!id) return;
    const clock = this.clock(id);
    this.advance(id, clock);
    if (clock.paused === "waiting") return;
    if (clock.paused === "target") clock.provisionalTarget = false;
    else if (clock.paused) this.run(id, clock);
    else clock.lastActivity = clock.lastTick;
    this.deps.changed?.(id);
  }

  /** 客户端报的动静。client 是一条连接，全部连接都离开或看不见才停 */
  activity(sessionId: string, client: string, kind: TimerKind) {
    const id = this.root(sessionId);
    if (!id) return;
    const clock = this.clock(id);
    const before = clock.paused;
    this.advance(id, clock);
    const watching = clock.viewers.get(client) ?? new Set<string>();
    if (kind === "hidden" || kind === "leave") {
      watching.delete(sessionId);
      if (!watching.size) clock.viewers.delete(client);
      if (!clock.viewers.size && !clock.paused && !clock.busy.size)
        this.pause(id, clock, "away", clock.lastTick);
    } else {
      watching.add(sessionId);
      clock.viewers.set(client, watching);
      if (this.on() && (kind === "input" || clock.paused === "away")) this.touch(id, clock);
    }
    if (before !== clock.paused) this.deps.changed?.(id);
  }

  private touch(sessionId: string, clock: Clock) {
    if (clock.paused === "target") clock.provisionalTarget = false;
    else if (clock.paused === "idle" || clock.paused === "away") this.run(sessionId, clock);
    else if (!clock.paused) clock.lastActivity = clock.lastTick;
  }

  /** 全屏纸面上有笔迹或选择变化。页面的可见性仍由会话连接上报。 */
  paperInput(sessionId: string) {
    const id = this.on() ? this.root(sessionId) : null;
    if (!id) return;
    const clock = this.clock(id);
    const before = clock.paused;
    this.advance(id, clock);
    this.touch(id, clock);
    if (before !== clock.paused) this.deps.changed?.(id);
  }

  /** 一条连接断了 */
  disconnect(client: string) {
    for (const clock of this.clocks.values())
      for (const id of clock.viewers.get(client) ?? []) this.activity(id, client, "leave");
  }

  busy(sessionId: string, busy: boolean) {
    const id = this.root(sessionId);
    if (!id) return;
    const clock = this.clock(id);
    const before = clock.paused;
    const wasBusy = clock.busy.size > 0;
    this.advance(id, clock);
    if (busy) {
      clock.busy.add(sessionId);
      clock.provisionalTarget = false;
    } else clock.busy.delete(sessionId);
    if (!clock.paused) {
      clock.lastActivity = clock.lastTick;
      if (!clock.busy.size && !clock.viewers.size) this.pause(id, clock, "away", clock.lastTick);
    }
    if (before !== clock.paused || wasBusy !== clock.busy.size > 0) this.deps.changed?.(id);
    return id;
  }

  set(sessionId: string, action: "pause" | "resume" | "reclaim") {
    const id = this.on() ? this.root(sessionId) : null;
    if (!id) return;
    const clock = this.clock(id);
    this.advance(id, clock);
    const at = clock.lastTick;
    if (clock.paused === "target" || clock.paused === "waiting") return;
    if (action === "pause") {
      if (!clock.paused) this.pause(id, clock, "manual", at);
      else if (clock.paused !== "off") {
        clock.paused = "manual";
        clock.awayFrom = null;
      }
    }
    if (action === "resume" && clock.paused) this.run(id, clock);
    if (action === "reclaim" && clock.away && clock.away.until > at) {
      const { from, to } = clock.away;
      clock.away = null;
      const current = clock.segment;
      // 补回实际离开的区间，不重叠当前段，也不算到返回后才开始的计划节点。
      this.open(id, clock, from, { phase: this.where(id).phase, nodeId: null });
      const limit = this.timerRow(id)?.limit ?? Infinity;
      this.accrue(id, clock, to, limit - Math.round((current?.ms ?? 0) / SECOND) * SECOND);
      this.close(id, clock);
      clock.segment = current;
      if (Math.round(this.total(clock) / SECOND) * SECOND >= limit)
        this.pause(id, clock, "target", at);
    }
    this.deps.changed?.(id);
  }

  /** 服务端每 15 秒叫一次 */
  async tick() {
    if (!this.on()) return;
    const openWidget = this.sqlite.prepare(
      "SELECT 1 FROM widgets WHERE id = ? AND status = 'open'",
    );
    for (const id of this.shown.keys()) if (!openWidget.get(id)) this.shown.delete(id);
    for (const [id, clock] of this.clocks) {
      const before = clock.paused;
      this.advance(id, clock);
      const expired = this.expireAway(clock);
      if (before !== clock.paused || expired || clock.viewers.size) this.deps.changed?.(id);
      if (clock.viewers.size && !clock.busy.size) await this.checkDue(id);
    }
  }

  private expireAway(clock: Clock) {
    if (!clock.away || clock.away.until > clock.lastTick) return false;
    clock.away = null;
    return true;
  }

  private timerRow(id: string) {
    const row = this.sqlite
      .prepare("SELECT setup, timer FROM sessions WHERE id = ? AND archived_from IS NULL")
      .get(id);
    if (!row) return null;
    const timer = JSON.parse(String(row.timer ?? "null")) as SessionTimer | null;
    const arranged = this.clocks.get(id)?.arranged ?? supportsArrangement(this.deps.database, id);
    const a = arranged ? readArrangement(this.deps.database, id) : null;
    const waiting =
      arranged &&
      (!a?.confirmed || !!a.paused || (a.mode === "paper-review" && a.selected === "intro"));
    const hasRoute =
      !arranged &&
      !!this.sqlite
        .prepare(
          "SELECT json_type(state, '$.scope.route') = 'object' AS has_route FROM widgets WHERE session_id = ? AND kind = 'scope' ORDER BY created_at DESC, rowid DESC LIMIT 1",
        )
        .get(id)?.has_route;
    const target = arranged
      ? waiting
        ? null
        : (a?.targetMinutes ?? null)
      : timerTarget(JSON.parse(String(row.setup ?? "null")), timer, hasRoute);
    const offset = (a?.offsetSeconds ?? 0) * SECOND;
    return {
      timer,
      hasRoute,
      target,
      waiting,
      a,
      offset,
      limit: target === null ? Infinity : offset + target * MINUTE,
    };
  }

  private progress(a: Arrangement) {
    const left = a.levels[a.selected].now.filter((key) => !a.done.includes(key));
    return {
      done: a.done.filter((k) => !a.skipped?.includes(k)).length,
      total: a.done.length + left.length,
      hasLater: !!a.skipped?.length,
    };
  }

  private saveTimer(id: string, patch: SessionTimer) {
    const timer = { ...this.timerRow(id)?.timer, ...patch };
    this.sqlite
      .prepare("UPDATE sessions SET timer = ? WHERE id = ?")
      .run(JSON.stringify(timer), id);
  }

  /** 到时间、或计划提前学完：题答完、夕星回完才出，同一个目标只出一次 */
  async checkDue(sessionId: string, reopen = false) {
    const clock = this.clocks.get(sessionId);
    if (!clock || !this.dueCandidate(sessionId, clock, reopen)) return;
    const a = this.timerRow(sessionId)?.a;
    const progress = a
      ? this.progress(a)
      : ((await this.deps.routeProgress?.(sessionId)) ?? { done: 0, total: 0 });
    const due = this.dueCandidate(sessionId, clock, reopen);
    if (!due) return;
    const { kind, targetMinutes } = due;
    const timer = this.timerRow(sessionId)?.timer;
    this.saveTimer(
      sessionId,
      kind === "time"
        ? { askedTargets: [...new Set([...(timer?.askedTargets ?? []), targetMinutes])] }
        : { askedEarly: true },
    );
    clock.due = { ...due, ...progress };
    this.deps.changed?.(sessionId);
  }

  private dueCandidate(sessionId: string, clock: Clock, reopen: boolean) {
    if (
      !this.on() ||
      this.clocks.get(sessionId) !== clock ||
      clock.busy.size ||
      clock.paused === "off"
    )
      return null;
    const row = this.timerRow(sessionId);
    const phase = row ? this.where(sessionId, row.a).phase : null;
    if (!row || row.target === null || phase === "settle" || this.openQuestion(sessionId, row?.a))
      return null;
    const { target, timer } = row;
    const minutes = (this.total(clock) - row.offset) / MINUTE;
    const time = minutes >= target && clock.paused === "target" && !clock.provisionalTarget;
    if (clock.due?.targetMinutes === target && (!time || clock.due.kind === "time")) return null;
    if (time && !reopen && (timer?.asked === target || timer?.askedTargets?.includes(target)))
      return null;
    const early =
      !time &&
      !timer?.askedEarly &&
      target - minutes >= EARLY_MIN &&
      (row.a
        ? row.a.done.length > 0 && !row.a.active && !row.a.levels[row.a.selected].now.length
        : (phase === "teach" || phase === "practice") &&
          !!this.sqlite
            .prepare(
              `SELECT 1 FROM plans p WHERE p.session_id = ? AND p.active = 1
              AND EXISTS (SELECT 1 FROM plan_nodes n WHERE n.plan_id = p.id)
              AND NOT EXISTS (SELECT 1 FROM plan_nodes n WHERE n.plan_id = p.id AND n.status != 'done')`,
            )
            .get(sessionId));
    if (!time && !early) return null;
    return {
      kind: time ? ("time" as const) : ("early" as const),
      targetMinutes: target,
      spareMinutes: Math.max(0, Math.round(target - minutes)),
    };
  }

  /** 收起到时间的卡片 */
  dismiss(sessionId: string) {
    const clock = this.clocks.get(sessionId);
    if (!clock?.due) return;
    clock.due = null;
    this.deps.changed?.(sessionId);
  }

  /** 再学多久：目标加上这么多分钟，路线跟着重算。返回新目标 */
  extend(sessionId: string, minutes: number): number | null {
    const row = this.on() && this.root(sessionId) === sessionId ? this.timerRow(sessionId) : null;
    if (!row || row.target === null) return null;
    const clock = this.clock(sessionId);
    this.advance(sessionId, clock);
    // 已经超了的从现在起加，不然选「再学 15 分钟」马上又到
    const over = Math.max(0, Math.ceil((this.total(clock) - row.offset) / MINUTE) - row.target);
    if (row.a) {
      this.save(sessionId, clock);
      reflowArrangement(
        this.deps.database,
        sessionId,
        row.a,
        clock.lastTick,
        row.target + over + minutes,
      );
    } else this.saveTimer(sessionId, { extra: (row.timer?.extra ?? 0) + over + minutes });
    clock.due = null;
    if (clock.paused === "target") {
      clock.provisionalTarget = false;
      this.run(sessionId, clock);
    }
    this.deps.changed?.(sessionId);
    return row.target + over + minutes;
  }

  private total(clock: Clock) {
    return clock.savedMs + (clock.segment?.ms ?? 0);
  }

  state(sessionId: string): TimerState | null {
    const id = this.on() ? this.root(sessionId) : null;
    const row = id ? this.timerRow(id) : null;
    if (!id || !row) return null;
    const clock = this.clock(id);
    this.advance(id, clock, row);
    this.expireAway(clock);
    if (
      clock.due?.targetMinutes !== row.target ||
      (clock.due?.kind === "early" && clock.paused === "target") ||
      this.where(id, row.a).phase === "settle"
    )
      clock.due = null;
    return {
      sessionId: id,
      running: !clock.paused,
      busy: clock.busy.size > 0,
      paused: clock.paused,
      seconds: Math.max(0, Math.round((this.total(clock) - row.offset) / SECOND)),
      targetMinutes: row.target,
      awaySeconds: clock.away ? Math.round((clock.away.to - clock.away.from) / SECOND) : 0,
      ...(clock.away ? { awayFrom: clock.away.from } : {}),
      due: clock.due,
    };
  }

  /** 重排前只把当前会话的有效秒数存好。 */
  checkpoint(sessionId: string) {
    const clock = this.clocks.get(sessionId);
    if (!clock || !this.on()) return;
    this.advance(sessionId, clock);
    this.save(sessionId, clock);
  }

  /** 工具刚切阶段或更新节点，立刻切段。 */
  locationChanged(sessionId: string) {
    if (!this.on()) return;
    const id = this.root(sessionId);
    const clock = id ? this.clocks.get(id) : undefined;
    if (id && clock) this.advance(id, clock);
  }

  // 和结算一样按安排扣除插卷，续学前的有效时间仍归原题。
  private questionClock(clock: Clock, a?: Arrangement | null) {
    return this.total(clock) + ((a?.previousSeconds ?? 0) - (a?.offsetSeconds ?? 0)) * SECOND;
  }

  /** 题第一次出现：从这里起算这题用时 */
  questionShown(sessionId: string, widgetId: string) {
    const id = this.on() ? this.root(sessionId) : null;
    if (!id || this.shown.has(widgetId)) return;
    const clock = this.clock(id);
    this.advance(id, clock);
    this.shown.set(widgetId, {
      sessionId: id,
      ms: this.questionClock(clock, this.timerRow(id)?.a),
    });
  }

  /** 这题用了多久（毫秒，只算在学的时间）；服务重启过就不知道 */
  questionTime(widgetId: string): number | undefined {
    if (!this.on()) return undefined;
    const shown = this.shown.get(widgetId);
    const clock = shown && this.clocks.get(shown.sessionId);
    if (!shown || !clock) return undefined;
    this.advance(shown.sessionId, clock);
    return Math.max(
      0,
      Math.round(this.questionClock(clock, this.timerRow(shown.sessionId)?.a) - shown.ms),
    );
  }

  questionClosed(widgetId: string) {
    this.shown.delete(widgetId);
  }

  /** 计划节点实际用了多少毫秒 */
  private nodeMs(nodeId: string) {
    const saved = this.sqlite
      .prepare("SELECT coalesce(sum(seconds), 0) AS s FROM study_time WHERE node_id = ?")
      .get(nodeId)?.s;
    return Number(saved) * SECOND;
  }

  firstNote(setup?: StudySetup | null) {
    if (!this.on()) return undefined;
    const target = timerTarget(setup ?? null, null, false);
    return target === null ? "〔已学 0 分钟〕" : `〔已学 0 / ${target} 分钟〕`;
  }

  /** 附在学生消息末尾、只给模型看的一行；没开计时或还没开始就没有 */
  async note(
    sessionId: string,
    spent?: number,
    setup?: StudySetup | null,
  ): Promise<string | undefined> {
    const id = this.on() ? this.root(sessionId) : null;
    const clock = id ? this.clocks.get(id) : undefined;
    if (!id || id !== sessionId || !clock || clock.paused === "off") return undefined;
    this.advance(id, clock);
    this.save(id, clock);
    const row = this.timerRow(id);
    if (clock.paused === "waiting") return undefined;
    if (row?.a) return this.arrangedNote(id, clock, row.a, spent);
    const target =
      setup === undefined
        ? row?.target
        : timerTarget(setup, row?.timer ?? null, row?.hasRoute ?? false);
    const minutes = (ms: number) => Math.round(ms / MINUTE);
    const parts = [
      target
        ? `已学 ${minutes(this.total(clock))} / ${target} 分钟`
        : `已学 ${minutes(this.total(clock))} 分钟`,
    ];
    const progress = await this.deps.routeProgress?.(id);
    if (!this.on() || this.clocks.get(id) !== clock || !this.root(id)) return undefined;
    if (progress?.total) parts.push(`这次 ${progress.done} / ${progress.total} 个点`);
    const { nodeId } = this.where(id);
    if (nodeId) {
      const node = this.sqlite
        .prepare("SELECT label, point_ids FROM plan_nodes WHERE id = ?")
        .get(nodeId);
      const expected = node && this.expected(id, node.point_ids, this.pace(id));
      parts.push(
        `当前「${node?.label}」用了 ${minutes(this.nodeMs(nodeId))} 分${expected ? `，预估 ${Math.round(expected)}` : ""}`,
      );
    }
    if (spent !== undefined)
      parts.push(spent < MINUTE ? "这题不到 1 分" : `这题用时 ${minutes(spent)} 分`);
    return `〔${parts.join("；")}〕`;
  }

  private arrangedNote(id: string, clock: Clock, a: Arrangement, spent?: number) {
    const elapsed = (this.total(clock) - (a.offsetSeconds ?? 0) * SECOND) / MINUTE;
    const target = a.targetMinutes;
    const parts = [`已学 ${Math.round(elapsed)}${target === null ? "" : ` / ${target}`} 分钟`];
    const task = tasksFor(this.deps.database, a.id).find(
      (t) => t.unitId === a.active && t.status === "doing",
    );
    const unit = a.units.find((u) => u.id === a.active);
    const used = unit
      ? Math.max(
          0,
          this.nodeMs(`${a.planId ?? a.id}:${unit.id}`) / MINUTE - (task?.priorSeconds ?? 0) / 60,
        )
      : 0;
    const estimate = unit
      ? (task?.estimatedSeconds ??
          unit.levels[a.startedDepths?.[unit.id] ?? a.selected].estimatedMinutes * 60) / 60
      : 0;
    const available = studyBudget(a.mode, target, elapsed, Math.max(0, estimate - used)).available;
    if (unit)
      parts.push(
        `当前单元「${studyGoal(unit, a)}」用了 ${Math.round(used)} 分，预估 ${displayStudyMinutes(estimate)}`,
      );
    if (task && estimate > 0 && used > estimate * 1.5 && !task.overrun) {
      a = reflowArrangement(this.deps.database, id, a, clock.lastTick);
      updateTask(this.deps.database, a, (t) => {
        t.overrun = true;
      });
      const adjustable = a.levels[a.selected].now
        .filter((k) => k !== a.active)
        .slice(0, 8)
        .map((k) => {
          const u = a.units.find((x) => x.id === k);
          return u
            ? `${k}（${studyGoal(u, a).slice(0, 24)}，约 ${displayStudyMinutes(u.levels[a.selected].estimatedMinutes)} 分）`
            : k;
        });
      parts.push(
        `本单元超时，${available === null ? "不限时" : `扣除收尾后还剩 ${Math.floor(available)} 分钟`}。请换讲法、补必要前置或减少重复练习。已重估，后续可调整单元 ${adjustable.join("、") || "无"}，以后 ${a.levels[a.selected].later.length} 个`,
      );
    }
    const progress = this.progress(a);
    parts.splice(1, 0, `这次 ${progress.done} / ${progress.total} 个单元`);
    const next = a.levels[a.selected].now.find((k) => k !== a.active);
    const cost = a.units.find((u) => u.id === next)?.levels[a.selected].estimatedMinutes;
    if (clock.paused === "target") parts.push("已到时间，讲完当前题后等学生选择");
    else if (
      available !== null &&
      (cost === undefined || available + 1e-9 < cost) &&
      this.where(id, a).phase !== "diagnose"
    )
      parts.push("按当前估时不再开新单元，结束当前单元后按重排结果继续或收尾");
    if (spent !== undefined)
      parts.push(spent < MINUTE ? "这题不到 1 分" : `这题用时 ${Math.round(spent / MINUTE)} 分`);
    return `〔${parts.join("；")}〕`;
  }

  /** 一个节点预估几分钟 */
  private expected(sessionId: string, pointIds: unknown, factor: number) {
    const ids = JSON.parse(String(pointIds ?? "[]")) as string[] | null;
    if (!ids?.length) return undefined;
    const row = this.sqlite.prepare("SELECT setup FROM sessions WHERE id = ?").get(sessionId);
    const setup = JSON.parse(String(row?.setup ?? "null")) as StudySetup | null;
    return (
      ids.length *
      pointMinutes("none", routeKind(setup) ?? "chapter-study", setup?.depth ?? "solid", factor)
    );
  }

  private pace(sessionId: string) {
    const row = this.sqlite
      .prepare("SELECT subject, setup FROM sessions WHERE id = ?")
      .get(sessionId);
    const setup = JSON.parse(String(row?.setup ?? "null")) as StudySetup | null;
    return paceFactor(
      this.deps.database,
      (row?.subject as string | null) ?? null,
      routeKind(setup) ?? "chapter-study",
    );
  }

  /** 退出前把走着的都落库 */
  flush() {
    for (const [id, clock] of this.clocks) {
      this.advance(id, clock);
      this.save(id, clock);
    }
  }

  /** 关掉时结束当前段，保留页面可见性；再打开从新的活动开始。 */
  reset() {
    for (const [id, clock] of this.clocks) {
      this.close(id, clock);
      const a = clock.arranged ? readArrangement(this.deps.database, id) : null;
      if (a?.active)
        updateTask(this.deps.database, a, (t) => {
          t.excluded = "off";
        });
      clock.paused = "off";
      clock.provisionalTarget = false;
      clock.away = null;
      clock.awayFrom = null;
      clock.due = null;
    }
    this.shown.clear();
  }

  forget(sessionIds: Iterable<string>) {
    const removed = new Set(sessionIds);
    for (const id of removed) this.clocks.delete(id);
    for (const [id, clock] of this.clocks) {
      for (const removedId of removed) clock.busy.delete(removedId);
      for (const [client, watching] of clock.viewers) {
        for (const removedId of removed) watching.delete(removedId);
        if (!watching.size) clock.viewers.delete(client);
      }
      if (!clock.paused && !clock.viewers.size && !clock.busy.size) {
        this.advance(id, clock);
        if (!clock.paused) this.pause(id, clock, "away", clock.lastTick);
        this.deps.changed?.(id);
      }
    }
    for (const [widgetId, shown] of this.shown)
      if (
        removed.has(shown.sessionId) ||
        !this.sqlite.prepare("SELECT 1 FROM widgets WHERE id = ?").get(widgetId)
      )
        this.shown.delete(widgetId);
  }
}

/** 你的速度：最近 20 个学完的点「实际 ÷ 预估」的中位数，满 5 个才用，夹在 0.5–2 */
export function paceFactor(
  database: Database,
  subject: string | null,
  kind: StudyKind | StudyMode,
): number {
  if (Object.hasOwn(STUDY_MODES, kind)) return taskPace(database, subject, kind as StudyMode);
  // 旧会话没有开始时的原始估时，保留 H8 口径，与新任务隔离。
  const review = kind === "chapter-review";
  const rows = database.sqlite
    .prepare(
      `SELECT n.point_ids, s.setup, sum(t.seconds) AS seconds
         FROM plan_nodes n JOIN plans p ON p.id = n.plan_id JOIN sessions s ON s.id = p.session_id
         JOIN study_time t ON t.node_id = n.id
        WHERE n.status IN ('done', 'weak') AND s.subject IS ?
          AND (coalesce(json_extract(s.setup, '$.mode'), json_extract(s.setup, '$.kind'), 'chapter-study') IN ('refresh','chapter-review')) = ?
          AND NOT EXISTS (SELECT 1 FROM widgets w WHERE w.session_id=s.id AND w.kind='arrangement')
        GROUP BY n.id HAVING sum(t.seconds) >= 60 AND json_array_length(n.point_ids) > 0
        ORDER BY max(t.ended_at) DESC LIMIT ${PACE_POINTS}`,
    )
    .all(subject, review ? 1 : 0);
  const ratios = rows
    .flatMap((r) => {
      const ids = JSON.parse(String(r.point_ids ?? "[]")) as string[] | null;
      const setup = JSON.parse(String(r.setup ?? "null")) as StudySetup | null;
      // 不到一分钟就标完的是跳过的，不算速度
      if (!ids?.length || Number(r.seconds) < 60) return [];
      const expected =
        ids.length *
        pointMinutes("none", routeKind(setup) ?? "chapter-study", setup?.depth ?? "solid");
      return ids.map(() => Number(r.seconds) / 60 / expected);
    })
    .slice(0, PACE_POINTS);
  if (ratios.length < PACE_MIN_POINTS) return 1;
  return paceMedian(ratios);
}

/** 每天学了多少秒、每个会话一共多少秒 */
export function studyTimeSummary(database: Database, from: number, to: number) {
  const rows = database.sqlite
    .prepare(
      `SELECT t.session_id, t.started_at, t.ended_at, t.seconds, s.subject
         FROM study_time t JOIN sessions s ON s.id = t.session_id
        WHERE t.ended_at > ? AND t.started_at < ? ORDER BY t.started_at`,
    )
    .all(from, to) as {
    session_id: string;
    started_at: number;
    ended_at: number;
    seconds: number;
    subject: string | null;
  }[];
  const days: Record<string, number> = {};
  const subjects: Record<string, number> = {};
  const sessions = new Map<string, number>();
  let total = 0;
  for (const r of rows) {
    const start = Math.max(from, r.started_at);
    const end = Math.min(to, r.ended_at);
    const seconds =
      start === r.started_at && end === r.ended_at
        ? r.seconds
        : Math.min(r.seconds, Math.round((end - start) / SECOND));
    if (seconds <= 0) continue;
    const day = new Date(start);
    const key = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
    days[key] = (days[key] ?? 0) + seconds;
    const subject = r.subject ?? "其他";
    subjects[subject] = (subjects[subject] ?? 0) + seconds;
    sessions.set(r.session_id, (sessions.get(r.session_id) ?? 0) + seconds);
    total += seconds;
  }
  return { total, days, subjects, sessions: Object.fromEntries(sessions) };
}
