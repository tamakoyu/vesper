import { topicScope } from "@vesper/core";
import { expect, it } from "vitest";
import { buildRoute, type RouteImportance, type RouteInput } from "./route.ts";
import { requiredPoints, routeOverlap, routeProbeCap } from "./route-data.ts";

const points = ["a", "b", "c", "d", "e", "f", "g", "h", "i"];
const imp = (score: number, needed = 0): RouteImportance => ({
  score,
  recent: score,
  needed,
  tested: score > 0,
});
const base: RouteInput = {
  points,
  tiers: {},
  importance: Object.fromEntries(points.map((id, i) => [id, imp(9 - i)])),
  prereqs: {},
  kind: "chapter-study",
  depth: "solid",
  minutes: 60,
  lastBatch: [],
  pins: {},
};

it("整体留一成，预算只切队头，近年分值按本批所占比例", () => {
  const one = buildRoute(base);
  expect(one).toMatchObject({
    now: ["a", "b", "c", "d"],
    later: ["e", "f", "g", "h", "i"],
    budget: 60,
    thisMinutes: 58,
    sessionsLeft: 2,
  });
  expect(one.totalMinutes).toBeCloseTo(9 * 12 * 1.1);
  expect(one.share).toBeCloseTo(30 / 45);
  expect(buildRoute({ ...base, minutes: 120 }).now).toEqual(points.slice(0, 8));
  expect(buildRoute({ ...base, minutes: null })).toMatchObject({
    now: points,
    later: [],
    budget: null,
  });
  expect(buildRoute({ ...base, kind: "question" }).later).toEqual([]);
  expect([30, 60, 120, 240, null].map((budget) => routeProbeCap(40, budget))).toEqual([
    4, 8, 16, 32, 40,
  ]);
});

it("未确认优先，前置提前，同分依赖优先、再按考纲，非真题点排尾，入门过滤", () => {
  const input = {
    ...base,
    points: ["a", "b", "c", "d", "e", "f", "g"],
    importance: { a: imp(10), b: imp(0), c: imp(2), d: imp(5, 2), e: imp(5), f: imp(0), g: imp(3) },
    prereqs: { c: ["b"] },
    lastBatch: ["c"],
    tiers: { g: "likely" as const },
  };
  expect(buildRoute(input).queue).toEqual(["b", "c", "a", "d", "e", "g", "f"]);
  expect(buildRoute({ ...input, depth: "intro" }).queue).toEqual(["c", "a", "d", "e", "g"]);
  expect(buildRoute(input)).toEqual(buildRoute(input));
});

it("已测的点保留，确认会释放讲练时间，手动移入和延后优先", () => {
  const result = buildRoute({
    ...base,
    tiers: { a: "known", b: "known" },
    locked: ["a", "b"],
    assessed: ["a", "b"],
    spent: 5,
  });
  expect(result.now).toEqual(["a", "b", "c", "d", "e"]);
  expect(result.done).toEqual([]);
  const pinned = buildRoute({ ...base, pins: { i: "now", b: "later" }, locked: ["b"] });
  expect(pinned.now).toEqual(["a", "c", "d", "i"]);
  expect(pinned.later).toContain("b");
});

it("只用核心点判范围重合，交集至少达到较大范围的一半", () => {
  const payload = (ids: string[], tools: string[] = []) => ({
    stem: "",
    scope: [
      { role: "core" as const, name: "", leaf: "", points: ids.map((id) => ({ id, name: id })) },
      { role: "tool" as const, name: "", leaf: "", points: tools.map((id) => ({ id, name: id })) },
    ],
  });
  expect(routeOverlap(payload(["a", "b", "c", "d"]), payload(["a", "b", "e"]))).toBe(true);
  expect(routeOverlap(payload(["a", "b", "c", "d"]), payload(["a"], ["b", "c", "d"]))).toBe(false);
  expect(
    routeOverlap({ ...payload(["a"]), topic: "定积分" }, { ...payload(["b"]), topic: "定积分" }),
  ).toBe(true);
});

it("学习路线入门不删未被真题直接考过的前置，已会压缩且不占诊断时间", () => {
  const route = buildRoute({
    ...base,
    purpose: "learning",
    depth: "intro",
    points: ["a", "b", "c", "d"],
    prereqs: { a: ["b"] },
    importance: { a: imp(40), b: imp(0), c: imp(0), d: imp(1) },
    tiers: { b: "known" },
    minutes: 15,
  });
  expect(route).toMatchObject({
    queue: ["b", "a", "c", "d"],
    now: ["b", "a", "c"],
    later: ["d"],
    compressible: ["b"],
    done: [],
    thisMinutes: 15,
    teachingMinutes: 15,
  });
});

it("开场与路线复用所有解法共有的必要前置，分清章内与跨章", () => {
  const scope = topicScope("数学", "一元函数微分学");
  const ids = scope.points.map((p) => p.id);
  const internal = requiredPoints("数学", ids, [], false);
  const all = requiredPoints("数学", ids, [], true);
  expect(Object.keys(all).length).toBeGreaterThan(0);
  for (const [target, deps] of Object.entries(all)) {
    expect(ids).toContain(target);
    expect([...deps]).not.toContain(target);
    expect([...deps].filter((id) => ids.includes(id))).toEqual([...(internal[target] ?? [])]);
  }
  const definite = topicScope("数学", "定积分").points;
  const indefinite = topicScope("数学", "不定积分").points;
  expect(definite.some((p) => indefinite.includes(p))).toBe(false);
  expect(topicScope("数学", "定积分与不定积分").points).toEqual([...indefinite, ...definite]);
});
