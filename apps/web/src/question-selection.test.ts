import { expect, it } from "vitest";
import { fieldSources, selectedQuestion } from "./question-selection.ts";
import { questionHtml } from "./rich.ts";

// 用真实渲染产物中的范围构造 Range 的两个端点，不依赖浏览器对 KaTeX 字形的布局。
function field(source: string) {
  const { html } = questionHtml(source);
  const pieces = Array.from(
    html.matchAll(/<span data-from="(\d+)" data-to="(\d+)"( data-atomic="")?>([^<]*)<\/span>/g),
    (m) => ({
      dataset: { from: m[1], to: m[2] },
      firstChild: {},
      hasAttribute: () => !!m[3],
      text: m[4] ?? "",
    }),
  );
  const host = {
    nodeType: 1,
    dataset: { questionId: "q", typoField: "stem" },
    closest: (s: string) => (s === "[data-typo-field]" ? host : null),
    querySelectorAll: () => pieces,
  } as unknown as HTMLElement;
  fieldSources.set(host, source);
  function select(first: number, startOffset: number, last: number, endOffset: number) {
    const edge = (index: number) => {
      const piece = pieces[index];
      if (!piece) throw new Error("缺少预期的源码片段");
      return piece.hasAttribute() ? { textContent: "相同的字形" } : piece.firstChild;
    };
    const range = {
      collapsed: false,
      commonAncestorContainer: host,
      startContainer: edge(first),
      startOffset,
      endContainer: edge(last),
      endOffset,
      intersectsNode: (p: (typeof pieces)[number]) =>
        pieces.indexOf(p) >= first && pieces.indexOf(p) <= last,
    };
    return selectedQuestion(range as unknown as Range)?.input;
  }
  return { html, pieces, select };
}

it("选中第二个相同公式内的一个字形，只命中第二式，源码保留定界符", () => {
  const src = "先 $x+1$，后 **$x+1$**。";
  const f = field(src);
  const formulas = f.pieces.map((p, i) => (p.hasAttribute() ? i : -1)).filter((i) => i >= 0);
  expect(formulas).toHaveLength(2);
  const second = formulas[1] as number;
  const start = src.lastIndexOf("$x+1$");
  expect(f.select(second, 1, second, 2)).toEqual({
    baseline: src,
    field: "stem",
    start,
    end: start + 5,
    selected: "$x+1$",
  });
  expect(f.select(0, 1, second, 2)?.selected).toBe(src.slice(1, start + 5));
});

it("跨 CRLF、Markdown 引用、中文、代理对和表格仍保留原文偏移", () => {
  const src = "> **重复** 然后\r\n> **重复** 🌱结束\r\n\r\n|甲|乙|\r\n|---|---|\r\n|甲|错字|";
  const f = field(src);
  const n = f.pieces.findIndex((p) => p.text.includes("🌱"));
  expect(f.select(n, 3, n, 5)).toMatchObject({ start: src.indexOf("结束"), selected: "结束" });
  const last = f.pieces.length - 1;
  expect(f.select(last, 0, last, 1)).toMatchObject({ start: src.indexOf("错字"), selected: "错" });
  expect(f.select(0, 0, last, 1)?.selected).toBe(
    src.slice(src.indexOf("重复"), src.indexOf("错字") + 1),
  );
});

it("转义美元、带转义字符的展示公式与代码各自保留源码", () => {
  const src = "价 \\$5；\\[x+\\$\\]；`$code$`";
  const f = field(src);
  const atomic = f.pieces
    .filter((p) => p.hasAttribute())
    .map((p) => src.slice(Number(p.dataset.from), Number(p.dataset.to)));
  expect(atomic).toEqual(["\\$", "\\[x+\\$\\]"]);
  expect(f.html).toContain("<code>");
  expect(f.pieces.at(-1)?.text).toBe("$code$");
});

it("代码字符串内的反引号不会提前关闭围栏，也不会把代码里的美元符号当作公式", () => {
  const source = ["```js", 'print("```");', 'print("$x$");', "```", "$x$"].join("\n");
  const f = field(source);
  const formula = f.pieces.filter((p) => p.hasAttribute()).map((p) => Number(p.dataset.from));
  expect(formula).toEqual([source.lastIndexOf("$x$")]);
});

it("列表合并、嵌套和重起不改变题面重复文字和公式的原文位置", () => {
  const src = "3. 重复\r\n\r\n  5. $a+b$\r\n\r\n4. **重复**\n说明\n7. $a+b$";
  const f = field(src);
  expect(f.html.match(/<ol[^>]*>/g)).toEqual([
    '<ol start="3">',
    '<ol start="5">',
    '<ol start="7">',
  ]);
  expect(f.select(2, 0, 2, 2)).toMatchObject({ start: src.lastIndexOf("重复"), selected: "重复" });
  expect(f.select(4, 0, 4, 1)).toMatchObject({
    start: src.lastIndexOf("$a+b$"),
    selected: "$a+b$",
  });
});
