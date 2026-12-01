/** 计时器的接口和走表（H8）：15 秒走一次，状态变了推给正在看这个会话的两端。 */
import { currentScope, StudyTimer, setScopeRoutePin, studyTimeSummary } from "@vesper/agent";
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
        ? { done: route.details.completed.length, total: route.now.length }
        : null;
    },
    changed: (sessionId) => {
      const state = timer.state(sessionId);
      if (state) hub.broadcastSession(sessionId, { type: "timer.state", state });
    },
  });
  return {
    timer,
    enabled: () => enabled,
    async setEnabled(on: boolean) {
      if (!on) timer.flush();
      await settings.set(SETTING, on);
      enabled = on;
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

  app.post<{ Params: { id: string }; Body: { action?: string; minutes?: number } }>(
    "/api/sessions/:id/timer",
    async (req, reply) => {
      const { id } = req.params;
      const { action, minutes } = req.body ?? {};
      const before = timer.state(id);
      if (!before || before.sessionId !== id)
        return reply.code(404).send({ error: "这个会话不计时" });
      switch (action) {
        case "pause":
        case "resume":
        case "reclaim":
          timer.set(id, action);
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
          await takeLater(id, before.due?.spareMinutes ?? 0);
          timer.dismiss(id);
          sessionChanged(id);
          break;
        }
        default:
          return reply.code(400).send({ error: "不认识的操作" });
      }
      return timer.state(id);
    },
  );

  /** 提前学完：从「以后」的队头补进来，装满剩下的时间，至少补一个 */
  async function takeLater(sessionId: string, spare: number) {
    const widget = await currentScope({ database, sessionId });
    const route = widget?.state?.scope?.route;
    if (!widget || !route) return;
    let left = spare;
    for (const [i, id] of route.later.entries()) {
      const cost = pointMinutes("none", route.kind, route.depth);
      if (i && left < cost) break;
      left -= cost;
      await setScopeRoutePin(database, widget.id, id, "now").catch(() => {});
    }
  }
}
