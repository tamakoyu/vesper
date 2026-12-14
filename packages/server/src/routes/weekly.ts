import {
  applyAdjustments,
  checkVault,
  createKickoff,
  createWeekly,
  defaultTargets,
  deleteStudyLog,
  effortBetween,
  finishStudyLog,
  planTextsFor,
  startStudyLog,
  submitWords,
  TARGETS_KEY,
  todayEffort,
  WEEKLY_SINCE_KEY,
  weeklyReview,
  weeklySet,
  weeklyWords,
  weekStartFor,
} from "@vesper/agent";
import { localDay } from "@vesper/core";
import type { FastifyReply } from "fastify";
import type { Ctx } from "./ctx.ts";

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
    return { weekStart, set, wordsDone, reviewReady: wordsDone, isDue };
  });
  app.post("/api/weekly/start", async (_, reply) =>
    run(reply, async () => {
      const now = new Date(),
        week = weekStartFor(sqlite, now);
      const planTexts = weeklySet(sqlite, week) ? [] : await plan(week);
      if (weekStartFor(sqlite, now) !== week) throw new Error("周测已更新，请刷新");
      const id = createWeekly(sqlite, { planTexts, now });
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
  app.post<{ Params: Week; Body: { ids: string[] } }>(
    "/api/weekly/:weekStart/apply",
    async (req, reply) =>
      run(reply, () => {
        const ids = req.body?.ids;
        if (!Array.isArray(ids) || ids.length > 3 || !ids.every((id) => typeof id === "string"))
          throw new Error("调整编号不对");
        const result = applyAdjustments(sqlite, submitted(req.params), ids);
        ctx.changed("today");
        return result;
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
  app.get("/api/effort/today", async () => {
    flushStudyTime();
    return todayEffort(sqlite);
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
    run(reply, () => {
      const { subject, label } = req.body ?? {};
      if (
        !["数学", "408", "英语", "政治", "其他"].includes(subject) ||
        typeof label !== "string" ||
        !label.trim() ||
        label.length > 1000
      )
        throw new Error("科目或学习内容不对");
      const id = startStudyLog(sqlite, subject, label.trim());
      ctx.changed("today");
      return { id };
    }),
  );
  app.post<{ Params: { id: string }; Body: { check: boolean } }>(
    "/api/study-logs/:id/finish",
    async (req, reply) =>
      run(reply, () => {
        if (typeof req.body?.check !== "boolean") throw new Error("请指定是否做出口题");
        const result = finishStudyLog(sqlite, req.params.id, req.body.check);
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
