/** 错题本接口：列表、重做判分、自评（FSRS）、纠正、编辑 / 归档 / 删除、讲题记录、拍照录入。 */
import {
  addManualMistake,
  checkImages,
  checkRedo,
  correctRedo,
  deleteMistake,
  diagnoseMistake,
  type FsrsBefore,
  gradingReports,
  listMistakes,
  type ManualMistake,
  ocrMistake,
  previewIntervals,
  rateMistake,
  revealRedo,
  undoRate,
  updateMistake,
} from "@vesper/agent";
import { ANSWER_RESULTS, type AnswerResult } from "@vesper/core";
import type { Ctx } from "./ctx.ts";

export function mistakeRoutes(ctx: Ctx) {
  const { app, database, models, settings, filesDir } = ctx;
  const sqlite = database.sqlite;
  const deps = { models, settings, filesDir };
  const fail = (reply: { code: (n: number) => { send: (b: unknown) => unknown } }, err: unknown) =>
    reply.code(400).send({ error: (err as Error).message });

  app.get<{ Querystring: { archived?: string } }>("/api/mistakes", async (req) =>
    listMistakes(sqlite, { archived: req.query.archived === "1" }),
  );
  app.get<{ Params: { id: string } }>("/api/mistakes/:id/intervals", async (req) =>
    previewIntervals(sqlite, req.params.id),
  );
  app.get<{ Params: { id: string } }>("/api/mistakes/:id/answer", async (req, reply) => {
    try {
      return revealRedo(sqlite, req.params.id);
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{
    Params: { id: string };
    Body: {
      choice?: string;
      text?: string;
      images?: unknown;
      ink?: { strokes: number[][][]; width: number; height: number } | null;
    };
  }>("/api/mistakes/:id/check", { bodyLimit: 10 * 1024 * 1024 }, async (req, reply) => {
    try {
      const images = checkImages(filesDir, req.body?.images);
      const ink = req.body?.ink;
      const r = await checkRedo(
        database,
        deps,
        req.params.id,
        {
          ...(req.body?.choice ? { choice: String(req.body.choice) } : {}),
          ...(req.body?.text ? { text: String(req.body.text) } : {}),
          images,
        },
        ink && Array.isArray(ink.strokes) ? ink : null,
      );
      ctx.changed("mistakes", "score");
      return r;
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{ Params: { id: string }; Body: { eventId?: string | null; result?: string } }>(
    "/api/mistakes/:id/correct",
    async (req, reply) => {
      const result = req.body?.result as AnswerResult;
      if (!ANSWER_RESULTS.includes(result)) return reply.code(400).send({ error: "结果不对" });
      try {
        const eventId = correctRedo(sqlite, req.params.id, req.body?.eventId ?? null, result);
        ctx.changed("mistakes", "score");
        return { eventId };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string }; Body: { rating?: number; eventId?: string | null } }>(
    "/api/mistakes/:id/rate",
    async (req, reply) => {
      const rating = Number(req.body?.rating);
      if (![1, 2, 3, 4].includes(rating)) return reply.code(400).send({ error: "评分是 1–4" });
      try {
        const r = await rateMistake(database, req.params.id, rating, req.body?.eventId ?? null);
        ctx.changed("mistakes", "today");
        return r;
      } catch (err) {
        return fail(reply, err);
      }
    },
  );
  app.post<{ Params: { id: string }; Body: { before?: FsrsBefore; reviewId?: string } }>(
    "/api/mistakes/:id/rate/undo",
    async (req, reply) => {
      if (!req.body?.before || !req.body.reviewId)
        return reply.code(400).send({ error: "没有可撤销的" });
      undoRate(sqlite, req.params.id, req.body.before, req.body.reviewId);
      ctx.changed("mistakes", "today");
      return { ok: true };
    },
  );

  app.patch<{
    Params: { id: string };
    Body: {
      errorType?: string | null;
      diagnosis?: string | null;
      topic?: string | null;
      archived?: boolean;
    };
  }>("/api/mistakes/:id", async (req) => {
    updateMistake(sqlite, req.params.id, req.body ?? {});
    ctx.changed("mistakes");
    return { ok: true };
  });
  app.delete<{ Params: { id: string } }>("/api/mistakes/:id", async (req) => {
    deleteMistake(sqlite, req.params.id);
    ctx.changed("mistakes", "score");
    return { ok: true };
  });

  app.get("/api/mistakes/reports", async () => gradingReports(sqlite));

  app.post<{ Body: { images?: unknown; source?: string } }>(
    "/api/mistakes/ocr",
    async (req, reply) => {
      try {
        return await ocrMistake(
          deps,
          checkImages(filesDir, req.body?.images),
          String(req.body?.source ?? ""),
        );
      } catch (err) {
        return fail(reply, err);
      }
    },
  );
  app.post<{
    Body: { question?: string; learnerAnswer?: string; correctAnswer?: string; images?: unknown };
  }>("/api/mistakes/diagnose", async (req, reply) => {
    try {
      return await diagnoseMistake(deps, {
        question: String(req.body?.question ?? ""),
        learnerAnswer: String(req.body?.learnerAnswer ?? ""),
        correctAnswer: String(req.body?.correctAnswer ?? ""),
        images: checkImages(filesDir, req.body?.images),
      });
    } catch (err) {
      return fail(reply, err);
    }
  });
  app.post<{ Body: Partial<ManualMistake> }>("/api/mistakes", async (req, reply) => {
    const b = req.body ?? {};
    try {
      const r = await addManualMistake(database, {
        subject: String(b.subject ?? "数学"),
        source: String(b.source ?? ""),
        type: String(b.type ?? "解答"),
        stem: String(b.stem ?? ""),
        options: Array.isArray(b.options) ? b.options : [],
        answer: String(b.answer ?? ""),
        learnerAnswer: String(b.learnerAnswer ?? ""),
        errorType: String(b.errorType ?? ""),
        diagnosis: String(b.diagnosis ?? ""),
        topic: String(b.topic ?? ""),
        images: checkImages(filesDir, b.images),
      });
      ctx.changed("mistakes", "bank");
      return r;
    } catch (err) {
      return fail(reply, err);
    }
  });
}
