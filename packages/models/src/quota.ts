/**
 * ChatGPT 订阅额度（Codex 授权）：5 小时窗口和每周窗口各用了多少、什么时候重置。
 * 来源有两个，字段名和 Codex 命令行一致：
 * - 每次回复的响应头 x-codex-primary-* / x-codex-secondary-*（不额外请求）；
 * - 查询接口 GET chatgpt.com/backend-api/wham/usage（还没有回复时用，只读、不扣额度）。
 */

export interface QuotaWindow {
  /** 已用百分比 0–100 */
  usedPercent: number;
  /** 窗口长度（分钟）：300 是 5 小时，10080 是一周 */
  windowMinutes: number | null;
  /** 重置时间（毫秒时间戳） */
  resetsAt: number | null;
}

export interface Quota {
  provider: string;
  /** 取到的时间 */
  at: number;
  primary: QuotaWindow | null;
  secondary: QuotaWindow | null;
  plan: string | null;
}

const num = (v: unknown): number | null => {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : Number.NaN;
  return Number.isFinite(n) ? n : null;
};

/** 重置时间：给的是「多少秒后」还是绝对时间（秒或毫秒）都认 */
function resetAt(now: number, after: unknown, at: unknown): number | null {
  const a = num(after);
  if (a !== null) return now + a * 1000;
  const t = num(at);
  if (t === null) return null;
  return t < 1e12 ? t * 1000 : t;
}

function headerWindow(h: Record<string, string>, which: string, now: number): QuotaWindow | null {
  const used = num(h[`x-codex-${which}-used-percent`]);
  if (used === null) return null;
  return {
    usedPercent: used,
    windowMinutes: num(h[`x-codex-${which}-window-minutes`]),
    resetsAt: resetAt(
      now,
      h[`x-codex-${which}-reset-after-seconds`],
      h[`x-codex-${which}-reset-at`],
    ),
  };
}

/** 从响应头里读额度；没有额度头返回 null */
export function quotaFromHeaders(
  provider: string,
  headers: Record<string, string>,
  now = Date.now(),
): Quota | null {
  const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const primary = headerWindow(h, "primary", now);
  const secondary = headerWindow(h, "secondary", now);
  if (!primary && !secondary) return null;
  return { provider, at: now, primary, secondary, plan: h["x-codex-plan-type"] ?? null };
}

function bodyWindow(w: unknown, now: number): QuotaWindow | null {
  if (!w || typeof w !== "object") return null;
  const o = w as Record<string, unknown>;
  const used = num(o.used_percent);
  if (used === null) return null;
  const secs = num(o.limit_window_seconds);
  return {
    usedPercent: used,
    windowMinutes: secs === null ? num(o.window_minutes) : Math.round(secs / 60),
    resetsAt: resetAt(now, o.reset_after_seconds, o.reset_at),
  };
}

/** 读查询接口的返回；认不出返回 null */
export function quotaFromUsageBody(
  provider: string,
  body: unknown,
  now = Date.now(),
): Quota | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  const rl = (b.rate_limit ?? b.rate_limits ?? null) as Record<string, unknown> | null;
  if (!rl) return null;
  const primary = bodyWindow(rl.primary_window ?? rl.primary, now);
  const secondary = bodyWindow(rl.secondary_window ?? rl.secondary, now);
  if (!primary && !secondary) return null;
  return {
    provider,
    at: now,
    primary,
    secondary,
    plan: typeof b.plan_type === "string" ? b.plan_type : null,
  };
}

/** Codex 授权的访问令牌里带着账号 id（查询额度要放在请求头里） */
export function accountIdFromToken(token: string): string | null {
  try {
    const part = token.split(".")[1];
    if (!part) return null;
    const claims = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    const auth = claims["https://api.openai.com/auth"] as Record<string, unknown> | undefined;
    const id = auth?.chatgpt_account_id ?? claims.chatgpt_account_id;
    return typeof id === "string" ? id : null;
  } catch {
    return null;
  }
}
