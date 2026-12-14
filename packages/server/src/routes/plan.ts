import { realpathSync, unlinkSync } from "node:fs";
import {
  applyAdjustments,
  atomic,
  atomicNoteWrite,
  checkVault,
  createWeek,
  editWeek,
  listWeeks,
  type NoteFile,
  NoteFileError,
  type PlanBatch,
  type PlanEdit,
  readNoteFile,
  restoreWeek,
  sameNoteVersion,
  stageNoteWrite,
  stagesFor,
  vaultFile,
  weeklySet,
} from "@vesper/agent";
import { localDay, newId } from "@vesper/core";
import { SCORE_SETTING_KEYS } from "@vesper/db";
import type { FastifyReply } from "fastify";
import type { Ctx } from "./ctx.ts";
import { prepareAdjustments } from "./weekly-plan.ts";

export function planBackup(ctx: Ctx, path: string, now: Date) {
  return (original: string) => {
    if (!ctx.dataDir) throw new Error("找不到备份目录");
    const root = realpathSync(ctx.dataDir);
    const target = `plan-backups/${localDay(now)}/${path}`;
    if (!readNoteFile(root, target)) atomicNoteWrite(root, target, original, null);
  };
}

type Snapshot = { path: string; before: string | null; after: string };
type Applied = { week: string; ids: string; at: number; before: string | null };
type Entry = { root: string; files: Snapshot[]; review?: Applied };
type Write = { original: NoteFile | null; after: string | null };
function removeCreated(root: string, path: string, expected: NoteFile | null) {
  if (!expected || !sameNoteVersion(readNoteFile(root, path)?.version ?? null, expected.version))
    throw new NoteFileError(409, "周计划已变更");
  unlinkSync(vaultFile(root, path));
}

// 所有文件先备份、暂存。包括 SQLite 提交在内的任何一步失败，都按相反顺序恢复已落盘的文件。
function transaction<T>(
  ctx: Ctx,
  root: string,
  run: (publish: (batch: Map<string, Write>) => void) => T,
) {
  const staged: ReturnType<typeof stageNoteWrite>[] = [];
  const rollback: (() => void)[] = [];
  const now = new Date();
  function publish(batch: Map<string, Write>) {
    const commits = Array.from(batch, ([path, { original, after }]) => {
      if (original) planBackup(ctx, path, now)(original.text);
      if (after === null)
        return () => {
          removeCreated(root, path, original);
          if (original) rollback.push(() => atomicNoteWrite(root, path, original.text, null));
        };
      const file = stageNoteWrite(root, path, after, original);
      staged.push(file);
      return () => {
        const saved = file.commit();
        rollback.push(() => {
          if (original) atomicNoteWrite(root, path, original.text, saved);
          else removeCreated(root, path, saved);
        });
      };
    });
    for (const commit of commits) commit();
  }
  try {
    return atomic(ctx.database.sqlite, () => run(publish));
  } catch (error) {
    let failed = false;
    for (const restore of rollback.reverse()) {
      try {
        restore();
      } catch {
        failed = true;
      }
    }
    if (failed) throw new Error("周计划在回滚时又被修改，请检查计划和备份");
    throw error;
  } finally {
    for (const file of staged) file.discard();
  }
}

export function planRoutes(ctx: Ctx) {
  const { app, settings, database } = ctx;
  const history = new Map<string, Entry>();
  function remember(entry: Entry) {
    const undo = newId();
    history.set(undo, entry);
    if (history.size > 50) history.delete(history.keys().next().value as string);
    return undo;
  }
  // 局域网入口只放行 ipad.ts 白名单里的路由，这些接口都不在其中。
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
        return {
          weeks,
          examDate,
          stages: stagesFor(examDate),
          dailyDone,
          submitted: weeklySet(database.sqlite, from)?.status === "submitted",
        };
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
        const undo = remember({ root, files: [{ path, before, after }] });
        ctx.changed("today");
        return { week, undo };
      }),
  );
  app.post<{ Body: { undo: string } }>("/api/plan/undo", (req, reply) =>
    withVault(reply, (root) => {
      const undo = req.body?.undo;
      const item = history.get(undo);
      if (!item || root !== item.root) throw new Error("撤销已失效");
      const week = transaction(ctx, root, (publish) => {
        const r = item.review;
        if (
          r &&
          !database.sqlite
            .prepare(
              "UPDATE weekly_reviews SET applied=?,applied_at=NULL WHERE week_start=? AND applied=? AND applied_at=?",
            )
            .run(r.before, r.week, r.ids, r.at).changes
        )
          throw new Error("复盘已更新，无法撤销");
        const batch: PlanBatch = new Map();
        let restored: ReturnType<typeof restoreWeek> | undefined;
        for (const { path, before, after } of item.files) {
          if (before !== null) restored = restoreWeek(root, path, after, before, undefined, batch);
        }
        const writes = new Map<string, Write>(batch);
        for (const { path, before, after } of item.files) {
          if (before !== null) continue;
          const original = readNoteFile(root, path);
          if (original?.text !== after) throw new NoteFileError(409, "周计划已变更");
          writes.set(path, { original, after: null });
        }
        publish(writes);
        return restored;
      });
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

  app.post<{ Params: { weekStart: string }; Body: { ids: string[] } }>(
    "/api/weekly/:weekStart/apply",
    (req, reply) =>
      withVault(reply, (root) => {
        const { weekStart: week } = req.params;
        const ids = req.body?.ids;
        if (
          !Array.isArray(ids) ||
          ids.length > 3 ||
          new Set(ids).size !== ids.length ||
          !ids.every((id) => typeof id === "string")
        )
          throw new Error("调整编号不对");
        const { sqlite } = database;
        if (weeklySet(sqlite, week)?.status !== "submitted" || new Date(week).getUTCDay() !== 1)
          throw new Error("找不到已交卷的周测");
        if (!ids.length) return { applied: [] };
        const now = new Date();
        const entry = transaction(ctx, root, (publish) => {
          const row = sqlite
            .prepare("SELECT applied FROM weekly_reviews WHERE week_start=?")
            .get(week);
          let entry: Entry | undefined;
          applyAdjustments(sqlite, week, ids, now, (selected) => {
            const batch = prepareAdjustments(root, week, selected, now);
            const files = Array.from(batch, ([path, { original, after }]) => ({
              path,
              before: original?.text ?? null,
              after,
            }));
            entry = {
              root,
              files,
              review: {
                week,
                ids: JSON.stringify(ids),
                at: now.getTime(),
                before: row?.applied as string | null,
              },
            };
            publish(batch);
          });
          return entry;
        });
        if (!entry)
          return {
            undo:
              [...history].find(([, v]) => v.root === root && v.review?.week === week)?.[0] ?? null,
          };
        const undo = remember(entry);
        ctx.changed("today");
        return { undo };
      }),
  );
}
