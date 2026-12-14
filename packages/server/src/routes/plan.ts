import { realpathSync } from "node:fs";
import {
  atomicNoteWrite,
  checkVault,
  createWeek,
  editWeek,
  listWeeks,
  NoteFileError,
  type PlanEdit,
  readNoteFile,
  restoreWeek,
  stagesFor,
} from "@vesper/agent";
import { localDay, newId } from "@vesper/core";
import { SCORE_SETTING_KEYS } from "@vesper/db";
import type { FastifyReply } from "fastify";
import type { Ctx } from "./ctx.ts";

export function planBackup(ctx: Ctx, path: string, now: Date) {
  return (original: string) => {
    if (!ctx.dataDir) throw new Error("找不到备份目录");
    const root = realpathSync(ctx.dataDir);
    const target = `plan-backups/${localDay(now)}/${path}`;
    if (!readNoteFile(root, target)) atomicNoteWrite(root, target, original, null);
  };
}

export function planRoutes(ctx: Ctx) {
  const { app, settings, database } = ctx;
  const history = new Map<string, { root: string; path: string; before: string; after: string }>();
  // 局域网入口只放行 ipad.ts 白名单里的路由，这四个接口都不在其中。
  async function withVault(reply: FastifyReply, run: (root: string) => unknown) {
    try {
      const path = await settings.get<string>("notes.vaultPath");
      if (!path) throw new Error("还没设笔记库");
      return run(checkVault(path));
    } catch (err) {
      const status = err instanceof NoteFileError ? err.statusCode : 400;
      return reply.code(status).send({
        error: status === 409 ? "周计划文件改过了，请刷新后再试" : (err as Error).message,
      });
    }
  }
  app.get<{ Querystring: { from?: string; to?: string; date?: string } }>(
    "/api/plan",
    async (req, reply) => {
      const now = new Date();
      const examDate =
        (await settings.get<string>(SCORE_SETTING_KEYS.examDate)) ||
        `${now.getFullYear() + (now.getMonth() >= 11 ? 1 : 0)}-12-20`;
      return withVault(reply, (root) => {
        const { date = localDay(now), from = date, to = date } = req.query;
        const weeks = listWeeks(root, from, to);
        const dailyDone = database.sqlite
          .prepare("SELECT date, task_key AS key FROM daily_done WHERE date BETWEEN ? AND ?")
          .all(from, to);
        return { weeks, examDate, stages: stagesFor(examDate), dailyDone };
      });
    },
  );
  app.post<{ Body: { path: string; edits: PlanEdit[]; version?: string } }>(
    "/api/plan/edit",
    (req, reply) =>
      withVault(reply, (root) => {
        const { path, edits, version } = req.body ?? {};
        const now = new Date();
        const { before, after, week } = editWeek(
          root,
          path,
          edits,
          now,
          planBackup(ctx, path, now),
          version,
        );
        const undo = newId();
        history.set(undo, { root, path, before, after });
        if (history.size > 50) history.delete(history.keys().next().value as string);
        ctx.changed("today");
        return { week, undo };
      }),
  );
  app.post<{ Body: { undo: string } }>("/api/plan/undo", (req, reply) =>
    withVault(reply, (root) => {
      const undo = req.body?.undo;
      const item = history.get(undo);
      if (!item || root !== item.root) throw new Error("撤销已失效");
      const week = restoreWeek(
        root,
        item.path,
        item.after,
        item.before,
        planBackup(ctx, item.path, new Date()),
      );
      history.delete(undo);
      ctx.changed("today");
      return { week };
    }),
  );
  app.post<{ Body: { start: string } }>("/api/plan/week", (req, reply) =>
    withVault(reply, (root) => {
      const week = createWeek(root, req.body?.start);
      ctx.changed("today");
      return { week };
    }),
  );
}
