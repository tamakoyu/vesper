import type { AiFixEntry } from "@vesper/server";
import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { AiFixList, aiFixExcerpts } from "./pages/ai-fix-list.tsx";
import { extractMath } from "./rich.ts";

// 富文本组件在布局效果中填充 DOM。静态渲染时记录交给它的原文。
vi.mock("./rich-text.tsx", () => ({
  InlineRich: ({ text }: { text: string }) => <span data-rich={text} />,
}));

const at = Date.UTC(2026, 11, 6, 0, 0);
const fix: AiFixEntry = {
  fixId: "fix-1",
  questionId: "q1",
  title: "合成试卷 第 8 题",
  at,
  field: "options.B",
  reason: "修正指数",
  before: `${"无关开头".repeat(10)}设 $x^2$ 为初值。${"无关末尾".repeat(10)}`,
  after: `${"无关开头".repeat(10)}设 $x^3$ 为初值。${"无关末尾".repeat(10)}`,
  status: "active",
};

function render(props: Partial<ComponentProps<typeof AiFixList>> = {}) {
  return renderToStaticMarkup(
    <AiFixList fixes={[]} loading={false} error={null} onOpen={vi.fn()} {...props} />,
  );
}

it("显示题名、字段、理由、相对时间、各状态与改动片段，已删除的行不可点击", () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(at + 2 * 3_600_000);
  try {
    const html = render({
      fixes: [
        fix,
        { ...fix, fixId: "fix-2", field: "analysis", status: "undone" },
        { ...fix, fixId: "fix-3", status: "changed" },
        { ...fix, fixId: "fix-4", title: "q4", status: "deleted" },
      ],
    });
    expect(html).toContain("<b>合成试卷 第 8 题</b>");
    expect(html).toContain("选项 B · 修正指数");
    expect(html).toContain("解析 · 修正指数");
    expect(html).toContain("2 小时前");
    for (const status of ["生效中", "已撤销", "之后又被改过", "题目已删除"])
      expect(html).toContain(status);
    expect(html.match(/<button /g)).toHaveLength(3);
    expect(html).toContain('<div class="it ai-fix"><b>q4</b>');
    expect(html).toContain("设 $x^2$ 为初值");
    expect(html).toContain("设 $x^3$ 为初值");
    expect(html).not.toContain("无关开头".repeat(10));
    expect(html).not.toContain("无关末尾".repeat(10));
  } finally {
    clock.mockRestore();
  }
});

it("分别显示空、加载和错误状态", () => {
  expect(render()).toContain("AI 还没改过题");
  expect(render({ loading: true })).toContain("正在读 AI 勘误…");
  expect(render({ error: new Error("offline") })).toContain("读不了 AI 勘误");
});

it("保留跨过截取边界的修改公式，省去只露半截的上下文公式", () => {
  const changed = (number: number) => String.raw`\[${"a+".repeat(20)}${number}${"+b".repeat(20)}\]`;
  const neighbor = `$${"c+".repeat(20)}d$`;
  const place = (number: number) => `${neighbor}前 ${changed(number)} 后${neighbor}`;
  const [before, after] = aiFixExcerpts(place(1), place(2));
  expect(extractMath(before ?? "").math.map((m) => m.tex)).toEqual([changed(1).slice(2, -2)]);
  expect(extractMath(after ?? "").math.map((m) => m.tex)).toEqual([changed(2).slice(2, -2)]);
  expect(aiFixExcerpts(null, "$x$")).toEqual(["（空）", "$x$"]);
});
