import {
  gradeSpecialty,
  type SpecialtyAnswer,
  type SpecialtySubject,
  specialtyOverview,
  startSpecialty,
  undoSpecialtyMistake,
} from "@vesper/agent";
import type { Ctx } from "./ctx.ts";

const isSubject = (value: unknown): value is SpecialtySubject =>
  value === "数学" || value === "408";
const isKind = (value: unknown): value is "calculation" | "contrast" =>
  value === "calculation" || value === "contrast";

export function specialtyRoutes(ctx: Ctx) {
  const { app, database } = ctx;
  app.get<{ Querystring: { subject?: string } }>("/api/specialty", async (req, reply) => {
    if (!isSubject(req.query.subject)) return reply.code(400).send({ error: "不认识的科目" });
    return specialtyOverview(database.sqlite, req.query.subject);
  });
  app.post<{
    Params: { kind: string };
    Body: { groupId?: string; moduleName?: string; retryIds?: string[] };
  }>("/api/specialty/:kind/start", async (req, reply) => {
    const { kind } = req.params;
    const { groupId, moduleName, retryIds } = req.body ?? {};
    if (
      !isKind(kind) ||
      typeof groupId !== "string" ||
      (retryIds !== undefined && (!Array.isArray(retryIds) || retryIds.length > 10))
    )
      return reply.code(400).send({ error: "不认识的专项" });
    try {
      return startSpecialty(database.sqlite, kind, groupId, moduleName, retryIds);
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });
  app.post<{ Params: { kind: string }; Body: Partial<SpecialtyAnswer> }>(
    "/api/specialty/:kind/answer",
    async (req, reply) => {
      const { kind } = req.params;
      const { attemptId, runId, groupId, questionId, answer, durationMs } = req.body ?? {};
      if (
        !isKind(kind) ||
        typeof attemptId !== "string" ||
        !/^[a-f0-9-]{36}$/.test(attemptId) ||
        typeof runId !== "string" ||
        runId.length !== 36 ||
        typeof groupId !== "string" ||
        typeof questionId !== "string" ||
        typeof answer !== "string" ||
        !answer.trim() ||
        answer.length > 400 ||
        typeof durationMs !== "number" ||
        !Number.isInteger(durationMs) ||
        durationMs < 0 ||
        durationMs > 3600_000
      )
        return reply.code(400).send({ error: "作答内容无效" });
      try {
        const result = gradeSpecialty(database, kind, {
          attemptId,
          runId,
          groupId,
          questionId,
          answer,
          durationMs,
        });
        ctx.changed("bank", "mistakes", "score", "today");
        return result;
      } catch (error) {
        return reply.code(400).send({ error: (error as Error).message });
      }
    },
  );
  app.delete<{ Params: { eventId: string } }>(
    "/api/specialty/mistakes/:eventId",
    async (req, reply) => {
      if (!undoSpecialtyMistake(database.sqlite, req.params.eventId))
        return reply.code(409).send({ error: "错题记录已发生变化，无法撤销" });
      ctx.changed("mistakes", "bank", "score");
      return { ok: true };
    },
  );
}
