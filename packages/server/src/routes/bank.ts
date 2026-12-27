/** 题库页接口：索引、题目详情、复核、勘误、题库包。 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  bankIndex,
  checkTypoSelection,
  exportPack,
  fixTypo,
  generateTypoFix,
  importPack,
  previewPack,
  type QuestionEdit,
  questionDetail,
  readSolutionQuestion,
  readTypos,
  removeImported,
  restoreText,
  reviewLabel,
  subjectPoints,
  TYPO_SETTING,
  TypoConflict,
  type TypoSelection,
  type TypoState,
  typoPatch,
  undoReview,
} from "@vesper/agent";
import type { Decision, LabelRow } from "@vesper/db";
import { readAiFixes } from "./ai-fixes.ts";
import type { Ctx } from "./ctx.ts";

const WORK_FILES: Record<string, string> = { 数学: "relabel.db", 408: "relabel-408.db" };

export function bankRoutes(ctx: Ctx) {
  const { app, database, dataDir, filesDir } = ctx;
  const sqlite = database.sqlite;

  // 重标工作库（只读）：复核时的甲、乙、裁决从这里取
  const works = new Map<string, DatabaseSync | undefined>();
  const workOf = (subject: string) => {
    if (!works.get(subject)) {
      const f = dataDir && WORK_FILES[subject] ? join(dataDir, "relabel", WORK_FILES[subject]) : "";
      works.set(subject, f && existsSync(f) ? new DatabaseSync(f, { readOnly: true }) : undefined);
    }
    return works.get(subject);
  };
  const subjectOf = (id: string) =>
    (
      sqlite.prepare("SELECT subject FROM questions WHERE id = ?").get(id) as
        | { subject: string }
        | undefined
    )?.subject ?? "";
  const readTypoState = sqlite.prepare("SELECT value FROM settings WHERE key = ?");
  const writeTypoState =
    sqlite.prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`);
  const typoState = (): Record<string, TypoState> =>
    JSON.parse(String(readTypoState.get(TYPO_SETTING)?.value ?? "{}"));
  const updateTypoState = (update: (all: Record<string, TypoState>) => void) => {
    sqlite.exec("BEGIN IMMEDIATE");
    try {
      const all = typoState();
      update(all);
      writeTypoState.run(TYPO_SETTING, JSON.stringify(all), Date.now());
      sqlite.exec("COMMIT");
    } catch (err) {
      sqlite.exec("ROLLBACK");
      throw err;
    }
  };

  app.get<{ Querystring: { subject?: string } }>("/api/bank", async (req) => {
    const subject = req.query.subject || "数学";
    return bankIndex(sqlite, subject, { typos: readTypos(dataDir), typoState: typoState() });
  });

  app.get<{ Querystring: { subject?: string } }>("/api/bank/points", async (req) =>
    subjectPoints(req.query.subject || "数学"),
  );

  app.get("/api/questions/ai-fixes", { exposeHeadRoute: false }, () =>
    readAiFixes(sqlite, dataDir),
  );

  app.get<{ Params: { id: string } }>("/api/questions/:id", async (req, reply) => {
    const d = questionDetail(sqlite, req.params.id, {
      work: workOf(subjectOf(req.params.id)),
      typos: readTypos(dataDir),
      typoState: typoState(),
    });
    return d ?? reply.code(404).send({ error: "找不到这道题" });
  });

  // 需复核小问：采用甲 / 乙 / 改成其他细点。返回改动前的行，撤销时原样发回来
  app.post<{ Params: { id: string }; Body: { part?: string; take?: string; tested?: string[] } }>(
    "/api/questions/:id/review",
    async (req, reply) => {
      const { part, take, tested } = req.body ?? {};
      let d: Decision;
      if (take === "甲" || take === "乙") {
        if (!part) return reply.code(400).send({ error: "缺小问" });
        d = { questionId: req.params.id, part, take };
      } else if (take === "改" && part && Array.isArray(tested)) {
        d = { questionId: req.params.id, part, take: "改", tested };
      } else return reply.code(400).send({ error: "不认识的复核操作" });
      try {
        const before = reviewLabel(sqlite, workOf(subjectOf(req.params.id)), dataDir, d);
        ctx.changed("bank", "score");
        return { before };
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
      }
    },
  );
  app.post<{ Params: { id: string }; Body: { before?: LabelRow[] } }>(
    "/api/questions/:id/review/undo",
    async (req, reply) => {
      const before = req.body?.before;
      if (!Array.isArray(before) || !before.length)
        return reply.code(400).send({ error: "没有可撤销的内容" });
      undoReview(sqlite, dataDir, req.params.id, before);
      ctx.changed("bank", "score");
      return { ok: true };
    },
  );

  // 编辑题目（原文留底，可撤销）；也可以把待勘误标成不是笔误。
  app.post<{
    Params: { id: string };
    Body: QuestionEdit & { dismiss?: boolean };
  }>("/api/questions/:id/typo", async (req, reply) => {
    try {
      const { dismiss, ...patch } = req.body ?? {};
      if (!dismiss && !Object.keys(patch).length)
        return reply.code(400).send({ error: "没有修改内容" });
      const id = req.params.id;
      updateTypoState((all) => {
        if (dismiss && (!subjectOf(id) || all[id]?.status === "fixed"))
          throw new Error("这道题没有可略过的勘误");
        all[id] = dismiss
          ? { status: "dismissed", at: Date.now() }
          : fixTypo(sqlite, dataDir, id, patch);
      });
      ctx.changed("bank", "practice", "mistakes");
      return { ok: true };
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  });
  const shutdown = new AbortController();
  app.addHook("preClose", async () => shutdown.abort());
  app.post<{ Params: { id: string }; Body: TypoSelection }>(
    "/api/questions/:id/ai-fix",
    async (req, reply) => {
      const { id } = req.params;
      const q = readSolutionQuestion(sqlite, id);
      if (!q) return reply.code(404).send({ error: "找不到这道题" });
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, shutdown.signal]);
      const disconnect = () => controller.abort();
      reply.raw.once("close", disconnect);
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, 120_000);
      try {
        checkTypoSelection(q, req.body);
        if (reply.raw.destroyed) disconnect();
        signal.throwIfAborted();
        // 即使供应商迟迟不结束流，客户端也能按时收到超时错误。
        const cancelled = new Promise<never>((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
        const result = await Promise.race([
          generateTypoFix(ctx, sqlite, q, req.body, signal),
          cancelled,
        ]);
        signal.throwIfAborted();
        if (!result.changed) {
          const current = readSolutionQuestion(sqlite, id);
          if (!current) throw new TypoConflict();
          checkTypoSelection(current, req.body);
          return result;
        }
        const fixId = randomUUID();
        updateTypoState((all) => {
          const current = readSolutionQuestion(sqlite, id);
          if (!current) throw new TypoConflict();
          checkTypoSelection(current, req.body);
          signal.throwIfAborted();
          all[id] = fixTypo(
            sqlite,
            dataDir,
            id,
            typoPatch(current, req.body.field, result.fixed),
            Date.now(),
            { source: "ai", reason: result.reason, fixId },
          );
        });
        ctx.changed("bank", "practice", "mistakes");
        return { ...result, fixId };
      } catch (err) {
        if (timedOut) return reply.code(504).send({ error: "纠错超时，请重试" });
        return reply
          .code(err instanceof TypoConflict ? 409 : 400)
          .send({ error: (err as Error).message });
      } finally {
        clearTimeout(timer);
        reply.raw.off("close", disconnect);
      }
    },
  );
  app.delete<{ Params: { id: string }; Querystring: { fixId?: string } }>(
    "/api/questions/:id/typo",
    async (req, reply) => {
      const id = req.params.id;
      try {
        updateTypoState((all) => {
          const st = all[id];
          if (
            (req.ipadDeviceId && !st?.fixId) ||
            (req.query.fixId !== undefined && req.query.fixId !== st?.fixId)
          )
            throw new TypoConflict();
          if (st?.before) restoreText(sqlite, id, st.before);
          delete all[id];
        });
      } catch (err) {
        if (err instanceof TypoConflict)
          return reply.code(409).send({ error: "这次纠错已不是最近一次修改" });
        throw err;
      }
      ctx.changed("bank", "practice", "mistakes");
      return { ok: true };
    },
  );

  // 题库包：导出直接下载；导入先预览，再确认
  app.get<{ Querystring: { subjects?: string; labels?: string; adapted?: string } }>(
    "/api/bank/pack",
    async (req, reply) => {
      try {
        const { data } = exportPack(sqlite, filesDir, {
          subjects: (req.query.subjects ?? "").split(",").filter(Boolean),
          labels: req.query.labels !== "0",
          adapted: req.query.adapted !== "0",
        });
        const day = new Date().toISOString().slice(0, 10);
        return reply
          .header("content-type", "application/zip")
          .header(
            "content-disposition",
            `attachment; filename="vesper-${day}.vpack"; filename*=UTF-8''${encodeURIComponent(`夕星题库-${day}.vpack`)}`,
          )
          .send(data);
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
      }
    },
  );
  app.addContentTypeParser(
    "application/zip",
    { parseAs: "buffer", bodyLimit: 1024 * 1024 * 1024 },
    (_req, body, done) => done(null, body),
  );
  let pending: { id: string; data: Buffer } | undefined;
  app.post("/api/bank/pack/preview", { bodyLimit: 1024 * 1024 * 1024 }, async (req, reply) => {
    if (!Buffer.isBuffer(req.body)) return reply.code(400).send({ error: "不是文件" });
    try {
      const p = previewPack(sqlite, req.body);
      pending = { id: randomUUID(), data: req.body };
      return { ...p, previewId: pending.id };
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  });
  app.post<{ Body: { previewId?: string } }>("/api/bank/pack/import", async (req, reply) => {
    if (!pending || pending.id !== req.body?.previewId)
      return reply.code(409).send({ error: "题库包预览已失效，请重新选择文件" });
    try {
      ctx.backup("before-pack");
      const r = importPack(sqlite, filesDir, pending.data);
      pending = undefined;
      ctx.changed("bank", "score");
      return r;
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  });
  app.delete<{ Params: { packId: string } }>("/api/bank/pack/:packId", async (req) => {
    const removed = removeImported(sqlite, req.params.packId);
    ctx.changed("bank", "score");
    return { removed };
  });
}
