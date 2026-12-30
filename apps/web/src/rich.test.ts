import { describe, expect, it } from "vitest";
import { blocks, extractMath, inline, richHtml, unescapeTex } from "./rich.ts";

describe("extractMath", () => {
  it("引用块里的多行公式不带行首的 >", () => {
    const tex = (src: string) => extractMath(src).math.map((m) => m.tex);
    expect(tex("> [!important] 书写\n> $$\n> A\\to B.\n> $$\n> 后文")).toEqual(["A\\to B."]);
    expect(tex("> > \\[\n> > a>b\n> > \\]")).toEqual(["a>b"]);
    expect(tex("> $$\n> a\n> > b\n> $$")).toEqual(["a\n> b"]);
    expect(tex("$$\na\n> b\n$$")).toEqual(["a\n> b"]);
    expect(extractMath("> $$\n> x\n> $$\n> 后文").text).toMatch(/^> .\n> 后文$/u);
  });
  it("行内和独立公式都换成占位符", () => {
    const { text, math } = extractMath("面积元素 $r\\,dr$，以及 $$\\iint_D f$$ 结束");
    expect(math).toEqual([
      { tex: "r\\,dr", display: false },
      { tex: "\\iint_D f", display: true },
    ]);
    expect(text).toBe("面积元素 ，以及  结束");
  });

  it("认 \\( \\) 和 \\[ \\]，\\$ 是普通美元符号", () => {
    const { text, math } = extractMath("价格 \\$5，\\(a+b\\) 和 \\[c\\]");
    expect(math.map((m) => m.display)).toEqual([false, true]);
    expect(text).toBe("价格 $5， 和 ");
  });

  it("流式时结尾没写完的公式先不显示", () => {
    expect(extractMath("结果是 $\\frac{32}", true).text).toBe("结果是 ");
    expect(extractMath("结果是 $$\\int", true).text).toBe("结果是 ");
  });

  it("写完了还没闭合的 $ 当普通字符", () => {
    expect(extractMath("花了 $5 买").text).toBe("花了 $5 买");
  });

  it("行内公式不跨段落", () => {
    const { math } = extractMath("一 $ 二\n\n三 $x$");
    expect(math).toEqual([{ tex: "x", display: false }]);
  });
});

describe("inline", () => {
  it("转义 HTML，认粗体、斜体、代码", () => {
    expect(inline("<b> **重点** 和 *斜* 和 `a*b*c`")).toBe(
      "&lt;b&gt; <strong>重点</strong> 和 <em>斜</em> 和 <code>a*b*c</code>",
    );
  });
  it("单词里的下划线不当斜体", () => {
    expect(inline("snake_case_name")).toBe("snake_case_name");
  });
});

describe("blocks", () => {
  it("段落、标题、列表", () => {
    expect(blocks("# 标题\n\n第一行\n第二行\n\n- 甲\n- 乙\n\n1. 一\n2. 二")).toBe(
      "<h3>标题</h3><p>第一行<br>第二行</p><ul><li>甲</li><li>乙</li></ul><ol><li>一</li><li>二</li></ol>",
    );
  });
  it("引用、代码块、分隔线", () => {
    expect(blocks("> 引一句\n\n```\nx < 1\n```\n\n---")).toBe(
      "<blockquote><p>引一句</p></blockquote><pre><code>x &lt; 1</code></pre><hr>",
    );
  });
  it("表格", () => {
    expect(blocks("| 题 | 结果 |\n|---|:-:|\n| 1 | 对 |")).toBe(
      '<div class="tbl"><table><thead><tr><th>题</th><th>结果</th></tr></thead><tbody><tr><td>1</td><td>对</td></tr></tbody></table></div>',
    );
  });
});

describe("Obsidian 写法", () => {
  it("色块、高亮、双链", () => {
    expect(blocks("> [!example] 例（2024 数一）\n> 求极限")).toBe(
      '<blockquote class="callout callout-example"><div class="callout-t">例（2024 数一）</div><p>求极限</p></blockquote>',
    );
    expect(blocks("> [!warning]\n> 别漏 r")).toContain('<div class="callout-t">注意</div>');
    const same = blocks("> [!important]\n> 倍加**不变号**。");
    expect(blocks("> [!important] 倍加**不变号**。")).toBe(same);
    expect(same).toContain('<div class="callout-t">重点</div>');
    expect(blocks("> [!important] 只有标题", "note")).toContain(
      '<div class="callout-t">只有标题</div>',
    );
    expect(inline("这里 ==不会== 看 [[数学/高数/05-定积分]] 和 [[a|别名]]")).toBe(
      '这里 <mark>不会</mark> 看 <span class="wikilink">05-定积分</span> 和 <span class="wikilink">别名</span>',
    );
  });
  it("表格里转义的竖线不拆单元格", () => {
    const html = blocks(
      "| 公式 | 条件 |\n|---|---|\n| [[速查/09-重积分#极坐标\\|面积元素]] | r≥0 |",
    );
    expect(html).toContain('<td><span class="wikilink">面积元素</span></td>');
    expect(html).toContain("<td>r≥0</td>");
  });
});

describe("richHtml", () => {
  it("公式里的 * 和 _ 不会被当成 Markdown", () => {
    const { html, math } = richHtml("**注意** $a_1 * b_2$");
    expect(html).toBe("<p><strong>注意</strong> </p>");
    expect(math[0]?.tex).toBe("a_1 * b_2");
  });
  it("C 代码围栏内的公式样文字和缩进原样显示", () => {
    const code = '    printf("$x$ < %d", n);';
    const { html, math } = richHtml(["$a_1$", "", "```c", code, "```", "", "$b_1$"].join("\n"));
    expect(html).toContain("<pre><code>    printf(&quot;$x$ &lt; %d&quot;, n);</code></pre>");
    expect(math.map((m) => m.tex)).toEqual(["a_1", "b_1"]);
  });
  it("流式 C 代码里没成对的美元符号不截断后续代码", () => {
    const { html, math } = richHtml(["```c", '    puts("$");', "    return 0;"].join("\n"), true);
    expect(html).toContain("    return 0;</code></pre>");
    expect(math).toEqual([]);
  });
});

describe("unescapeTex：模型多转义的公式", () => {
  it("全是双反斜杠：还原", () => {
    expect(unescapeTex(String.raw`\\iint_D f\\,dxdy`)).toBe(String.raw`\iint_D f\,dxdy`);
    expect(unescapeTex(String.raw`D=\\{0\\le\\theta\\le\\tfrac\\pi2\\}`)).toBe(
      String.raw`D=\{0\le\theta\le\tfrac\pi2\}`,
    );
  });
  it("正常写法、带真换行的不动", () => {
    expect(unescapeTex(String.raw`\frac12`)).toBe(String.raw`\frac12`);
    expect(unescapeTex(String.raw`\begin{cases}a\\b\end{cases}`)).toBe(
      String.raw`\begin{cases}a\\b\end{cases}`,
    );
  });
  it("抽公式时就还原", () => {
    expect(extractMath(String.raw`设 $\\frac{1}{2}$`).math[0]?.tex).toBe(String.raw`\frac{1}{2}`);
  });
});

it("空行不打断有序列表，正文后按原文起号，流式和笔记预览一致", () => {
  const src = "1. 甲\n\n2. 乙\n \n\n3. 丙\n说明\n5) 丁";
  const expected =
    '<ol><li>甲</li><li>乙</li><li>丙</li></ol><p>说明</p><ol start="5"><li>丁</li></ol>';
  expect(blocks(src)).toBe(expected);
  expect(richHtml(`${src}$x`, true).html).toBe(expected);
  expect(richHtml(src, false, "note").html).toBe(expected);
  expect(blocks("0. 零\n1. 一")).toBe('<ol start="0"><li>零</li><li>一</li></ol>');
});

it("子列表独立起号，缩进续行留在原列表项内", () => {
  expect(blocks("3. 甲\n  续\n\n  6. 子\n\n  7. 次\n\n4. 乙\n  - 一\n  - 二")).toBe(
    '<ol start="3"><li>甲<br>续<ol start="6"><li>子</li><li>次</li></ol></li><li>乙<ul><li>一</li><li>二</li></ul></li></ol>',
  );
});

it("讲解流式等标题整行、表格分隔行和重点框标记，结束后按原文排版", () => {
  const live = (s: string) => richHtml(s, true).html;
  expect(live("先看这里。\n## 方法 $a")).toBe("<p>先看这里。</p>");
  expect(live("## 方法一")).toBe("");
  expect(live("## 方法一\n")).toBe("<h3>方法一</h3>");
  expect(richHtml("## 方法一").html).toBe("<h3>方法一</h3>");
  const head = "| 甲 | 乙 |\n";
  for (const sep of ["-", "|---|", "|---|:"]) expect(live(head + sep)).not.toContain("<table>");
  expect(live(`${head}|---|---|`)).toContain("<th>乙</th>");
  expect(live("甲 | 乙\n---|---\n")).toContain("<table>");
  const marker = "> [!important]";
  for (let n = 1; n <= marker.length; n++) expect(live(marker.slice(0, n))).not.toMatch(/\[|&gt;/);
  expect(live(`${marker} 重点\n> $x`)).toContain('class="callout callout-important"');
  expect(live("```\n## 示例")).toContain("## 示例");
  expect(richHtml("## 笔记", true, "note").html).toBe("<h2>笔记</h2>");
});
