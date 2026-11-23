import { describe, expect, it } from "vitest";
import { newId } from "./id.ts";

describe("newId", () => {
  it("是合法的 UUIDv7", () => {
    expect(newId()).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it("按时间有序", () => {
    const a = newId(1_700_000_000_000);
    const b = newId(1_700_000_000_001);
    expect(a < b).toBe(true);
  });

  it("时间戳写在前 48 位", () => {
    const id = newId(0x0123456789ab);
    expect(id.replace(/-/g, "").slice(0, 12)).toBe("0123456789ab");
  });
});
