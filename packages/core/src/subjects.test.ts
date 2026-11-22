import { describe, expect, it } from "vitest";
import { SUBJECT_IDS } from "./subjects.ts";

describe("SUBJECT_IDS", () => {
  it("没有重复", () => {
    expect(new Set(SUBJECT_IDS).size).toBe(SUBJECT_IDS.length);
  });
});
