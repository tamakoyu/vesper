import type { modelUsage } from "@vesper/db";
import type { Ctx } from "./ctx.ts";

export interface UsageTotals {
  calls: number;
  inputTokens: number;
  contextTokens: number;
  cachedTokens: number | null;
  cacheWriteTokens: number | null;
  outputTokens: number;
  reasoningTokens: number | null;
  cacheHitRate: number | null;
}

export interface UsageGroup extends UsageTotals {
  day: string;
  slot: string;
  provider: string;
  model: string;
  purpose: string;
}

export type UsageDetail = Omit<typeof modelUsage.$inferSelect, "at"> & { at: number };

export function usageRoutes({ app, database }: Ctx) {
  const { sqlite } = database;

  app.get<{ Querystring: { days?: string } }>("/api/usage", async (req, reply) => {
    const days = req.query.days === undefined ? 30 : Number(req.query.days);
    const since = new Date();
    since.setHours(0, 0, 0, 0);
    since.setDate(since.getDate() - days + 1);
    if (!Number.isSafeInteger(days) || days < 1 || !Number.isFinite(since.getTime()))
      return reply.code(400).send({ error: "days 必须是正整数" });

    const rows = sqlite
      .prepare(
        `WITH recent AS (
        SELECT *, COALESCE(context_tokens, CASE WHEN ok IS NULL
                    THEN input_tokens + COALESCE(cached_tokens, 0) + COALESCE(cache_write_tokens, 0)
                  END) AS total_input
        FROM model_usage WHERE at >= ?
      )
      SELECT date(at / 1000, 'unixepoch', 'localtime') AS day, slot, provider, model, purpose,
        count(*) AS calls, sum(input_tokens) AS inputTokens,
        sum(COALESCE(total_input, 0)) AS contextTokens,
        sum(cached_tokens) AS cachedTokens, sum(cache_write_tokens) AS cacheWriteTokens,
        sum(output_tokens) AS outputTokens, sum(reasoning_tokens) AS reasoningTokens,
        CASE WHEN sum(total_input) > 0
               AND count(CASE WHEN (total_input > 0 AND cached_tokens IS NULL)
                                OR (total_input IS NULL AND (ok = 1 OR cached_tokens > 0))
                              THEN 1 END) = 0
             THEN sum(cached_tokens) * 1.0 / sum(total_input) END AS cacheHitRate
      FROM recent GROUP BY day, slot, provider, model, purpose
      ORDER BY day DESC, slot, provider, model, purpose`,
      )
      .all(since.getTime()) as unknown as UsageGroup[];
    return rows;
  });

  app.get<{ Params: { id: string }; Querystring: { latest?: string } }>(
    "/api/usage/session/:id",
    async (req) => {
      const latest = req.query.latest === "main";
      const rows = sqlite
        .prepare(
          `SELECT id, at, slot, provider, model, purpose,
          input_tokens AS inputTokens, output_tokens AS outputTokens, cached_tokens AS cachedTokens,
          cache_write_tokens AS cacheWriteTokens, reasoning_tokens AS reasoningTokens,
          context_tokens AS contextTokens,
          context_window AS contextWindow, breakdown, ms, stop_reason AS stopReason, ok,
          session_id AS sessionId, job_id AS jobId
        FROM model_usage WHERE session_id = ?
        ${latest ? "AND slot = 'main' AND purpose = 'session'" : ""}
        ORDER BY at DESC, rowid DESC ${latest ? "LIMIT 1" : ""}`,
        )
        .all(req.params.id) as unknown as (Omit<UsageDetail, "breakdown" | "ok"> & {
        breakdown: string | null;
        ok: number | null;
      })[];
      return rows.map(
        (row): UsageDetail => ({
          ...row,
          ok: row.ok === null ? null : row.ok === 1,
          breakdown: row.breakdown === null ? null : JSON.parse(row.breakdown),
        }),
      );
    },
  );
}
