import { noteResolver, parseWikiLinks, splitNoteSource } from "@vesper/core";
import { describe, expect, it } from "vitest";
import {
  noteBlocks,
  noteImagePaths,
  notePreview,
  outsideChanges,
  previewMarker,
} from "./notes-markdown.ts";
import { richHtml } from "./rich.ts";

describe("笔记的 Markdown 分段和链接", () => {
  it("分出标题、表格、段落、代码块和跨空行公式，往回拼能保留所有空行和缩进", () => {
    const expected = [
      "## 一节",
      "首行\n次行",
      "| 名称 | 值 |\n| --- | --- |\n| 一 | 二 |",
      "$$\nx+y\n\n= z\n$$",
      "~~~md\n[[不更新]]\n\n$原样$\n~~~",
      "末段",
    ];
    const body = `${expected.join("\n\n")}\n`;
    const blocks = noteBlocks(body);
    expect(blocks.map((b) => body.slice(b.from, b.to))).toEqual(expected);
    expect(blocks[0]?.heading).toEqual({ level: 2, text: "一节" });
    expect(blocks[4]?.code).toBe("[[不更新]]\n\n$原样$");
    expect(noteBlocks("")).toEqual([]);
  });

  it("解析别名、标题、转义竖线、本页链接和内嵌，跳过围栏与行内代码", () => {
    const body =
      "看 [[数学/极限#结论\\|别名]] 和 [[#本节]]\n`[[代码]]`\n\n~~~\n[[围栏]]\n~~~\n![[图.png]]";
    expect(
      parseWikiLinks(body).map(({ path, alias, anchor, embed }) => ({
        path,
        alias,
        anchor,
        embed,
      })),
    ).toEqual([
      { path: "数学/极限", alias: "别名", anchor: "结论", embed: false },
      { path: "", alias: "", anchor: "本节", embed: false },
      { path: "图.png", alias: "", anchor: "", embed: true },
    ]);
    const resolve = noteResolver(["数学/极限.md", "数学/习题.md", "公式速查/极限.md", "阅读.md"]);
    expect(resolve("数学/习题.md", "极限")).toBe("数学/极限.md");
    expect(resolve("数学/习题.md", "公式速查\\极限.md")).toBe("公式速查/极限.md");
    expect(resolve("阅读.md", "极限")).toBeUndefined();
    expect(resolve("阅读.md", "")).toBe("阅读.md");
  });

  it("安全地解析相对图片、展示任务框和外部差异", () => {
    expect(notePreview("- [x] 完成\n- [ ] 待办").items).toMatchObject([
      { kind: "task", done: true, offset: 3 },
      { kind: "task", done: false, offset: 12 },
    ]);
    expect(notePreview("![图](<附件/测试图.png>)").items).toEqual([
      { kind: "image", path: "附件/测试图.png", alt: "图" },
    ]);
    expect(noteImagePaths("数学/极限.md", "../附件/图.png", false)).toEqual(["附件/图.png"]);
    expect(noteImagePaths("数学/极限.md", "../../图.png", false)).toEqual([]);
    expect(noteImagePaths("数学/极限.md", "https://外部/图.png", false)).toEqual([]);
    expect(outsideChanges("起点\n以前\n终点", "起点\n现在\n终点")).toBe("− 以前\n+ 现在");
    expect(splitNoteSource("\uFEFF---\r\n姓名: 甲\r\n---\r\n正文")).toEqual({
      prefix: "\uFEFF---\r\n姓名: 甲\r\n---\r\n",
      body: "正文",
    });
  });
});

it("双链占位符不会被正文渲染当成公式占位符吞掉", () => {
  const { text } = notePreview("阅读 [[合成结论#例子|这条例子]]。");
  expect([...richHtml(text).html.matchAll(previewMarker)].map((m) => m[1])).toEqual(["0"]);
});

it("同一篇合成笔记分段阅读和整篇草稿都保留六级标题、行内公式和正文", () => {
  const source = [
    "积分手记\n===",
    "## 换元 $u$",
    "推导\n---",
    "### 三个步骤",
    "#### 检查上限",
    "##### 特殊情形",
    "###### 小结",
    "这是正文。",
    "```md\n# 围栏里的示例\n```",
  ].join("\n\n");
  const blocks = noteBlocks(source);
  const fragments = blocks.map((block) => {
    const text = block.heading
      ? `${"#".repeat(block.heading.level)} ${block.heading.text}`
      : source.slice(block.from, block.to);
    return richHtml(notePreview(text).text, false, "note").html;
  });
  const draft = richHtml(source, false, "note");
  expect(draft.html).toBe(fragments.join(""));
  expect(draft.html).toBe(
    "<h1>积分手记</h1><h2>换元 \ue000</h2><h2>推导</h2><h3>三个步骤</h3>" +
      "<h4>检查上限</h4><h5>特殊情形</h5><h6>小结</h6><p>这是正文。</p>" +
      "<pre><code># 围栏里的示例</code></pre>",
  );
  expect(draft.math).toEqual([{ tex: "u", display: false }]);
  expect(richHtml("# 对话标题").html).toBe("<h3>对话标题</h3>");
});
