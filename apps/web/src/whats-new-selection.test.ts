import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { type WhatsNewRelease, whatsNew } from "./whats-new.ts";
import { unseenReleases } from "./whats-new-selection.ts";

const releases: WhatsNewRelease[] = ["0.1.11", "0.1.10", "0.1.9", "0.1.6", "0.1.5", "0.1.4"].map(
  (version) => ({
    version,
    date: "2026-11-29",
    items: version === "0.1.9" ? [] : [{ title: "合成条目" }],
  }),
);

it("升级后只列出已读版本之后、当前版本及以前的非空条目，新版在上", () => {
  expect(
    unseenReleases(releases, "v0.1.10+build.1", "v0.1.5").map(({ version }) => version),
  ).toEqual(["0.1.10", "0.1.6"]);
});

it("用实际条目：0.1.5 升到 0.1.6 只看 0.1.6，直接升到 0.1.7 两版都看", () => {
  const versions = (current: string, seen: string | null) =>
    unseenReleases(whatsNew, current, seen).map(({ version }) => version);
  expect(versions("0.1.6", "0.1.5")).toEqual(["0.1.6"]);
  expect(versions("0.1.7", "0.1.5")).toEqual(["0.1.7", "0.1.6"]);
  expect(versions("0.1.7", null)).toEqual(["0.1.7", "0.1.6"]);
  expect(versions("0.1.7", "0.1.6")).toEqual(["0.1.7"]);
});

it("新装在首次向导结束时已记为当前版本，不弹", () => {
  expect(unseenReleases(whatsNew, "0.1.6", "0.1.6")).toEqual([]);
});

it("没有已读记录的老用户（0.1.5 及以前升上来）从 0.1.6 起全部列出，不漏中间版本", () => {
  expect(unseenReleases(releases, "0.1.10", null).map(({ version }) => version)).toEqual([
    "0.1.10",
    "0.1.6",
  ]);
  expect(unseenReleases(releases, "0.1.9", null).map(({ version }) => version)).toEqual(["0.1.6"]);
  expect(unseenReleases(releases, "0.1.5", null)).toEqual([]);
});

it("每个发出去的版本都要写更新介绍：桌面端版本号必须是第一条", () => {
  const pkg = JSON.parse(
    readFileSync(new URL("../../desktop/package.json", import.meta.url), "utf8"),
  ) as { version: string };
  expect(whatsNew[0]?.version).toBe(pkg.version);
  expect(whatsNew[0]?.items.length).toBeGreaterThan(0);
});

it("回退版本、范围内没条目或当前版本无效时不弹", () => {
  expect(unseenReleases(releases, "0.1.6", "0.1.10")).toEqual([]);
  expect(unseenReleases(releases, "0.1.9", "0.1.6")).toEqual([]);
  expect(unseenReleases(releases, "开发中", "0.1.5")).toEqual([]);
});
