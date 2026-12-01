/**
 * 计时器（docs/h8-timer-design.md）：按会话记真正在学的时间，电脑和 iPad 是同一个表。
 * 状态在内存里，每 30 秒和状态变化时写进 study_time（重启最多丢 30 秒）。
 * 一段连续计时一行，换阶段、换计划节点、跨天切段，这样每个节点实际花多久也有了。
 */
import { newId, pointMinutes, type StudyKind, type StudySetup } from "@vesper/core";
import type { Database, SessionTimer } from "@vesper/db";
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
const PACE_NODES = 20;
const PACE_MIN_NODES = 5;

export type TimerPause = "off" | "manual" | "idle" | "away";
export type TimerKind = "input" | "view" | "hidden" | "leave";

export interface TimerDue {
  kind: "time" | "early";
  targetMinutes: number;
  /** 这次的点：学会几个 / 一共几个 */
  done: number;
  total: number;
  spareMinutes: number;
}

export interface TimerState {
  sessionId: string;
  running: boolean;
  /** 为什么没在走；running 时是 null。off = 这次打开后还没开始 */
  paused: TimerPause | null;
  seconds: number;
  /** null = 不限，只往上计 */
  targetMinutes: number | null;
  /** 刚才离开、没算进去的秒数 */
  awaySeconds: number;
  due: TimerDue | null;
}

interface Segment {
  id: string;
  startedAt: number;
  ms: number;
  phase: string | null;
  nodeId: string | null;
  day: string;
}

interface Clock {
  /** 已经落库、已经结束的段 */
  savedMs: number;
  segment: Segment | null;
  paused: TimerPause | null;
  lastTick: number;
  lastActivity: number;
  /** 最后一次动静时这一段走了多久，没动静时退回到这里 */
  msAtActivity: number;
  lastSave: number;
  viewers: Set<string>;
  busy: boolean;
  /** 上一次自动暂停从什么时候起没算 */
  awayFrom: number | null;
  away: { ms: number; until: number } | null;
  due: TimerDue | null;
}

const dayOf = (at: number) => new Date(at).toDateString();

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
  routeProgress?: (sessionId: string) => Promise<{ done: number; total: number } | null>;
  changed?: (sessionId: string) => void;
}

export class StudyTimer {
  private readonly clocks = new Map<string, Clock>();
  /** 控件第一次出现时会话走到多少毫秒，算每题用时 */
  private readonly shown = new Map<string, { sessionId: string; ms: number }>();
  private readonly now: () => number;

  constructor(private readonly deps: TimerDeps) {
    this.now = deps.now ?? Date.now;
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
      segment: null,
      paused: "off",
      lastTick: at,
      lastActivity: at,
      msAtActivity: 0,
      lastSave: at,
      viewers: new Set(),
      busy: false,
      awayFrom: null,
      away: null,
      due: null,
    };
    this.clocks.set(sessionId, clock);
    return clock;
  }

  private where(sessionId: string) {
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
    clock.lastSave = this.now();
    if (!seconds) return;
    this.sqlite
      .prepare(
        `INSERT INTO study_time (id, session_id, started_at, ended_at, seconds, phase, node_id)
         SELECT ?, id, ?, ?, ?, ?, ? FROM sessions WHERE id = ?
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

  private open(sessionId: string, clock: Clock, at: number) {
    clock.segment = {
      id: newId(at),
      startedAt: at,
      ms: 0,
      ...this.where(sessionId),
      day: dayOf(at),
    };
    clock.msAtActivity = 0;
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

  private idleLimit(sessionId: string) {
    const open = this.sqlite
      .prepare(
        `SELECT 1 FROM widgets WHERE session_id = ? AND status = 'open'
            AND kind IN (${WIDGET_ASKS.map((k) => `'${k}'`).join(",")}) LIMIT 1`,
      )
      .get(sessionId);
    return open ? IDLE_ANSWERING : IDLE_READING;
  }

  /** 把表走到现在：睡眠、没动静、跨天、换阶段都在这里处理 */
  private advance(sessionId: string, clock: Clock) {
    const at = this.now();
    const gap = at - clock.lastTick;
    const from = clock.lastTick;
    clock.lastTick = at;
    if (clock.paused || !clock.segment) return;
    if (gap > SLEEP) {
      this.pause(sessionId, clock, "away", from);
      return;
    }
    clock.segment.ms += Math.max(0, gap);
    if (clock.busy) this.touch(clock, at);
    const still = at - clock.lastActivity;
    if (still > IDLE_READING && still > this.idleLimit(sessionId)) {
      clock.segment.ms = Math.max(0, Math.min(clock.segment.ms, clock.msAtActivity + IDLE_CREDIT));
      this.pause(sessionId, clock, "idle", clock.lastActivity + IDLE_CREDIT);
      return;
    }
    const next = this.where(sessionId);
    const { segment } = clock;
    if (
      segment.day !== dayOf(at) ||
      segment.phase !== next.phase ||
      segment.nodeId !== next.nodeId
    ) {
      const sinceActivity = segment.ms - clock.msAtActivity;
      this.close(sessionId, clock);
      this.open(sessionId, clock, at);
      // 换了段，没动静的时间还从原来那次动静算
      clock.msAtActivity = -sinceActivity;
    } else if (at - clock.lastSave >= SAVE_EVERY) this.save(sessionId, clock);
  }

  private touch(clock: Clock, at: number) {
    clock.lastActivity = at;
    clock.msAtActivity = clock.segment?.ms ?? 0;
  }

  private run(sessionId: string, clock: Clock) {
    const at = this.now();
    if (clock.awayFrom !== null) {
      const ms = at - clock.awayFrom;
      clock.away = ms >= AWAY_MIN ? { ms, until: at + RECLAIM_FOR } : null;
      clock.awayFrom = null;
    }
    clock.paused = null;
    clock.lastTick = at;
    this.open(sessionId, clock, at);
    this.touch(clock, at);
  }

  /** 学生发消息、作答：开始计时（手动暂停的也接着走） */
  start(sessionId: string) {
    const id = this.on() ? this.root(sessionId) : null;
    if (!id) return;
    const clock = this.clock(id);
    this.advance(id, clock);
    if (clock.paused) this.run(id, clock);
    else this.touch(clock, this.now());
    this.deps.changed?.(id);
  }

  /** 客户端报的动静。client 是一条连接，全部连接都离开或看不见才停 */
  activity(sessionId: string, client: string, kind: TimerKind) {
    const id = this.on() ? this.root(sessionId) : null;
    if (!id) return;
    const clock = this.clock(id);
    this.advance(id, clock);
    const before = clock.paused;
    if (kind === "hidden" || kind === "leave") {
      clock.viewers.delete(client);
      if (!clock.viewers.size && !clock.paused && !clock.busy)
        this.pause(id, clock, "away", this.now());
    } else {
      clock.viewers.add(client);
      // 只是打开看一眼不算动静；离开回来的、停着的，有动静就接着走
      if (kind === "input" || clock.paused === "away") {
        if (clock.paused === "idle" || clock.paused === "away") this.run(id, clock);
        else if (!clock.paused) this.touch(clock, this.now());
      }
    }
    if (before !== clock.paused) this.deps.changed?.(id);
  }

  /** 一条连接断了 */
  disconnect(client: string) {
    for (const [id, clock] of this.clocks)
      if (clock.viewers.has(client)) this.activity(id, client, "leave");
  }

  busy(sessionId: string, busy: boolean) {
    const id = this.on() ? this.root(sessionId) : null;
    if (!id) return;
    const clock = this.clock(id);
    this.advance(id, clock);
    clock.busy = busy;
    if (!clock.paused) this.touch(clock, this.now());
    // 回完了人已经不在：从现在起停
    if (!busy && !clock.paused && !clock.viewers.size) {
      this.pause(id, clock, "away", this.now());
      this.deps.changed?.(id);
    }
  }

  set(sessionId: string, action: "pause" | "resume" | "reclaim") {
    const id = this.on() ? this.root(sessionId) : null;
    if (!id) return;
    const clock = this.clock(id);
    this.advance(id, clock);
    if (action === "pause" && !clock.paused) this.pause(id, clock, "manual", this.now());
    if (action === "resume" && clock.paused) this.run(id, clock);
    if (action === "reclaim" && clock.away && clock.away.until >= this.now()) {
      const { ms } = clock.away;
      clock.away = null;
      const at = this.now();
      const extra: Segment = {
        id: newId(at),
        startedAt: at - ms,
        ms,
        ...this.where(id),
        day: dayOf(at),
      };
      const current = clock.segment;
      clock.segment = extra;
      this.save(id, clock);
      clock.segment = current;
      clock.savedMs += Math.round(ms / SECOND) * SECOND;
    }
    this.deps.changed?.(id);
  }

  /** 服务端每 15 秒叫一次 */
  async tick() {
    if (!this.on()) return;
    for (const [id, clock] of this.clocks) {
      const before = clock.paused;
      this.advance(id, clock);
      if (clock.away && clock.away.until < this.now()) clock.away = null;
      if (before !== clock.paused) this.deps.changed?.(id);
      await this.checkDue(id);
    }
  }

  private timerRow(id: string) {
    const row = this.sqlite.prepare("SELECT setup, timer FROM sessions WHERE id = ?").get(id);
    if (!row) return null;
    const hasRoute = !!this.sqlite
      .prepare("SELECT 1 FROM widgets WHERE session_id = ? AND kind = 'scope' LIMIT 1")
      .get(id);
    const timer = JSON.parse(String(row.timer ?? "null")) as SessionTimer | null;
    return {
      timer,
      target: timerTarget(JSON.parse(String(row.setup ?? "null")), timer, hasRoute),
    };
  }

  private saveTimer(id: string, patch: SessionTimer) {
    const timer = { ...this.timerRow(id)?.timer, ...patch };
    this.sqlite
      .prepare("UPDATE sessions SET timer = ? WHERE id = ?")
      .run(JSON.stringify(timer), id);
  }

  /** 到时间、或计划提前学完：题答完、夕星回完才出，同一个目标只出一次 */
  async checkDue(sessionId: string) {
    const clock = this.clocks.get(sessionId);
    const row = this.timerRow(sessionId);
    if (!clock || !row || row.target === null || clock.busy || clock.due || clock.paused === "off")
      return;
    const { target, timer } = row;
    const open = this.sqlite
      .prepare(
        `SELECT 1 FROM widgets WHERE session_id = ? AND status = 'open'
            AND kind IN (${WIDGET_ASKS.map((k) => `'${k}'`).join(",")}) LIMIT 1`,
      )
      .get(sessionId);
    if (open) return;
    const minutes = this.total(clock) / MINUTE;
    const time = minutes >= target && (timer?.asked ?? 0) < target;
    const early =
      !time &&
      !timer?.askedEarly &&
      target - minutes >= EARLY_MIN &&
      !!this.sqlite
        .prepare(
          `SELECT 1 FROM plans p WHERE p.session_id = ? AND p.active = 1
              AND EXISTS (SELECT 1 FROM plan_nodes n WHERE n.plan_id = p.id)
              AND NOT EXISTS (SELECT 1 FROM plan_nodes n WHERE n.plan_id = p.id AND n.status IN ('todo', 'doing'))`,
        )
        .get(sessionId) &&
      ["teach", "practice"].includes(this.where(sessionId).phase ?? "");
    if (!time && !early) return;
    this.saveTimer(sessionId, time ? { asked: target } : { askedEarly: true });
    const progress = (await this.deps.routeProgress?.(sessionId)) ?? { done: 0, total: 0 };
    clock.due = {
      kind: time ? "time" : "early",
      targetMinutes: target,
      ...progress,
      spareMinutes: Math.max(0, Math.round(target - minutes)),
    };
    this.deps.changed?.(sessionId);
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
    const row = this.timerRow(sessionId);
    const clock = this.clock(sessionId);
    if (!row || row.target === null) return null;
    this.advance(sessionId, clock);
    // 已经超了的从现在起加，不然选「再学 15 分钟」马上又到
    const over = Math.max(0, Math.ceil(this.total(clock) / MINUTE) - row.target);
    this.saveTimer(sessionId, { extra: (row.timer?.extra ?? 0) + over + minutes });
    clock.due = null;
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
    this.advance(id, clock);
    return {
      sessionId: id,
      running: !clock.paused,
      paused: clock.paused,
      seconds: Math.round(this.total(clock) / SECOND),
      targetMinutes: row.target,
      awaySeconds: clock.away ? Math.round(clock.away.ms / SECOND) : 0,
      due: clock.due,
    };
  }

  /** 题第一次出现：从这里起算这题用时 */
  questionShown(sessionId: string, widgetId: string) {
    const id = this.on() ? this.root(sessionId) : null;
    if (!id || this.shown.has(widgetId)) return;
    const clock = this.clock(id);
    this.advance(id, clock);
    this.shown.set(widgetId, { sessionId: id, ms: this.total(clock) });
  }

  /** 这题用了多久（毫秒，只算在学的时间）；服务重启过就不知道 */
  questionTime(widgetId: string): number | undefined {
    const shown = this.shown.get(widgetId);
    const clock = shown && this.clocks.get(shown.sessionId);
    if (!shown || !clock) return undefined;
    this.advance(shown.sessionId, clock);
    return Math.max(0, Math.round(this.total(clock) - shown.ms));
  }

  /** 计划节点实际用了多少毫秒 */
  private nodeMs(nodeId: string) {
    const saved = this.sqlite
      .prepare("SELECT coalesce(sum(seconds), 0) AS s FROM study_time WHERE node_id = ?")
      .get(nodeId)?.s;
    return Number(saved) * SECOND;
  }

  /** 附在学生消息末尾、只给模型看的一行；没开计时或还没开始就没有 */
  async note(sessionId: string, widgetId?: string): Promise<string | undefined> {
    const id = this.on() ? this.root(sessionId) : null;
    const clock = id ? this.clocks.get(id) : undefined;
    if (!id || id !== sessionId || !clock || clock.paused === "off") return undefined;
    this.advance(id, clock);
    this.save(id, clock);
    const row = this.timerRow(id);
    const minutes = (ms: number) => Math.round(ms / MINUTE);
    const parts = [
      row?.target
        ? `已学 ${minutes(this.total(clock))} / ${row.target} 分钟`
        : `已学 ${minutes(this.total(clock))} 分钟`,
    ];
    const progress = await this.deps.routeProgress?.(id);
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
    const spent = widgetId ? this.questionTime(widgetId) : undefined;
    if (spent !== undefined)
      parts.push(spent < MINUTE ? "这题不到 1 分" : `这题用时 ${minutes(spent)} 分`);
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
      pointMinutes("none", setup?.kind ?? "chapter-study", setup?.depth ?? "solid", factor)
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
      setup?.kind ?? "chapter-study",
    );
  }

  /** 退出前把走着的都落库 */
  flush() {
    for (const [id, clock] of this.clocks) {
      this.advance(id, clock);
      this.save(id, clock);
    }
  }

  forget(sessionIds: Iterable<string>) {
    for (const id of sessionIds) {
      this.clocks.delete(id);
      for (const [widgetId, shown] of this.shown)
        if (shown.sessionId === id) this.shown.delete(widgetId);
    }
  }
}

/** 你的速度：最近 20 个学完的节点「实际 ÷ 预估」的中位数，满 5 个才用，夹在 0.5–2 */
export function paceFactor(database: Database, subject: string | null, kind: StudyKind): number {
  const review = kind === "chapter-review";
  const rows = database.sqlite
    .prepare(
      `SELECT n.point_ids, s.setup, sum(t.seconds) AS seconds
         FROM plan_nodes n JOIN plans p ON p.id = n.plan_id JOIN sessions s ON s.id = p.session_id
         JOIN study_time t ON t.node_id = n.id
        WHERE n.status IN ('done', 'weak') AND s.subject IS ?
          AND (coalesce(json_extract(s.setup, '$.kind'), 'chapter-study') = 'chapter-review') = ?
        GROUP BY n.id ORDER BY max(t.ended_at) DESC LIMIT ${PACE_NODES}`,
    )
    .all(subject, review ? 1 : 0);
  const ratios = rows
    .flatMap((r) => {
      const ids = JSON.parse(String(r.point_ids ?? "[]")) as string[] | null;
      const setup = JSON.parse(String(r.setup ?? "null")) as StudySetup | null;
      // 不到一分钟就标完的是跳过的，不算速度
      if (!ids?.length || Number(r.seconds) < 60) return [];
      const expected = ids.length * pointMinutes("none", kind, setup?.depth ?? "solid");
      return [Number(r.seconds) / 60 / expected];
    })
    .sort((a, b) => a - b);
  if (ratios.length < PACE_MIN_NODES) return 1;
  const mid = ratios.length >> 1;
  const median =
    ratios.length % 2
      ? (ratios[mid] as number)
      : ((ratios[mid - 1] as number) + (ratios[mid] as number)) / 2;
  return Math.round(Math.min(2, Math.max(0.5, median)) * 100) / 100;
}

/** 每天学了多少秒、每个会话一共多少秒 */
export function studyTimeSummary(database: Database, from: number, to: number) {
  const rows = database.sqlite
    .prepare(
      `SELECT t.session_id, t.started_at, t.seconds, s.subject
         FROM study_time t JOIN sessions s ON s.id = t.session_id
        WHERE t.started_at >= ? AND t.started_at < ? ORDER BY t.started_at`,
    )
    .all(from, to) as {
    session_id: string;
    started_at: number;
    seconds: number;
    subject: string | null;
  }[];
  const days: Record<string, number> = {};
  const subjects: Record<string, number> = {};
  let total = 0;
  for (const r of rows) {
    const day = new Date(r.started_at);
    const key = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
    days[key] = (days[key] ?? 0) + r.seconds;
    const subject = r.subject ?? "其他";
    subjects[subject] = (subjects[subject] ?? 0) + r.seconds;
    total += r.seconds;
  }
  return { total, days, subjects };
}
