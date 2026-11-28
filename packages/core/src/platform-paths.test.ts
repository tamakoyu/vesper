import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  expandHomePath,
  learnHarnessPluginData,
  resolveLocalChild,
  systemPaths,
} from "./platform-paths.ts";

const win = path.win32;
const home = "C:\\Users\\测试 用户";

describe("系统应用目录", () => {
  it("Windows 优先使用重定向后的 APPDATA，并保留中文与空格", () => {
    const appData = "D:\\Roaming Profile";
    const dirs = systemPaths("win32", home, { APPDATA: appData });
    expect(dirs.obsidianConfig).toBe(`${appData}\\obsidian\\obsidian.json`);
    expect(learnHarnessPluginData(dirs.learnHarnessData, win)).toBe(
      `${appData}\\LearnHarness\\data\\plugins\\kaoyan\\data`,
    );
  });

  it("Windows 缺少 APPDATA 时用用户主目录，macOS 仍用 Application Support", () => {
    expect(systemPaths("win32", home, {}).learnHarnessData).toBe(
      `${home}\\AppData\\Roaming\\LearnHarness\\data`,
    );
    expect(systemPaths("darwin", "/Users/测试", {}).obsidianConfig).toBe(
      "/Users/测试/Library/Application Support/obsidian/obsidian.json",
    );
    expect(systemPaths("linux", "/home/demo", { XDG_CONFIG_HOME: "/config" }).obsidianConfig).toBe(
      "/config/obsidian/obsidian.json",
    );
  });

  it("展开 Windows 的主目录写法，保留普通盘符和 UNC 路径", () => {
    expect(expandHomePath("~\\笔记 库", home, win)).toBe(`${home}\\笔记 库`);
    expect(expandHomePath("~/笔记 库", home, win)).toBe(`${home}\\笔记 库`);
    expect(expandHomePath("D:\\笔记 库", home, win)).toBe("D:\\笔记 库");
    expect(expandHomePath("\\\\server\\share\\笔记", home, win)).toBe("\\\\server\\share\\笔记");
  });
});

describe("系统文件路径", () => {
  const root = "C:\\Users\\测试 用户\\笔记";

  it("接受 Windows 和 Vesper 的相对分隔符以及 UNC 目录", () => {
    expect(resolveLocalChild(root, "数学/高数\\例题.MD", win)).toBe(`${root}\\数学\\高数\\例题.MD`);
    expect(resolveLocalChild("\\\\server\\share\\", "笔记/例题.md", win)).toBe(
      "\\\\server\\share\\笔记\\例题.md",
    );
  });

  it.each([
    "..\\旁边\\例题.md",
    "../笔记旧/例题.md",
    "C:例题.md",
    "D:\\例题.md",
    "\\\\server\\share\\例题.md",
    "数学/题目.md:隐藏流",
    "数学/题目?.md",
    "数学/CON.md",
    "COM1/题目.md",
    "尾随空格 /例题.md",
    "父目录./例题.md",
  ])("拒绝无法写入或跑出 Windows 目录的路径 %s", (rel) => {
    expect(resolveLocalChild(root, rel, win)).toBeNull();
  });

  it("macOS 保留原有的合法文件名", () => {
    expect(resolveLocalChild("/tmp/notes", "数学/例题:极限.md", path.posix)).toBe(
      "/tmp/notes/数学/例题:极限.md",
    );
  });
});
