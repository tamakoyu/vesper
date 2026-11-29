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

it("0.1.5 升到 0.1.6 时展示 0.1.6 的实际条目", () => {
  expect(unseenReleases(whatsNew, "0.1.6", "0.1.5")).toEqual(whatsNew);
});

it("新装在首次向导结束时已记为当前版本，不弹", () => {
  expect(unseenReleases(whatsNew, "0.1.6", "0.1.6")).toEqual([]);
});

it("老用户第一次遇到功能只看当前版本，当前版本没条目时不弹", () => {
  expect(unseenReleases(releases, "0.1.10", null).map(({ version }) => version)).toEqual([
    "0.1.10",
  ]);
  expect(unseenReleases(releases, "0.1.8", null)).toEqual([]);
  expect(unseenReleases(releases, "0.1.9", null)).toEqual([]);
});

it("回退版本、范围内没条目或当前版本无效时不弹", () => {
  expect(unseenReleases(releases, "0.1.6", "0.1.10")).toEqual([]);
  expect(unseenReleases(releases, "0.1.9", "0.1.6")).toEqual([]);
  expect(unseenReleases(releases, "开发中", "0.1.5")).toEqual([]);
});
