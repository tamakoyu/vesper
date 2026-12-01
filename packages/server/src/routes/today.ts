/** 今日页接口：汇总、勾选周计划任务（改笔记库文件）、勾选每日任务（只记在库里）。 */
import { checkVault, todaySummary, toggleDaily, toggleTask } from "@vesper/agent";
import { SCORE_SETTING_KEYS } from "@vesper/db";
import type { Ctx } from "./ctx.ts";

export function todayRoutes(ctx: Ctx, flushStudyTime: () => void) {
  const { app, database, settings } = ctx;
  const vault = async () => {
    const p = await settings.get<string>("notes.vaultPath");
    if (!p) return undefined;
    try {
      return checkVault(p);
    } catch {
      return undefined;
    }
  };

  app.get("/api/today", async (req) => {
    flushStudyTime();
    const summary = todaySummary(database.sqlite, {
      vaultPath: req.ipadDeviceId ? undefined : await vault(),
      examDate: await settings.get<string>(SCORE_SETTING_KEYS.examDate),
      momo:
        (await settings.get<boolean>(SCORE_SETTING_KEYS.momoEnabled)) === false
          ? null
          : await settings.get(SCORE_SETTING_KEYS.momoSync),
    });
    return req.ipadDeviceId
      ? { ...summary, last: null, planError: "周计划可在电脑上查看" }
      : summary;
  });

  app.post<{ Body: { path?: string; line?: number; raw?: string; done?: boolean } }>(
    "/api/today/task",
    async (req, reply) => {
      const root = await vault();
      if (!root) return reply.code(400).send({ error: "还没设笔记库" });
      const b = req.body ?? {};
      try {
        const r = toggleTask(
          root,
          String(b.path ?? ""),
          Number(b.line),
          String(b.raw ?? ""),
          !!b.done,
        );
        ctx.changed("today");
        return r;
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
      }
    },
  );

  app.post<{ Body: { key?: string; done?: boolean } }>("/api/today/daily", async (req, reply) => {
    if (!req.body?.key) return reply.code(400).send({ error: "缺任务" });
    toggleDaily(database.sqlite, req.body.key, !!req.body.done);
    ctx.changed("today");
    return { ok: true };
  });
}
