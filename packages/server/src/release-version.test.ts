import { expect, it } from "vitest";
import { compareVersions, parseVersion } from "./release-version.ts";

it.each([
  ["0.1.10", "0.1.6", 1],
  ["0.9.9", "1.0.0", -1],
  ["v0.1.6+build.23", "0.1.6", 0],
  ["0.1.6-rc.2", "0.1.6-rc.10", -1],
  ["0.1.6-rc.1", "0.1.6-rc", 1],
  ["0.1.6-1", "0.1.6-alpha", -1],
  ["0.1.6", "0.1.6-rc.1", 1],
] as const)("比较 %s 和 %s", (first, second, order) => {
  const a = parseVersion(first);
  const b = parseVersion(second);
  if (!a || !b) throw new Error("测试版本号无效");
  expect(compareVersions(a, b)).toBe(order);
  expect(compareVersions(b, a)).toBe(order === 0 ? 0 : -order);
});

it.each(["0.1", "0.01.6", "0.1.6-rc.01", "v0.1.6+", null])("拒绝无效版本 %s", (tag) => {
  expect(parseVersion(tag)).toBeNull();
});
