import type { TimerState } from "@vesper/agent";
import { expect, it } from "vitest";
import { routeTreeOrder } from "./pages/route-tree-order.ts";
import { clockText, durationText, timerText, timerVisible } from "./study-timer-text.ts";

it("计时按秒显示，最后十分钟换成剩余分钟；不限时一直显示已学", () => {
  const timer: TimerState = {
    sessionId: "s",
    running: true,
    busy: false,
    paused: null,
    seconds: 0,
    targetMinutes: 30,
    awaySeconds: 0,
    due: null,
  };
  expect(timerVisible({ ...timer, paused: "waiting", running: false })).toBe(false);
  expect(timerVisible(timer)).toBe(true);
  expect(timerVisible({ ...timer, paused: "manual", running: false })).toBe(true);
  expect(clockText(-1)).toBe("0:00");
  expect(clockText(2529.5)).toBe("42:09");
  expect(clockText(3725)).toBe("1:02:05");
  expect(durationText(0)).toBe("0 分");
  expect(durationText(28)).toBe("1 分");
  expect(durationText(3600)).toBe("1 小时");
  expect(durationText(4800)).toBe("1 小时 20 分");
  expect(timerText(timer, 1199)).toBe("19:59 / 30 分");
  expect(timerText(timer, 1200)).toBe("还有 10 分");
  expect(timerText(timer, 1799)).toBe("还有 1 分");
  expect(timerText(timer, 1800)).toBe("30:00 / 30 分");
  expect(timerText({ ...timer, targetMinutes: null }, 3725)).toBe("1:02:05");
});

it("路线树按枝内最先学的点排，随后按以后顺序，已会且无排期的枝保持原顺序", () => {
  const branch = (name: string, ...ids: string[]) => ({
    name,
    points: ids.map((id) => ({ id, name: id })),
  });
  const order = routeTreeOrder(["A", "B", "C"], ["D", "E"]);
  const branches = [
    branch("已会一", "X"),
    branch("以后较晚", "E"),
    branch("混合", "C", "Y", "A"),
    branch("已会二", "Z"),
    branch("现在", "B"),
    branch("以后较早", "D"),
  ].sort(order.branches);
  expect(branches.map((b) => b.name)).toEqual([
    "混合",
    "现在",
    "以后较早",
    "以后较晚",
    "已会一",
    "已会二",
  ]);
  expect(branches[0]?.points.sort(order.points).map((p) => p.id)).toEqual(["A", "C", "Y"]);
  expect(
    [branch("第一", "X"), branch("第二", "Y")]
      .sort(routeTreeOrder([], []).branches)
      .map((b) => b.name),
  ).toEqual(["第一", "第二"]);
});
