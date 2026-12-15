/**
 * macOS 系统小组件（apps/desktop/widget）：把接下来几天的计划写成文件给它看，把它的勾选写回计划。
 *
 * 小组件在沙箱里，和应用只共用一个文件夹：
 *   today.json         这里写
 *   actions/<id>.json  小组件写，一次勾选一个文件；处理完删掉
 * 应用没开时的勾选会攒在 actions/ 里，下次启动时补上。
 */
import { createHash } from "node:crypto";
import {
  type FSWatcher,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  watch,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  checkVault,
  type DayPlan,
  dayPlan,
  finishStudyLog,
  type PlanTask,
  startStudyLog,
  todayEffort,
  toggleDaily,
  toggleTask,
} from "@vesper/agent";
import { briefTask, localDay } from "@vesper/core";
import { SCORE_SETTING_KEYS } from "@vesper/db";
import type { Hub } from "./hub.ts";
import type { Ctx } from "./routes/ctx.ts";

/** 写几天：应用一直没开，过了零点小组件也有新一天的任务 */
const DAYS = 7;
const POLL = 60_000;

export interface WidgetTask {
  id: string;
  subject: string;
  text: string;
  done: boolean;
  /** 背单词那条带上墨墨今天的进度「40/150」 */
  note?: string;
}
interface Found extends WidgetTask {
  task: PlanTask;
}

/** 当天的任务，带上和勾没勾无关的编号 */
function tasksOf(sqlite: DatabaseSync, plan: DayPlan, date: string): Found[] {
  const done = new Set(
    sqlite
      .prepare("SELECT task_key FROM daily_done WHERE date = ?")
      .all(date)
      .map((r) => String(r.task_key)),
  );
  const seen = new Map<string, number>();
  return (plan.subjects ?? []).flatMap((s) =>
    s.tasks.map((task) => {
      const base = `${date}|${s.subject}|${task.text}`;
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      return {
        id: createHash("sha256").update(`${base}|${n}`).digest("hex").slice(0, 16),
        subject: s.subject,
        text: briefTask(task.text),
        done: task.kind === "daily" && task.key ? done.has(task.key) : task.done,
        task,
      };
    }),
  );
}

const dayAt = (now: Date, offset: number) =>
  new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset, 12);

export function widgetSnapshot(
  sqlite: DatabaseSync,
  o: {
    root: string | undefined;
    theme: string | undefined;
    momo: unknown;
    examDate?: string | undefined;
    now?: Date;
  },
) {
  const now = o.now ?? new Date();
  const momo = o.momo as
    | { at?: number; progress?: { finished?: number; total?: number } | null }
    | null
    | undefined;
  const at = (i: number) => {
    const day = dayAt(now, i);
    const date = localDay(day);
    return { date, tasks: o.root ? tasksOf(sqlite, dayPlan(o.root, day), date) : [] };
  };
  const momoDay = momo?.progress && momo.at ? localDay(new Date(momo.at)) : null;
  const note = `${momo?.progress?.finished ?? 0}/${momo?.progress?.total ?? 0}`;
  const monday = -((now.getDay() + 6) % 7);
  return {
    version: 2,
    theme: o.theme ?? null,
    exam: o.examDate ?? null,
    days: Array.from({ length: DAYS }, (_, i) => {
      const { date, tasks } = at(i);
      return {
        date,
        tasks: tasks.map(({ task, ...t }) => ({
          ...t,
          ...(date === momoDay && /单词|\d\s*词/.test(task.text) ? { note } : {}),
        })),
      };
    }),
    // 这周和下周每天的完成数：过了周日也有新一周的
    week: Array.from({ length: 14 }, (_, i) => {
      const { date, tasks } = at(monday + i);
      return { date, done: tasks.filter((t) => t.done).length, total: tasks.length };
    }),
  };
}

/**
 * 「今日时间」小组件要的数：各计时项目今天的总秒数、目标，正在计时的那项。
 * 兼容两种 todayEffort：按设置排好的 items，或旧的按科目 subjects + targets。
 */
export function timeSnapshot(sqlite: DatabaseSync, now = new Date()) {
  const e = todayEffort(sqlite, now) as unknown as {
    items?: { name: string; minutes: number; verified: number; unverified: number }[];
    subjects?: Record<string, { verified: number; unverified: number }>;
    targets?: Record<string, number>;
    running?: { subject: string; startedAt: number } | null;
  };
  const items =
    e.items ??
    Object.entries(e.targets ?? {}).map(([name, minutes]) => ({
      name,
      minutes,
      ...(e.subjects?.[name] ?? { verified: 0, unverified: 0 }),
    }));
  const list = items.map((i) => ({
    name: i.name,
    minutes: i.minutes,
    seconds: Math.round(i.verified + i.unverified),
  }));
  const run = e.running;
  return {
    date: localDay(now),
    items: list,
    running: run
      ? {
          name: run.subject,
          startedAt: Number(run.startedAt),
          seconds: list.find((i) => i.name === run.subject)?.seconds ?? 0,
        }
      : null,
  };
}

/** 小组件上点了开始 / 停止：同时只有一项在计时，开新的先停旧的；从小组件停表不出出口题 */
export function applyTimerAction(sqlite: DatabaseSync, action: WidgetAction) {
  const name = typeof action.name === "string" ? action.name : "";
  const at = new Date(typeof action.at === "number" ? action.at : Date.now());
  if (!name || (action.op !== "start" && action.op !== "stop")) return false;
  const running = sqlite
    .prepare("SELECT id, subject FROM study_logs WHERE status = 'running'")
    .get() as { id: string; subject: string } | undefined;
  if (action.op === "stop") {
    if (running?.subject !== name) return false;
    finishStudyLog(sqlite, running.id, false, at);
    return true;
  }
  if (running?.subject === name) return false;
  if (running) finishStudyLog(sqlite, running.id, false, at);
  startStudyLog(sqlite, name, name, at);
  return true;
}

interface WidgetAction {
  kind?: unknown;
  op?: unknown;
  name?: unknown;
  id?: unknown;
  date?: unknown;
  done?: unknown;
  at?: number;
}

/** 照小组件的勾选改计划。任务已经改名或删掉时什么都不做 */
export function applyWidgetAction(
  sqlite: DatabaseSync,
  root: string | undefined,
  action: WidgetAction,
) {
  const date = String(action.date ?? "");
  if (!root || !/^\d{4}-\d{2}-\d{2}$/.test(date) || typeof action.done !== "boolean") return false;
  const at = new Date(`${date}T12:00:00`);
  const plan = dayPlan(root, at);
  const hit = tasksOf(sqlite, plan, date).find((t) => t.id === action.id);
  if (!hit || hit.done === action.done) return false;
  const { task } = hit;
  if (task.kind === "daily" && task.key) toggleDaily(sqlite, task.key, action.done, at);
  else if (plan.path && task.line !== undefined && task.raw)
    toggleTask(root, plan.path, task.line, task.raw, action.done);
  else return false;
  return true;
}

export function desktopWidget(ctx: Ctx, hub: Hub, o: { dir: string; reload: () => void }) {
  const { app, database, settings } = ctx;
  const actions = join(o.dir, "actions");
  const file = join(o.dir, "today.json");
  let written = "";
  let timer: NodeJS.Timeout | undefined;
  let watcher: FSWatcher | undefined;
  let running: Promise<void> | null = null;
  let again = false;
  let closed = false;

  const vault = async () => {
    const p = await settings.get<string>("notes.vaultPath");
    try {
      return p ? checkVault(p) : undefined;
    } catch {
      return undefined;
    }
  };

  async function run() {
    const root = await vault();
    const handled: string[] = [];
    const queue = readdirSync(actions)
      .filter((f) => f.endsWith(".json"))
      .flatMap((f) => {
        const path = join(actions, f);
        try {
          return [{ path, ...(JSON.parse(readFileSync(path, "utf8")) as WidgetAction) }];
        } catch {
          handled.push(path);
          return [];
        }
      })
      .sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
    let changed = false;
    for (const action of queue) {
      const timerAction = action.kind === "timer";
      // 勾任务要读笔记库，暂时读不到（比如移动硬盘没插）时先留着；计时不用
      if (!timerAction && !root) continue;
      try {
        changed =
          (timerAction
            ? applyTimerAction(database.sqlite, action)
            : applyWidgetAction(database.sqlite, root, action)) || changed;
      } catch (err) {
        app.log.warn({ err }, "小组件的操作没写进去");
      }
      handled.push(action.path);
    }
    const snapshot = JSON.stringify({
      ...widgetSnapshot(database.sqlite, {
        root,
        theme: (await settings.get<{ theme?: string }>("appearance"))?.theme,
        examDate: await settings.get<string>(SCORE_SETTING_KEYS.examDate),
        momo:
          (await settings.get<boolean>(SCORE_SETTING_KEYS.momoEnabled)) === false
            ? null
            : await settings.get(SCORE_SETTING_KEYS.momoSync),
      }),
      time: timeSnapshot(database.sqlite),
    });
    // 先写新内容再删勾选，小组件任何时候读到的都是对的
    const fresh = snapshot !== written;
    if (fresh) {
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, snapshot, { mode: 0o600 });
      renameSync(tmp, file);
      written = snapshot;
    }
    for (const path of handled) rmSync(path, { force: true });
    if (fresh || handled.length) o.reload();
    if (changed) ctx.changed("today");
  }

  function sync(): Promise<void> {
    if (closed) return Promise.resolve();
    if (running) {
      again = true;
      return running;
    }
    running = run()
      .catch((err) => app.log.warn({ err }, "更新小组件出错"))
      .finally(() => {
        running = null;
        if (again) {
          again = false;
          void sync();
        }
      });
    return running;
  }
  const soon = () => {
    clearTimeout(timer);
    timer = setTimeout(() => void sync(), 120);
  };

  mkdirSync(actions, { recursive: true, mode: 0o700 });
  const off = hub.onBroadcast((msg) => {
    if (
      msg.type === "appearance.changed" ||
      (msg.type === "data.changed" && msg.what.some((w) => w === "today" || w === "vocab"))
    )
      soon();
  });
  try {
    watcher = watch(actions, soon);
    watcher.on("error", () => watcher?.close());
  } catch {
    // 监听不了就靠下面每分钟一次
  }
  // 直接在 Obsidian 里改的计划、跨过零点，都靠这里
  const poll = setInterval(() => void sync(), POLL);
  poll.unref();
  app.addHook("preClose", async () => {
    closed = true;
    clearInterval(poll);
    clearTimeout(timer);
    watcher?.close();
    off();
    await running;
  });
  void sync();
  return { sync };
}
