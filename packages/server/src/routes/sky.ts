/** 拾星页接口：总览（计分引擎 overview，顺手存当天词汇快照）、考点的真题、考点下细知识点的状态。 */
import { leafCoverage, leafQuestions } from "@vesper/agent";
import { ScoreRepo } from "@vesper/db";
import type { Ctx } from "./ctx.ts";

export function skyRoutes(ctx: Ctx) {
  const { app, database } = ctx;
  const score = new ScoreRepo(database);
  app.get("/api/sky/overview", async () => score.overview());
  app.get<{ Querystring: { leaf?: string; limit?: string } }>("/api/sky/questions", async (req) =>
    leafQuestions(
      database.sqlite,
      String(req.query.leaf ?? ""),
      Math.max(1, Math.min(40, Number(req.query.limit) || 10)),
    ),
  );
  app.post<{ Body: { leaves?: string[] } }>("/api/sky/coverage", async (req) =>
    leafCoverage(
      database.sqlite,
      (Array.isArray(req.body?.leaves) ? req.body.leaves : []).map(String).slice(0, 50),
    ),
  );
}
