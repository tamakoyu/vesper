/** 笔记库：路径不能跑出去、按词找、分页读原文 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { notePage, notePath, searchNotes } from "./notes.ts";

describe("笔记库", () => {
  it("路径不能跑出笔记库、只能是 .md", () => {
    expect(() => notePath("/v", "../x.md")).toThrow("跑出了笔记库");
    expect(() => notePath("/v", "数学/a.txt")).toThrow("只能写 .md");
    expect(notePath("/v", "数学/a.md")).toBe(resolve("/v", "数学/a.md"));
  });

  it("按关键词找：文件名命中排前面", () => {
    const dir = mkdtempSync(join(tmpdir(), "vesper-search-"));
    try {
      mkdirSync(join(dir, "数学"));
      writeFileSync(join(dir, "数学/极限.md"), "等价无穷小");
      writeFileSync(join(dir, "数学/其他.md"), "这里提到极限两次：极限");
      expect(searchNotes(dir, "极限").map((h) => h.path)).toEqual(["数学/极限.md", "数学/其他.md"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

it("复合笔记按命中小节选标记，超长段落及全篇目录都能续到最后", () => {
  const root = mkdtempSync(join(tmpdir(), "l4-notes-"));
  try {
    const head = `## 不定积分\n★ 原函数\n${"前文".repeat(7000)}`;
    const target = `## 定积分\n${"目标".repeat(1300)}\n### 条件\n==可积==\n★ 末尾条件\n`;
    const text = `${head}\n${target}## 反常积分\n${"★ 其他\n".repeat(34)}## 末节\n==结束==`;
    writeFileSync(join(root, "复合.md"), text);
    writeFileSync(join(root, "不定积分.md"), "## 不定积分");
    const hits = searchNotes(root, "定积分");
    expect(hits).toHaveLength(1);
    const hit = hits[0];
    expect(hit?.命中).toEqual([[head.length + 1, "定积分"]]);
    expect(hit?.重点.map((m) => m[0])).toEqual([
      text.indexOf("==可积=="),
      text.indexOf("★ 末尾条件"),
    ]);
    expect(hit?.snippet).toContain("## 定积分");
    const a = notePage(text, { heading: "定积分" }).output;
    if (typeof a === "string" || !("正文" in a) || !a.nextOffset) throw new Error("缺少正文分页");
    const b = notePage(text, {
      heading: "定积分",
      offset: a.nextOffset,
      version: a.version,
    }).output;
    if (typeof b === "string" || !("正文" in b)) throw new Error("未能续读正文");
    expect(a.正文 + b.正文).toBe(target);
    const index = notePage(text, { index: true }).output;
    if (typeof index === "string" || !("目录和标记" in index) || !index.nextOffset)
      throw new Error("缺少目录分页");
    expect(JSON.stringify(notePage(text, { index: true, offset: index.nextOffset }))).toContain(
      "末节",
    );
    expect(notePage(text, { offset: text.indexOf("==结束==") }).output).toMatchObject({
      正文: "==结束==",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("翻过末尾说明已读完；一篇读不了只跳过它，全都读不了才算故障", () => {
  expect(notePage("正文", { offset: 2 }).output).toContain("已到末尾");
  expect(notePage("正文", { offset: 2 })).not.toHaveProperty("isError");
  const root = mkdtempSync(join(tmpdir(), "vesper-notes-locked-"));
  try {
    writeFileSync(join(root, "坏.md"), "定积分");
    chmodSync(join(root, "坏.md"), 0);
    expect(() => searchNotes(root, "定积分")).toThrow();
    writeFileSync(join(root, "好.md"), "定积分");
    expect(searchNotes(root, "定积分").map((h) => h.path)).toEqual(["好.md"]);
    expect(searchNotes(root, "没有的词")).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
