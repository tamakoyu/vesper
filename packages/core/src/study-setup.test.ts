import { expect, it } from "vitest";
import {
  defaultBudget,
  isStudySetup,
  normalizeStudySetup,
  PROBE_MINUTES,
  pointMinutes,
  ROUTE_WRAP_UP,
  STUDY_SETUP,
  type StudyDepth,
  setupForControls,
  spokenKind,
  spokenMode,
  studySetupLabel,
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

it("话里说的是学还是复习", () => {
  for (const t of [
    "带我学习不定积分",
    "带我学不定积分",
    "教我极限",
    "学一下树",
    "没学过图",
    "从零开始",
  ])
    expect(spokenKind(t)).toBe("chapter-study");
  for (const t of ["带我复习一下定积分", "再过一遍极限", "学过了，巩固一下", "复习学过的图"])
    expect(spokenKind(t)).toBe("chapter-review");
  for (const t of ["不定积分", "这道题怎么做", "为什么有个尖角就不可导"])
    expect(spokenKind(t)).toBeUndefined();
});

it("v2 兼容旧格式，不回写或补上未指定的时间", () => {
  for (const value of [undefined, null, {}, false, { kind: "bad" }])
    expect(normalizeStudySetup(value)).toEqual({ version: 2 });
  for (const [kind, mode] of [
    ["chapter-study", "learn"],
    ["chapter-review", "refresh"],
    ["question", "explain"],
    ["topic", "learn"],
  ]) {
    const old = Object.freeze({ kind, minutes: 240, depth: "intro" });
    const result = normalizeStudySetup(old, "按笔记教");
    expect(result).toMatchObject({ version: 2, mode, minutes: 240, depth: "intro" });
    expect(setupForControls(result)).toEqual(old);
  }
  const question = normalizeStudySetup({ kind: "question" });
  for (const input of [{ kind: "question" }, question])
    expect(normalizeStudySetup(input, "", true).mode).toBe("paper-review");
  expect(question.mode).toBe("explain");
  expect(normalizeStudySetup({ kind: "topic" }, "复习行列式")).toMatchObject({
    mode: "refresh",
    probe: "quick",
  });
  expect(normalizeStudySetup(null, "只想测一下水平")).toMatchObject({
    mode: "refresh",
    probeOnly: true,
  });
  expect(normalizeStudySetup({ minutes: null })).toEqual({ version: 2, minutes: null });
  expect(normalizeStudySetup({ version: 2, mode: "learn", minutes: 47 })).toMatchObject({
    minutes: 47,
    probe: "none",
  });
  expect(studySetupLabel({ version: 2, mode: "learn", minutes: 47 })).toBe("从零学习 · 47 分钟");
});
it("v2 校验版本、字段、时间、题量和测底限制", () => {
  for (const raw of [
    null,
    { version: 2 },
    { version: 2, mode: "refresh", probe: "full", minutes: null },
    { version: 2, mode: "practice", questionCount: 7, minutes: 31 },
    { version: 2, mode: "learn", scope: "chapter", probe: "none" },
  ])
    expect(isStudySetup(raw)).toBe(true);
  for (const raw of [
    {},
    [],
    { minutes: 47 },
    { version: 3 },
    { version: 2, mode: "learn", kind: "topic" },
    { version: 2, scope: "X" },
    { version: 2, mode: "constructor" },
    { version: 2, probeOnly: true },
    { version: 2, mode: "refresh", probeOnly: true, probe: "none" },
    { version: 2, foo: true },
    { mode: "learn" },
    ...[0, -2, 1.2, "60", NaN, Infinity].flatMap((minutes) => [
      { version: 2, minutes },
      { version: 2, mode: "practice", questionCount: minutes },
    ]),
  ])
    expect(isStudySetup(raw)).toBe(false);
  for (const mode of ["learn", "explain", "practice", "challenge", "paper-review"])
    for (const probe of ["quick", "full"])
      expect(isStudySetup({ version: 2, mode, probe })).toBe(false);
});
it("开场白先于历史作答", () => {
  for (const t of [
    "带我学一下行列式",
    "按笔记教",
    "按我的笔记来教",
    "没学过",
    "教我",
    "从零过一遍",
    "接着学行列式",
  ]) {
    expect(spokenMode(t)).toBe("learn");
    expect(spokenKind(t)).toBe("chapter-study");
  }
  expect(spokenMode("学过了看看哪里不会")).toBe("refresh");
  expect(spokenMode("做完的卷子帮我打分")).toBe("paper-review");
  expect(spokenMode("这道题怎么做")).toBe("explain");
  expect(spokenMode("想练综合题")).toBe("challenge");
  expect(spokenMode("出十道")).toBe("practice");
});
