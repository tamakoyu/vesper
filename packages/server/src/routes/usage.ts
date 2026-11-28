import type { modelUsage } from "@vesper/db";
import { CHATGPT_PROVIDER, type Quota } from "@vesper/models";
import type { Ctx } from "./ctx.ts";

/** 单价：元 / 百万 token。订阅（ChatGPT 登录）不按 token 计费，没有单价 */
export interface Price {
  input: number;
  cacheRead: number;
  output: number;
}

/** 内置的已知单价（百炼忙时价，2026-11）；设置里按模型 id 覆盖，键是模型 id */
const BUILTIN_PRICES: [RegExp, Price][] = [
  [/^deepseek-v4\.1-flash/, { input: 2, cacheRead: 0.04, output: 8 }],
];
export const PRICES_KEY = "models.prices";
export const quotaKey = (provider: string) => `usage.quota.${provider}`;

export function priceOf(model: string, custom: Record<string, Price>): Price | null {
  return custom[model] ?? BUILTIN_PRICES.find(([re]) => re.test(model))?.[1] ?? null;
}

/** 这次调用是不是走订阅（不计费，计入订阅额度） */
export const isSubscription = (provider: string, model: string, oauthOpenai: boolean) =>
  provider === CHATGPT_PROVIDER || (provider === "openai" && oauthOpenai && !!model);

export interface SessionUsageSummary {
  calls: number;
  contextTokens: number;
  cachedTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  /** 按单价估算的费用（元）；没有单价的调用不算在里面 */
  cost: number | null;
  /** 有调用没有单价（费用只是一部分） */
  costPartial: boolean;
  /** 最近一次主线调用：上下文占用 */
  latest: {
    contextTokens: number;
    contextWindow: number | null;
    provider: string;
    model: string;
    at: number;
  } | null;
  /** 最近一次主线调用走的是订阅 */
  subscription: boolean;
}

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

export function usageRoutes({ app, database, settings, models }: Ctx) {
  const { sqlite } = database;

  /** 旧的 OpenAI 提供商是不是用 ChatGPT 登录的（那样也是订阅） */
  const oauthOpenai = async () =>
    (await models.listProviders()).find((p) => p.id === "openai")?.configured === "chatgpt";

  app.get<{ Params: { id: string } }>("/api/usage/session/:id/summary", async (req) => {
    const rows = sqlite
      .prepare(
        `SELECT at, slot, provider, model, purpose, output_tokens AS output,
          COALESCE(cached_tokens, 0) AS cached, COALESCE(reasoning_tokens, 0) AS reasoning,
          COALESCE(context_tokens, input_tokens + COALESCE(cached_tokens, 0) + COALESCE(cache_write_tokens, 0)) AS ctx,
          context_window AS win
        FROM model_usage WHERE session_id = ? ORDER BY at, rowid`,
      )
      .all(req.params.id) as {
      at: number;
      slot: string;
      provider: string;
      model: string;
      purpose: string;
      output: number;
      cached: number;
      reasoning: number;
      ctx: number;
      win: number | null;
    }[];
    const custom = await settings.get<Record<string, Price>>(PRICES_KEY, {});
    const oauth = await oauthOpenai();
    let cost: number | null = null;
    let partial = false;
    for (const r of rows) {
      if (isSubscription(r.provider, r.model, oauth)) continue;
      const p = priceOf(r.model, custom);
      if (!p) {
        partial = true;
        continue;
      }
      cost =
        (cost ?? 0) +
        ((r.ctx - r.cached) * p.input + r.cached * p.cacheRead + r.output * p.output) / 1e6;
    }
    const main = rows.findLast((r) => r.purpose === "session" || r.purpose === "branch");
    const summary: SessionUsageSummary = {
      calls: rows.length,
      contextTokens: rows.reduce((a, r) => a + r.ctx, 0),
      cachedTokens: rows.reduce((a, r) => a + r.cached, 0),
      outputTokens: rows.reduce((a, r) => a + r.output, 0),
      reasoningTokens: rows.reduce((a, r) => a + r.reasoning, 0),
      cost,
      costPartial: partial && cost !== null,
      latest: main
        ? {
            contextTokens: main.ctx,
            contextWindow: main.win,
            provider: main.provider,
            model: main.model,
            at: main.at,
          }
        : null,
      subscription: main ? isSubscription(main.provider, main.model, oauth) : false,
    };
    return summary;
  });

  /** 订阅额度：默认给最近一次读到的；refresh=1 时去查一次（只读，不扣额度） */
  app.get<{ Querystring: { refresh?: string } }>("/api/usage/quota", async (req) => {
    if (req.query.refresh === "1") {
      const fresh = await models.fetchQuota(CHATGPT_PROVIDER).catch(() => null);
      if (fresh) return fresh;
    }
    return (
      models.quota(CHATGPT_PROVIDER) ??
      (await settings.get<Quota | null>(quotaKey(CHATGPT_PROVIDER), null))
    );
  });

  /** 单价：用过的按量计费模型和它们现在的单价（内置或设置里填的） */
  app.get("/api/usage/prices", async () => {
    const custom = await settings.get<Record<string, Price>>(PRICES_KEY, {});
    const oauth = await oauthOpenai();
    const used = sqlite
      .prepare("SELECT DISTINCT provider, model FROM model_usage WHERE model != '' ORDER BY model")
      .all() as { provider: string; model: string }[];
    const seen = new Set<string>();
    return used
      .filter((u) => !isSubscription(u.provider, u.model, oauth) && u.provider !== "faux")
      .filter((u) => !seen.has(u.model) && seen.add(u.model))
      .map((u) => ({
        model: u.model,
        price: priceOf(u.model, custom),
        custom: !!custom[u.model],
      }));
  });

  app.put<{ Body: { model: string; price: Price | null } }>(
    "/api/usage/prices",
    async (req, reply) => {
      const { model, price } = req.body ?? ({} as never);
      if (!model) return reply.code(400).send({ error: "缺模型" });
      const ok = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0;
      if (price && !(ok(price.input) && ok(price.cacheRead) && ok(price.output)))
        return reply.code(400).send({ error: "单价要是不小于 0 的数" });
      const custom = { ...(await settings.get<Record<string, Price>>(PRICES_KEY, {})) };
      if (price) custom[model] = price;
      else delete custom[model];
      await settings.set(PRICES_KEY, custom);
      return { ok: true };
    },
  );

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
