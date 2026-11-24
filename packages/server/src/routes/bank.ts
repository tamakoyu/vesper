/** 题库页接口：索引、题目详情、复核、勘误、题库包。 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  bankIndex,
  exportPack,
  fixTypo,
  importPack,
  previewPack,
  questionDetail,
  readTypos,
  removeImported,
  restoreText,
  reviewLabel,
  subjectPoints,
  TYPO_SETTING,
  type TypoState,
  undoReview,
} from "@vesper/agent";
import type { Decision, LabelRow } from "@vesper/db";
import type { Ctx } from "./ctx.ts";

const WORK_FILES: Record<string, string> = { 数学: "relabel.db", 408: "relabel-408.db" };

export function bankRoutes(ctx: Ctx) {
  const { app, database, settings, dataDir, filesDir } = ctx;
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
  const typoState = () => settings.get<Record<string, TypoState>>(TYPO_SETTING, {});

  app.get<{ Querystring: { subject?: string } }>("/api/bank", async (req) => {
    const subject = req.query.subject || "数学";
    return bankIndex(sqlite, subject, { typos: readTypos(dataDir), typoState: await typoState() });
  });

  app.get<{ Querystring: { subject?: string } }>("/api/bank/points", async (req) =>
    subjectPoints(req.query.subject || "数学"),
  );

  app.get<{ Params: { id: string } }>("/api/questions/:id", async (req, reply) => {
    const d = questionDetail(sqlite, req.params.id, {
      work: workOf(subjectOf(req.params.id)),
      typos: readTypos(dataDir),
      typoState: await typoState(),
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

  // 勘误：改题面 / 答案 / 解析（原文留底，可撤销）；或者标成不是笔误
  app.post<{
    Params: { id: string };
    Body: { stem?: string; answer?: string | null; analysis?: string | null; dismiss?: boolean };
  }>("/api/questions/:id/typo", async (req, reply) => {
    const all = await typoState();
    try {
      const state: TypoState = req.body?.dismiss
        ? { status: "dismissed", at: Date.now() }
        : fixTypo(sqlite, dataDir, req.params.id, {
            ...(typeof req.body?.stem === "string" ? { stem: req.body.stem } : {}),
            ...(req.body?.answer !== undefined ? { answer: req.body.answer } : {}),
            ...(req.body?.analysis !== undefined ? { analysis: req.body.analysis } : {}),
          });
      await settings.set(TYPO_SETTING, { ...all, [req.params.id]: state });
      ctx.changed("bank");
      return state;
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  });
  app.delete<{ Params: { id: string } }>("/api/questions/:id/typo", async (req) => {
    const all = await typoState();
    const st = all[req.params.id];
    if (st?.before) restoreText(sqlite, req.params.id, st.before);
    delete all[req.params.id];
    await settings.set(TYPO_SETTING, all);
    ctx.changed("bank");
    return { ok: true };
  });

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
  let pending: Buffer | null = null;
  app.post("/api/bank/pack/preview", { bodyLimit: 1024 * 1024 * 1024 }, async (req, reply) => {
    if (!Buffer.isBuffer(req.body)) return reply.code(400).send({ error: "不是文件" });
    try {
      const p = previewPack(sqlite, req.body);
      pending = req.body;
      return p;
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  });
  app.post("/api/bank/pack/import", async (_req, reply) => {
    if (!pending) return reply.code(400).send({ error: "先选题库包" });
    try {
      ctx.backup("before-pack");
      const r = importPack(sqlite, filesDir, pending);
      pending = null;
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
