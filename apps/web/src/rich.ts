/**
 * AI 回复的排版：Markdown 的常用部分（段落、标题、列表、引用、代码、表格、粗体 / 斜体）+ LaTeX 公式。
 * 纯函数，不碰 DOM，方便测试；渲染和流式淡入在 rich-text.tsx。
 *
 * 公式先抽出来换成占位符（私用区字符），排完 Markdown 再换回去，所以公式里的 * _ | 不会被当成 Markdown。
 * 流式输出时，结尾没写完的公式（单个 $ 还没闭合）先不显示：公式整段出现，不出现半截 LaTeX（docs/motion.md）。
 */

export interface MathSeg {
  tex: string;
  display: boolean;
}

/** 占位符：U+E000 起的私用区字符，一个公式占一个字符 */
const PH0 = 0xe000;
export const isPlaceholder = (ch: string) => {
  const c = ch.charCodeAt(0);
  return c >= PH0 && c < PH0 + 0x1900;
};

/**
 * 模型有时在工具参数里多转义一层，把 \frac 写成 \\frac（KaTeX 会当成换行 + 普通字母）。
 * 一段公式里的命令如果全是这种双反斜杠写法，就整段还原成单反斜杠；混着正常写法的不动（\\ 可能是真的换行）。
 */
export function unescapeTex(tex: string): string {
  if (!/\\\\[a-zA-Z{}]/.test(tex)) return tex;
  if (/(^|[^\\])\\[a-zA-Z]/.test(tex)) return tex;
  return tex.replace(/\\\\/g, "\\");
}

/**
 * 把公式抽出来。`streaming` 时结尾没闭合的公式截掉不显示。
 * 认 $$…$$、\[…\]（独立成行）和 $…$、\(…\)（行内）；\$ 是普通的美元符号。
 */
export function extractMath(src: string, streaming = false): { text: string; math: MathSeg[] } {
  const math: MathSeg[] = [];
  const fences = src.matchAll(/^[ \t]*```[^\n]*(?:\n|$)/gm);
  let fence = fences.next().value;
  let out = "";
  let i = 0;
  const push = (tex: string, display: boolean) => {
    out += String.fromCharCode(PH0 + math.length);
    math.push({ tex: unescapeTex(tex.trim()), display });
  };
  while (i < src.length) {
    if (fence?.index === i) {
      // 代码里的美元符号、反斜杠以及缩进按原样留给 Markdown。
      const close = fences.next().value;
      const end = close ? close.index + close[0].length : src.length;
      out += src.slice(i, end);
      i = end;
      fence = fences.next().value;
      continue;
    }
    const ch = src[i] as string;
    if (ch === "\\" && src[i + 1] === "$") {
      out += "$";
      i += 2;
      continue;
    }
    const open =
      src.startsWith("$$", i) || src.startsWith("\\[", i)
        ? { close: src.startsWith("$$", i) ? "$$" : "\\]", len: 2, display: true }
        : src.startsWith("\\(", i)
          ? { close: "\\)", len: 2, display: false }
          : ch === "$"
            ? { close: "$", len: 1, display: false }
            : null;
    if (!open) {
      out += ch;
      i++;
      continue;
    }
    let end = src.indexOf(open.close, i + open.len);
    // 行内 $…$ 不跨段落；遇到空行说明是普通的美元符号
    if (open.close === "$" && end >= 0 && src.slice(i + 1, end).includes("\n\n")) end = -1;
    if (end < 0 || (fence && end >= fence.index)) {
      if (streaming) break; // 公式还没写完：先不显示后面的内容
      out += src.slice(i, i + open.len);
      i += open.len;
      continue;
    }
    push(src.slice(i + open.len, end), open.display);
    i = end + open.close.length;
  }
  return { text: out, math };
}

const esc = (s: string) =>
  s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c);

/** 行内：`代码`、**粗体**、*斜体* / _斜体_。先转义 HTML。 */
export function inline(s: string): string {
  const codes: string[] = [];
  let t = s.replace(/`([^`\n]+)`/g, (_m, c: string) => {
    codes.push(c);
    return `\uf8f0${codes.length - 1}\uf8f1`;
  });
  t = esc(t)
    // Obsidian：[[路径|显示名]] / [[路径]]（显示最后一段）、==高亮==
    .replace(/\[\[([^\]|]+?)\\?(?:\|([^\]]+?))?\]\]/g, (_m, path: string, label?: string) => {
      const name = label ?? path.split("/").pop()?.replace(/#.*/, "") ?? path;
      return `<span class="wikilink">${name}</span>`;
    })
    .replace(/==([^=\n]+?)==/g, "<mark>$1</mark>")
    .replace(/\*\*([^*\n]+?)\*\*/g, "<strong>$1</strong>")
    .replace(/__([^_\n]+?)__/g, "<strong>$1</strong>")
    .replace(/(^|[^*\w])\*([^*\s][^*\n]*?)\*(?!\*)/g, "$1<em>$2</em>")
    .replace(/(^|[^_\w])_([^_\s][^_\n]*?)_(?![_\w])/g, "$1<em>$2</em>");
  // 代码段的占位符（私用区字符，和公式占位符不重叠）
  return t.replace(
    /\uf8f0(\d+)\uf8f1/g,
    (_m, k: string) => `<code>${esc(codes[Number(k)] ?? "")}</code>`,
  );
}

const CALLOUT_NAME: Record<string, string> = {
  example: "例",
  important: "重点",
  warning: "注意",
  note: "注",
  tip: "提示",
  info: "说明",
};

const LIST = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
/** 一行表格拆成单元格。\| 是单元格里的竖线（Obsidian 在表格里写 [[路径\|别名]] 就这样转义），不拆 */
const cells = (row: string) =>
  row
    .trim()
    .replace(/^\||(?<!\\)\|$/g, "")
    .split(/(?<!\\)\|/)
    .map((c) => c.replace(/\\\|/g, "|").trim());

/** Markdown（已经换掉公式的文本）→ HTML。只认常用的几种块，其余按段落处理。 */
export function blocks(text: string, context: "reply" | "note" = "reply"): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length) out.push(`<p>${para.map(inline).join("<br>")}</p>`);
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    // 代码块
    if (/^\s*```/.test(line)) {
      flush();
      const body: string[] = [];
      for (i++; i < lines.length && !/^\s*```/.test(lines[i] as string); i++)
        body.push(lines[i] as string);
      out.push(`<pre><code>${esc(body.join("\n"))}</code></pre>`);
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    const h = (context === "note" ? /^ {0,3}(#{1,6})(?:[ \t]+(.*)|$)/ : /^(#{1,6})\s+(.*)$/).exec(
      line,
    );
    if (h) {
      flush();
      const level = (h[1] as string).length;
      // 会话回复的标题降到 h3 / h4；笔记保留 Markdown 层级。
      const tag = context === "note" ? `h${level}` : level <= 2 ? "h3" : "h4";
      out.push(`<${tag}>${inline((h[2] ?? "").replace(/\s#+\s*$/, ""))}</${tag}>`);
      continue;
    }
    if (context === "note" && para.length && /^ {0,3}(?:=+|-+)[ \t]*$/.test(line)) {
      const tag = line.trimStart().startsWith("=") ? "h1" : "h2";
      out.push(`<${tag}>${inline(para.join(" "))}</${tag}>`);
      para = [];
      continue;
    }
    if (/^\s*(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/.test(line)) {
      flush();
      out.push("<hr>");
      continue;
    }
    if (/^\s*>/.test(line)) {
      flush();
      const q: string[] = [];
      for (; i < lines.length && /^\s*>/.test(lines[i] as string); i++)
        q.push((lines[i] as string).replace(/^\s*>\s?/, ""));
      i--;
      // Obsidian 的色块：> [!example] 标题
      const callout = /^\[!(\w+)\][+-]?\s*(.*)$/.exec(q[0] ?? "");
      if (callout) {
        const type = (callout[1] ?? "note").toLowerCase();
        const title = callout[2]?.trim() || CALLOUT_NAME[type] || type;
        out.push(
          `<blockquote class="callout callout-${esc(type)}"><div class="callout-t">${inline(title)}</div>${blocks(q.slice(1).join("\n"), context)}</blockquote>`,
        );
      } else out.push(`<blockquote>${blocks(q.join("\n"), context)}</blockquote>`);
      continue;
    }
    if (line.includes("|") && TABLE_SEP.test(lines[i + 1] ?? "")) {
      flush();
      const head = cells(line);
      const rows: string[][] = [];
      for (i += 2; i < lines.length && (lines[i] as string).includes("|"); i++)
        rows.push(cells(lines[i] as string));
      i--;
      out.push(
        `<div class="tbl"><table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join("")}</tr></thead><tbody>${rows
          .map((r) => `<tr>${head.map((_, k) => `<td>${inline(r[k] ?? "")}</td>`).join("")}</tr>`)
          .join("")}</tbody></table></div>`,
      );
      continue;
    }
    const li = LIST.exec(line);
    if (li) {
      flush();
      const ordered = /\d/.test(li[2] as string);
      const items: string[] = [];
      for (; i < lines.length; i++) {
        const l = lines[i] as string;
        const m = LIST.exec(l);
        if (m && /\d/.test(m[2] as string) === ordered) items.push(m[3] as string);
        else if (l.trim() && /^\s{2,}/.test(l) && items.length)
          items[items.length - 1] += `\n${l.trim()}`;
        else break;
      }
      i--;
      const tag = ordered ? "ol" : "ul";
      out.push(
        `<${tag}>${items.map((t) => `<li>${t.split("\n").map(inline).join("<br>")}</li>`).join("")}</${tag}>`,
      );
      continue;
    }
    para.push(line);
  }
  flush();
  return out.join("");
}

/** 整段：抽公式 → 排 Markdown。返回的 HTML 里公式还是占位符，由渲染那一步换成 KaTeX。 */
export function richHtml(
  src: string,
  streaming = false,
  context: "reply" | "note" = "reply",
): { html: string; math: MathSeg[] } {
  const { text, math } = extractMath(src, streaming);
  return { html: blocks(text, context), math };
}
