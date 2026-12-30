// @vitest-environment jsdom
import type { WidgetView } from "@vesper/agent";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { NoteContent } from "./pages/note-content.tsx";
import { NoteDraftView } from "./pages/widgets/note-draft.tsx";
import type { WidgetActions } from "./pages/widgets/types.ts";

vi.mock("./api.ts", () => ({
  api: vi.fn(),
  socket: { on: vi.fn() },
  resourceToken: () => "?token=test",
}));
type Draft = NonNullable<WidgetView["payload"]["notes"]>[number];
const section = "行列式 / 常见行列式";
const row = "| 二阶 | $ad-bc$ |";
const draft: Draft = {
  path: "数学/线代/公式速查/01-行列式.md",
  kind: "速查",
  reason: "整理",
  originalHash: "v",
  action: "update",
  warn: "核对公式\n有一处没找到",
  content: `# 行列式
未修改段落

| 其他 | 其他 |
| --- | --- |
| 甲 | 乙 |

## 常见行列式
| 名称 | 公式 |
| --- | --- |
${row}
| 新行 | 结果 |

- 先看阶数`,
  changes: [
    { section, before: "", after: "- 先看阶数" },
    { section, before: "| 二阶 | 原式 |", after: row },
    { section, before: "| 一阶 | 旧行 |", after: "" },
  ],
};
let root: ReturnType<typeof createRoot>;
function mount(n: Draft, state: WidgetView["state"] = null, notesInApp?: boolean) {
  const w: WidgetView = {
    id: "w",
    kind: "note",
    messageId: "m",
    questionId: null,
    eventId: null,
    payload: { stem: "草稿", notes: [n] },
    status: "open",
    state,
  };
  const host = document.createElement("div");
  root = createRoot(host);
  const openNote = vi.fn();
  const act = { openNote, notesInApp } as unknown as WidgetActions;
  flushSync(() => root.render(<NoteDraftView w={w} act={act} />));
  function click(label: string) {
    const b = [...host.querySelectorAll("button")].find((el) => el.textContent === label);
    if (!b) throw Error(host.textContent ?? "");
    flushSync(() => b.click());
  }
  return { host, click, openNote };
}
afterEach(() => root.unmount());

it("只列新增、改写和删除，补上所在小节的表头，提醒分条，全文可收起", () => {
  const { host, click } = mount(draft);
  expect(host.textContent).toContain("改了 3 处，其余没动");
  expect(host.textContent).not.toContain("未修改段落");
  expect([...host.querySelectorAll("h4")].map((h) => h.textContent)).toEqual(
    ["新增", "改写", "删除"].map((k) => `${k}行列式 › 常见行列式`),
  );
  expect(host.querySelector("ul li")?.textContent).toBe("先看阶数");
  expect(host.textContent).toMatch(/原来.*原式.*改成.*二阶/s);
  expect(host.textContent).toContain("旧行");
  expect([...host.querySelectorAll("thead")].map((el) => el.textContent)).toEqual(
    Array(3).fill("名称公式"),
  );
  expect(host.querySelectorAll(".note-warn")).toHaveLength(2);
  click("看全文");
  expect(host.textContent).toContain("未修改段落");
  click("收起全文");
  expect(host.textContent).not.toContain("未修改段落");
});

it("超过五处折叠，公式、例题框、没有表头的行与未闭合公式各自独立", () => {
  const additions = [
    "$$\nx^2\n$$",
    "> [!example] 例\n> 第一步",
    "未闭合 $$x",
    "| 孤行 | 原文 |",
    row,
    "第六处 $a$",
  ];
  const { host, click } = mount({
    ...draft,
    changes: additions.map((after) => ({ section, before: "", after })),
  });
  expect(host.querySelector(".mblock .katex")).toBeTruthy();
  expect(host.querySelector(".callout-example")?.textContent).toContain("第一步");
  expect(host.textContent).toContain("未闭合 $$x");
  expect(host.textContent).toContain("| 孤行 | 原文 |");
  expect(host.querySelectorAll("table")).toHaveLength(1);
  expect(host.textContent).not.toContain("第六处");
  click("再看 1 处");
  expect(host.textContent).toContain("第六处");
  expect(host.querySelectorAll(".minline .katex")).toHaveLength(2);
});
it.each(["create", "update"] as const)("%s 新建和旧草稿仍只看全文", (action) => {
  const { changes, ...old } = draft;
  const { host } = mount(action === "create" ? { ...draft, action } : old);
  expect(host.textContent).toContain("未修改段落");
  expect(host.textContent).not.toMatch(/看全文|其余没动/);
  expect(host.textContent?.includes("换位置")).toBe(action === "create");
});
it("写入后改动仍在，可打开笔记", () => {
  const { host, click, openNote } = mount(draft, {
    note: { writtenAt: 1, written: [{ path: draft.path, ok: true }] },
  });
  expect(host.textContent).toContain("改了 3 处");
  expect(host.textContent).toContain("✓ 已写入");
  expect(host.textContent).not.toContain("放弃");
  click("在 Obsidian 里打开");
  expect(openNote).toHaveBeenCalledWith(draft.path);
});
it("笔记库不是 Obsidian 仓库时不提 Obsidian", () => {
  const { host, click, openNote } = mount(
    draft,
    { note: { writtenAt: 1, written: [{ path: draft.path, ok: true }] } },
    true,
  );
  expect(host.textContent).not.toContain("Obsidian");
  click("打开笔记");
  expect(openNote).toHaveBeenCalledWith(draft.path);
});
it("部分成功显示已写入路径、错误和剩余改动，保留重试入口", () => {
  const { host, click, openNote } = mount(draft, {
    note: {
      written: [
        { path: "另一篇.md", ok: true },
        { path: draft.path, ok: false, error: "已有修改" },
      ],
    },
  });
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("已有修改");
  expect(host.textContent).toContain("写入笔记库");
  expect(host.textContent).toContain("改了 3 处");
  click("在 Obsidian 里打开");
  expect(openNote).toHaveBeenCalledWith("另一篇.md");
});

it("改动只截取公式或例题框中间一行时，前后两侧都保留格式，省略未改的正文", () => {
  const { host } = mount({
    ...draft,
    content: `${draft.content}\n\n$$\nx^2\n$$\n\n> [!example] 例\n> 原题不变\n> 新步骤`,
    changes: [
      { section, before: "x^3", after: "x^2" },
      { section, before: "> 旧步骤", after: "> 新步骤" },
    ],
  });
  expect(host.querySelectorAll(".mblock .katex")).toHaveLength(2);
  expect(host.querySelectorAll(".callout-example")).toHaveLength(2);
  expect(host.textContent).not.toContain("原题不变");
});

it("同小节有两张同宽表时改写按所在行定位，删除位置不明就保留原文", () => {
  const { host } = mount({
    ...draft,
    content: `${draft.content}\n\n| 另一张 | 备注 |\n| --- | --- |\n| 甲 | 乙 |`,
  });
  expect([...host.querySelectorAll("thead")].map((el) => el.textContent)).toEqual([
    "名称公式",
    "名称公式",
  ]);
  expect(host.querySelector("pre")?.textContent).toBe("| 一阶 | 旧行 |");
});

const name = "夕星图-1234567890.png";
const image = `![[${name}|480]]`;
const content = `> [!important]\n> \n> ${image}\n> \n> 图注`;
it.each(["create", "update"] as const)(
  "%s 草稿新增、改写、全文预览显示有宽度的文件图",
  (action) => {
    const { host, click } = mount({
      ...draft,
      content,
      action,
      figures: [{ name, path: `note-figures/${name}` }],
      changes: [
        { section, before: "", after: content },
        { section, before: "原文", after: image },
      ],
    });
    if (action === "update") click("看全文");
    expect(host.textContent).not.toContain("![[");
    expect(host.querySelector(".callout-important img")).toBeTruthy();
    const imgs = [...host.querySelectorAll("img")];
    expect(imgs).toHaveLength(action === "create" ? 1 : 3);
    for (const img of imgs) {
      expect(img.getAttribute("src")).toBe(
        `/api/files/note-figures/${encodeURIComponent(name)}?token=test`,
      );
      expect(img.alt).toBe(name);
      expect(img.width).toBe(480);
    }
  },
);
it("笔记页纯数字别名给宽度，图片名作 alt，文字别名仍作 alt", () => {
  const host = document.createElement("div");
  root = createRoot(host);
  flushSync(() =>
    root.render(
      <NoteContent
        vault="v"
        path={draft.path}
        body={`${content}\n\n![[图.png|例题]]`}
        prefix=""
        resolveLink={() => undefined}
        onLink={vi.fn()}
        onEdit={vi.fn()}
      />,
    ),
  );
  expect(host.textContent).not.toContain("![[");
  const [a, b] = host.querySelectorAll("img");
  expect(a?.width).toBe(480);
  expect(a?.alt).toBe(name);
  expect(b?.alt).toBe("例题");
  expect(b?.hasAttribute("width")).toBe(false);
});
