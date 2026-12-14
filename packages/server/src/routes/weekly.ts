import {
  checkVault,
  createKickoff,
  createWeekly,
  dayOffset,
  dayPlan,
  defaultTargets,
  deleteStudyLog,
  effortBetween,
  finishStudyLog,
  monday,
  planTextsFor,
  startStudyLog,
  submitWords,
  TARGETS_KEY,
  todayEffort,
  toggleDaily,
  WEEKLY_SINCE_KEY,
  weeklyMinutes,
  weeklyReview,
  weeklySet,
  weeklyWords,
  weekStartFor,
} from "@vesper/agent";
import { localDay } from "@vesper/core";
import type { FastifyReply } from "fastify";
import type { Ctx } from "./ctx.ts";
import { quizTask } from "./weekly-plan.ts";

function dateOf(s: string) {
  const d = new Date(`${s}T00:00:00`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || localDay(d) !== s) throw new Error("日期不对");
  return d;
}

type Week = { weekStart: string };

export function weeklyRoutes(ctx: Ctx, flushStudyTime: () => void) {
  const { app, database, settings, models } = ctx;
  const { sqlite } = database;
  async function run<T>(reply: FastifyReply, fn: () => T | Promise<T>) {
    try {
      return await fn();
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
  }
  async function plan(start: string, days = 7) {
    const root = await settings.get<string>("notes.vaultPath");
    if (!root) return [];
    try {
      return planTextsFor(checkVault(root), start, days);
    } catch {
      throw new Error("周计划读取失败，请检查笔记库");
    }
  }
  function submitted({ weekStart }: Week) {
    if (dateOf(weekStart).getDay() !== 1 || weeklySet(sqlite, weekStart)?.status !== "submitted")
      throw new Error("找不到已交卷的周测");
    return weekStart;
  }
  sqlite
    .prepare("INSERT INTO settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO NOTHING")
    .run(WEEKLY_SINCE_KEY, JSON.stringify(localDay(new Date())), Date.now());
  app.get("/api/weekly", async () => {
    const now = new Date(),
      weekStart = weekStartFor(sqlite, now);
    const set = weeklySet(sqlite, weekStart) ?? null;
    const wordsDone = set?.status === "submitted" && weeklyWords(sqlite, weekStart).graded;
    const isDue = now.getDay() === 0 || (now.getDay() === 1 && localDay(now) !== weekStart);
    // 周一补交后 weekStartFor 已切回新的一周，保留刚交的复盘和没做完的单词入口。
    const previous = dayOffset(weekStart, -7);
    const last =
      now.getDay() === 1 && !isDue && !set
        ? sqlite
            .prepare(`SELECT s.submitted_at FROM weekly_reviews w
       JOIN practice_sets s ON s.id=w.set_id WHERE w.week_start=? AND s.status='submitted'`)
            .get(previous)
        : null;
    const makeup =
      last &&
      (localDay(new Date(Number(last.submitted_at))) === localDay(now) ||
        !weeklyWords(sqlite, previous).graded)
        ? previous
        : null;
    let minutes = set
      ? Number(sqlite.prepare("SELECT minutes FROM practice_sets WHERE id=?").get(set.id)?.minutes)
      : null;
    if (isDue && !set) {
      try {
        const texts = await plan(weekStart);
        minutes = weeklyMinutes(sqlite, weekStart, now, texts);
      } catch {
        /* 计划不可读时仍保留入口，由开始小测报告原因。 */
      }
    }
    return {
      weekStart,
      set,
      wordsDone,
      reviewReady: wordsDone,
      isDue,
      minutes,
      makeup,
      makeupWordsDone: makeup ? weeklyWords(sqlite, makeup).graded : false,
      isMakeup: now.getDay() === 1 && isDue,
    };
  });
  app.post("/api/weekly/start", async (_, reply) =>
    run(reply, async () => {
      const now = new Date(),
        week = weekStartFor(sqlite, now);
      const planTexts = weeklySet(sqlite, week) ? [] : await plan(week);
      const path = await settings.get<string>("notes.vaultPath");
      if (weekStartFor(sqlite, now) !== week) throw new Error("周测已更新，请刷新");
      let planVersion = null;
      if (path && !weeklySet(sqlite, week)) {
        try {
          planVersion = quizTask(checkVault(path), week)?.w.version ?? null;
        } catch {
          /* 不影响组卷 */
        }
      }
      const id = createWeekly(sqlite, { planTexts, now, planVersion });
      ctx.changed("today", "practice");
      return { id };
    }),
  );
  const words = "/api/weekly/:weekStart/words";
  app.get<{ Params: Week }>(words, async (req, reply) =>
    run(reply, () => weeklyWords(sqlite, submitted(req.params))),
  );
  app.post<{ Params: Week; Body: Parameters<typeof submitWords>[2] }>(words, async (req, reply) =>
    run(reply, async () => {
      const result = await submitWords(sqlite, submitted(req.params), req.body, {
        models,
        settings,
      });
      ctx.changed("today");
      return result;
    }),
  );
  app.get<{ Params: Week }>("/api/weekly/:weekStart/review", async (req, reply) =>
    run(reply, () => {
      flushStudyTime();
      return weeklyReview(sqlite, submitted(req.params));
    }),
  );
  app.get<{ Querystring: { from: string; to: string } }>("/api/effort", async (req, reply) =>
    run(reply, () => {
      const { from, to } = req.query;
      if (dateOf(from) > dateOf(to)) throw new Error("起止日期不对");
      flushStudyTime();
      return { days: effortBetween(sqlite, from, to) };
    }),
  );
  app.get("/api/effort/today", async (req) => {
    flushStudyTime();
    const now = new Date();
    const effort = todayEffort(sqlite, now);
    const keys = sqlite
      .prepare("SELECT task_key FROM daily_done WHERE date=? AND task_key LIKE '@%'")
      .all(effort.date)
      .map((r) => String(r.task_key));
    const minimum =
      !keys.includes("@完整计划") && (keys.includes("@保底日") || effort.quietDays >= 2);
    if (minimum && !keys.includes("@保底日")) {
      toggleDaily(sqlite, "@保底日", true, now);
      keys.push("@保底日");
    }
    const log = effort.running;
    return {
      ...effort,
      serverTime: now.getTime(),
      minimum,
      keys: req.ipadDeviceId ? [] : keys,
      running: log && {
        id: log.id,
        subject: log.subject,
        startedAt: log.startedAt,
        ...(req.ipadDeviceId ? {} : { label: log.label, point: log.point }),
      },
    };
  });
  app.put<{ Body: Record<string, number> }>("/api/effort/targets", async (req, reply) =>
    run(reply, async () => {
      const targets = req.body;
      if (
        !targets ||
        Object.keys(targets).length !== Object.keys(defaultTargets).length ||
        !Object.keys(defaultTargets).every(
          (k) =>
            Number.isInteger(targets[k]) && Number(targets[k]) >= 0 && Number(targets[k]) <= 1440,
        )
      )
        throw new Error("目标分钟数不对");
      await settings.set(TARGETS_KEY, targets);
      ctx.changed("today");
      return { targets };
    }),
  );
  app.post<{ Body: { subject: string; label: string } }>("/api/study-logs", async (req, reply) =>
    run(reply, async () => {
      const { subject, label } = req.body ?? {};
      if (
        !["数学", "408", "英语", "政治", "其他"].includes(subject) ||
        typeof label !== "string" ||
        !label.trim() ||
        label.length > 1000
      )
        throw new Error("科目或学习内容不对");
      let text = label.trim();
      if (text === subject) {
        const path = await settings.get<string>("notes.vaultPath");
        if (path) {
          try {
            const tasks =
              dayPlan(checkVault(path), new Date())
                .subjects?.filter((g) => g.subject === subject)
                .flatMap((g) => g.tasks) ?? [];
            text = (tasks.find((t) => !t.done) ?? tasks[0])?.text ?? text;
          } catch {
            /* 计划不可读也能计时 */
          }
        }
      }
      const id = startStudyLog(sqlite, subject, text);
      ctx.changed("today");
      return { id };
    }),
  );
  app.post<{ Params: { id: string }; Body: { check: boolean } }>(
    "/api/study-logs/:id/finish",
    async (req, reply) =>
      run(reply, async () => {
        if (typeof req.body?.check !== "boolean") throw new Error("请指定是否做出口题");
        const now = new Date();
        // 当天这科没安排任务时，用本周计划的范围出题；计划读不了也不影响停表
        const week = req.body.check ? await plan(monday(now)).catch(() => []) : [];
        const result = finishStudyLog(sqlite, req.params.id, req.body.check, now, week);
        ctx.changed("today", "practice");
        return result;
      }),
  );
  app.delete<{ Params: { id: string } }>("/api/study-logs/:id", async (req, reply) =>
    run(reply, () => {
      deleteStudyLog(sqlite, req.params.id);
      ctx.changed("today", "practice");
      return { ok: true };
    }),
  );
  app.post<{ Body: { text?: string } }>("/api/kickoff", async (req, reply) =>
    run(reply, async () => {
      const text = req.body?.text,
        now = new Date();
      if (text !== undefined && (typeof text !== "string" || text.length > 1000))
        throw new Error("起步题范围不对");
      const id = createKickoff(sqlite, {
        text: text?.trim() || (await plan(localDay(now), 1)).join("\n"),
        now,
      });
      ctx.changed("today", "practice");
      return { id };
    }),
  );
}
