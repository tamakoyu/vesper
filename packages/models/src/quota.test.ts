import { describe, expect, it } from "vitest";
import { accountIdFromToken, quotaFromHeaders, quotaFromUsageBody } from "./quota.ts";

const NOW = 1_800_000_000_000;

describe("订阅额度", () => {
  it("从响应头读 5 小时和每周窗口", () => {
    const q = quotaFromHeaders(
      "openai-codex",
      {
        "X-Codex-Primary-Used-Percent": "30",
        "x-codex-primary-window-minutes": "300",
        "x-codex-primary-reset-after-seconds": "600",
        "x-codex-secondary-used-percent": "12.5",
        "x-codex-secondary-window-minutes": "10080",
        "x-codex-secondary-reset-at": "1800003600",
      },
      NOW,
    );
    expect(q?.primary).toEqual({ usedPercent: 30, windowMinutes: 300, resetsAt: NOW + 600_000 });
    expect(q?.secondary).toEqual({
      usedPercent: 12.5,
      windowMinutes: 10080,
      resetsAt: 1_800_003_600_000,
    });
  });

  it("没有额度头返回 null", () => {
    expect(quotaFromHeaders("openai-codex", { "x-codex-turn-state": "x" }, NOW)).toBeNull();
  });

  it("读查询接口的返回", () => {
    const q = quotaFromUsageBody(
      "openai-codex",
      {
        plan_type: "plus",
        rate_limit: {
          primary_window: {
            used_percent: 41,
            limit_window_seconds: 18000,
            reset_after_seconds: 60,
          },
          secondary_window: { used_percent: 9, limit_window_seconds: 604800, reset_at: 1800000100 },
        },
      },
      NOW,
    );
    expect(q?.plan).toBe("plus");
    expect(q?.primary).toEqual({ usedPercent: 41, windowMinutes: 300, resetsAt: NOW + 60_000 });
    expect(q?.secondary?.windowMinutes).toBe(10080);
    expect(quotaFromUsageBody("openai-codex", { error: "x" }, NOW)).toBeNull();
  });

  it("从访问令牌里取账号 id", () => {
    const payload = Buffer.from(
      JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc-1" } }),
    ).toString("base64url");
    expect(accountIdFromToken(`h.${payload}.s`)).toBe("acc-1");
    expect(accountIdFromToken("not-a-jwt")).toBeNull();
  });
});
