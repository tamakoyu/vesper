/** 计时器的接口和走表（H8）：15 秒走一次，状态变了推给正在看这个会话的两端。 */
import {
  currentScope,
  paceFactor,
  StudyTimer,
  setScopeRoutePin,
  studyTimeSummary,
} from "@vesper/agent";
import { pointMinutes } from "@vesper/core";
import type { Database, SettingsRepo } from "@vesper/db";
import type { FastifyInstance } from "fastify";
import type { Hub } from "./hub.ts";

const TICK = 15_000;
const SETTING = "study.timer";
const EXTEND = new Set([15, 30, 60]);

export async function createStudyTimer(database: Database, settings: SettingsRepo, hub: Hub) {
  let enabled = await settings.get<boolean>(SETTING, true);
  const timer: StudyTimer = new StudyTimer({
    database,
    enabled: () => enabled,
    routeProgress: async (sessionId) => {
      const route = (await currentScope({ database, sessionId }))?.state?.scope?.route;
      return route?.details
        ? {
            done: route.details.completed.length,
            total:
              route.now.length + (route.details.budget === null ? route.details.done.length : 0),
            hasLater: route.later.length > 0,
          }
        : null;
    },
    changed: (sessionId) => {
      const state = timer.state(sessionId);
      hub.broadcastSession(sessionId, { type: "timer.state", sessionId, state });
    },
  });
  return {
    timer,
    enabled: () => enabled,
    async setEnabled(on: boolean) {
      await settings.set(SETTING, on);
      if (enabled === on) return;
      if (!on) {
        timer.flush();
        timer.reset();
      }
      enabled = on;
      hub.broadcast({ type: "study-timer.changed", enabled });
      hub.refreshTimers((id) => timer.state(id));
    },
  };
}

type TimerService = Awaited<ReturnType<typeof createStudyTimer>>;

export function studyTimerRoutes(
  app: FastifyInstance,
  database: Database,
  service: TimerService,
  sessionChanged: (sessionId: string) => void,
) {
  const { timer } = service;
  const interval = setInterval(
    () => void timer.tick().catch((err) => app.log.warn({ err }, "走表出错")),
    TICK,
  );
  interval.unref();
  app.addHook("preClose", async () => {
    clearInterval(interval);
    timer.flush();
  });

  app.get("/api/study-timer", async () => ({ enabled: service.enabled() }));
  app.put<{ Body: { enabled?: unknown } }>("/api/study-timer", async (req, reply) => {
    if (typeof req.body?.enabled !== "boolean") return reply.code(400).send({ error: "设置不对" });
    await service.setEnabled(req.body.enabled);
    return { enabled: service.enabled() };
  });

  app.get<{ Querystring: { from?: string; to?: string } }>(
    "/api/study-time",
    async (req, reply) => {
      const from = Number(req.query.from);
      const to = Number(req.query.to);
      if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from)
        return reply.code(400).send({ error: "时间范围不对" });
      timer.flush();
      return studyTimeSummary(database, from, to);
    },
  );

  app.get<{ Params: { id: string } }>("/api/sessions/:id/timer", async (req) =>
    timer.state(req.params.id),
  );

  const takingLater = new Set<string>();
  app.post<{
    Params: { id: string };
    Body: {
      action?: string;
      minutes?: number;
      awayFrom?: number;
      due?: { kind?: string; targetMinutes?: number };
    };
  }>("/api/sessions/:id/timer", async (req, reply) => {
    const { id } = req.params;
    const { action, minutes, due, awayFrom } = req.body ?? {};
    const before = timer.state(id);
    if (!before || before.sessionId !== id)
      return reply.code(404).send({ error: "这个会话不计时" });
    if (
      takingLater.has(id) ||
      (due &&
        (!before.due ||
          before.due.kind !== due.kind ||
          before.due.targetMinutes !== due.targetMinutes))
    )
      return reply.code(409).send({ error: "这张时间卡已处理或正在处理" });
    if ((action === "extend" || action === "more") && before.busy)
      return reply.code(409).send({ error: "等夕星回完再继续" });
    if (action === "reclaim" && awayFrom !== undefined && awayFrom !== before.awayFrom)
      return reply.code(409).send({ error: "这次离开的时间已处理或已过期" });
    switch (action) {
      case "pause":
      case "resume":
      case "reclaim":
        timer.set(id, action);
        break;
      case "show":
        if (before.paused !== "target") return reply.code(409).send({ error: "还未到时间" });
        await timer.checkDue(id, true);
        if (!timer.state(id)?.due)
          return reply.code(409).send({ error: "当前阶段没有可处理的到时间卡" });
        break;
      case "dismiss":
        timer.dismiss(id);
        break;
      case "extend":
        if (typeof minutes !== "number" || !EXTEND.has(minutes))
          return reply.code(400).send({ error: "时间不对" });
        if (timer.extend(id, minutes) === null)
          return reply.code(400).send({ error: "这个会话没有时间目标" });
        sessionChanged(id);
        break;
      case "more": {
        if (before.due?.kind !== "early" || !before.due.hasLater)
          return reply.code(409).send({ error: "当前没有可补进来的点" });
        takingLater.add(id);
        try {
          const added = await takeLater(
            id,
            Math.max(0, before.due.targetMinutes - before.seconds / 60),
          );
          if (!added)
            return reply
              .code(409)
              .send({ error: "剩下的时间放不下下一个完整的点，可以加时或收尾" });
          timer.dismiss(id);
          sessionChanged(id);
        } finally {
          takingLater.delete(id);
        }
        break;
      }
      default:
        return reply.code(400).send({ error: "不认识的操作" });
    }
    return timer.state(id);
  });

  /** 提前学完：从「以后」的队头补进来，装满剩下的时间，只取能放下的完整点 */
  async function takeLater(sessionId: string, spare: number) {
    const widget = await currentScope({ database, sessionId });
    const route = widget?.state?.scope?.route;
    if (!widget || !route) return 0;
    const subject = database.sqlite
      .prepare("SELECT subject FROM sessions WHERE id = ?")
      .get(sessionId)?.subject;
    const factor = paceFactor(database, typeof subject === "string" ? subject : null, route.kind);
    let left = spare;
    let added = 0;
    for (const id of route.later) {
      const cost = pointMinutes("none", route.kind, route.depth, factor);
      if (left < cost) break;
      left -= cost;
      added++;
      await setScopeRoutePin(database, widget.id, id, "now");
    }
    return added;
  }
}
