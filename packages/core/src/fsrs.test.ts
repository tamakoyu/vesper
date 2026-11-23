import { describe, expect, it } from "vitest";
import { isDue, newCard, retrievability, review } from "./fsrs.ts";

const DAY = 86400000;
const T = Date.parse("2026-11-01T00:00:00Z");

describe("FSRS", () => {
  it("新卡第一次评分：稳定度取默认参数，答对按间隔排下次", () => {
    const c = review(newCard(T), 3, T);
    expect(c.stability).toBeCloseTo(3.1262, 4);
    expect(c.reps).toBe(1);
    expect(c.state).toBe("review");
    expect(c.due).toBe(T + 3 * DAY);
  });

  it("答错明天再来，lapses 加一；隔开答对稳定度变大", () => {
    const c1 = review(newCard(T), 3, T);
    const again = review(c1, 1, T + 3 * DAY);
    expect(again.lapses).toBe(1);
    expect(again.due).toBe(T + 4 * DAY);
    const good = review(c1, 3, T + 3 * DAY);
    expect(good.stability).toBeGreaterThan(c1.stability);
    expect(good.due - (T + 3 * DAY)).toBeGreaterThan(3 * DAY);
  });

  it("保持率随时间下降，到期判断", () => {
    expect(retrievability(0, 5)).toBe(1);
    expect(retrievability(10, 5)).toBeLessThan(retrievability(1, 5));
    const c = review(newCard(T), 3, T);
    expect(isDue(c, T + DAY)).toBe(false);
    expect(isDue(c, T + 3 * DAY)).toBe(true);
  });
});
