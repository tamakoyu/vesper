import { describe, expect, it } from "vitest";
import { penDevice } from "./device.ts";

const MAC =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15";

describe("penDevice", () => {
  it("电脑上的浏览器不给手写板", () => {
    expect(penDevice({ userAgent: MAC, maxTouchPoints: 0 }, false)).toBe(false);
    expect(
      penDevice(
        { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", maxTouchPoints: 10 },
        false,
      ),
    ).toBe(false);
  });
  it("iPad（Safari 报成 Macintosh，但有多个触点）给手写板", () => {
    expect(penDevice({ userAgent: MAC, maxTouchPoints: 5 }, false)).toBe(true);
    expect(
      penDevice(
        { userAgent: "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)", maxTouchPoints: 5 },
        false,
      ),
    ).toBe(true);
  });
  it("桌面版应用里一律不给", () => {
    expect(penDevice({ userAgent: MAC, maxTouchPoints: 5 }, true)).toBe(false);
  });
});
