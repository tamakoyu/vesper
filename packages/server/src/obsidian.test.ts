import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { detectObsidianVaults } from "./obsidian.ts";

let dir: string;
let config: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vesper-obsidian-"));
  config = join(dir, "obsidian.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("检测 Obsidian 仓库", () => {
  it("按打开状态、最近使用时间排序，处理中文、UNC、大小写和已移动的路径", async () => {
    const open = "d:\\笔记 库";
    const recent = "\\\\server\\share\\高数";
    const old = "C:\\用户\\笔记";
    writeFileSync(
      config,
      `\uFEFF${JSON.stringify(
        {
          vaults: {
            old: { path: old, ts: 1 },
            open: { path: "d:/笔记 库", open: true, ts: 2 },
            recent: { path: recent, ts: 3 },
            duplicate: { path: "D:\\笔记 库", ts: 4 },
            missing: { path: "C:\\已搬走", open: true, ts: 5 },
            invalid: { path: "相对路径", open: true, ts: 6 },
            noDrive: { path: "\\没有盘符", open: true, ts: 7 },
            null: null,
          },
        },
        null,
        2,
      ).replace(/\n/g, "\r\n")}`,
    );
    expect(
      await detectObsidianVaults(config, win32, (folder) => [open, recent, old].includes(folder)),
    ).toEqual([open, recent, old]);
  });

  it("未安装 Obsidian 或配置损坏时允许继续手动选择", async () => {
    expect(await detectObsidianVaults(config)).toEqual([]);
    writeFileSync(config, "{");
    expect(await detectObsidianVaults(config)).toEqual([]);
  });
});
