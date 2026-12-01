import { expect, it } from "vitest";
import {
  defaultBudget,
  PROBE_MINUTES,
  pointMinutes,
  ROUTE_WRAP_UP,
  STUDY_SETUP,
  type StudyDepth,
} from "./study-setup.ts";

it("按程度估讲练，整章 18 点加收尾与现有预估同一量级", () => {
  expect(PROBE_MINUTES).toBe(2.5);
  const depths = Object.keys(STUDY_SETUP.depths) as StudyDepth[];
  expect(depths.map((depth) => pointMinutes("none", "chapter-study", depth))).toEqual([
    6, 12, 18, 28,
  ]);
  expect(depths.map((depth) => pointMinutes("weak", "chapter-review", depth))).toEqual([
    3, 5, 8, 13,
  ]);
  for (const kind of ["chapter-study", "chapter-review"] as const)
    for (const depth of depths) {
      const estimate = STUDY_SETUP.kinds[kind].estimates[depth];
      const actual = 18 * pointMinutes("weak", kind, depth) * ROUTE_WRAP_UP;
      expect(Math.abs(actual - estimate) / estimate).toBeLessThanOrEqual(0.3);
    }
  expect(pointMinutes("known", "chapter-study", "deep")).toBe(0);
  expect(pointMinutes("likely", "chapter-review", "advanced")).toBe(3);
  expect(pointMinutes("weak", "chapter-study", "solid", 1.5)).toBe(18);
});

it("时间缺省按一小时；明确设定的时间和不限原样保留", () => {
  expect(defaultBudget()).toBe(60);
  expect(defaultBudget({ depth: "intro" })).toBe(60);
  expect(defaultBudget({ minutes: 120 })).toBe(120);
  expect(defaultBudget({ minutes: null })).toBeNull();
});
