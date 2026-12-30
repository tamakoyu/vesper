import { questionMath } from "@vesper/core";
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
    let tex = src.slice(i + open.len, end);
    if (tex.includes("\n")) {
      // 引用块和标注框里的公式跨行时，每行开头的 > 是 Markdown 记号，不是大于号。
      const line = src.slice(src.lastIndexOf("\n", i - 1) + 1, i);
      const depth = /^(?:[ \t]*>)*/.exec(line)?.[0].match(/>/g)?.length;
      if (depth) tex = tex.replace(new RegExp(`\\n(?:[ \\t]*>){1,${depth}}[ \\t]?`, "g"), "\n");
    }
    push(tex, open.display);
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
export const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
type Line = { text: string; at: number; pending?: boolean };
const subline = (line: Line, start: number, end?: number): Line => ({
  text: line.text.slice(start, end),
  at: line.at + start,
  ...(line.pending && { pending: true }),
});
type LineRenderer = (line: Line, code?: boolean, cell?: boolean) => string;

/** 每层列表独立计数。只移动行游标，保留题面映射用的原始偏移。 */
function renderList(lines: Line[], start: number, first: RegExpExecArray, render: LineRenderer) {
  const indent = first[1]?.length ?? 0;
  const ordered = /\d/.test(first[2] ?? "");
  const tag = ordered ? "ol" : "ul";
  const number = Number(first[2]?.slice(0, -1));
  const attr = ordered && number !== 1 && Number.isSafeInteger(number) ? ` start="${number}"` : "";
  const items: string[] = [];
  let i = start;
  while (i < lines.length) {
    const line = lines[i] as Line;
    if (!line.text.trim()) {
      let next = i + 1;
      while (next < lines.length && !lines[next]?.text.trim()) next++;
      if (!LIST.test(lines[next]?.text ?? "")) break;
      i = next;
      continue;
    }
    const m = LIST.exec(line.text);
    const depth = line.text.length - line.text.trimStart().length;
    if (m && depth === indent && /\d/.test(m[2] ?? "") === ordered) {
      items.push(render(subline(line, line.text.length - (m[3] ?? "").length)));
    } else if (items.length && depth > indent && m) {
      const child = renderList(lines, i, m, render);
      items[items.length - 1] += child.html;
      i = child.next;
      continue;
    } else if (!m && depth >= indent + 2) {
      items[items.length - 1] += `<br>${render({ text: line.text.trim(), at: line.at + depth })}`;
    } else break;
    i++;
  }
  return { html: `<${tag}${attr}>${items.map((t) => `<li>${t}</li>`).join("")}</${tag}>`, next: i };
}

/** 解析块时带上每行的起点。引用前缀、表格分隔线等只影响显示，不占可选文本。 */
function renderBlocks(lines: Line[], context: "reply" | "note", render: LineRenderer): string {
  const out: string[] = [];
  let para: Line[] = [];
  const flush = () => {
    if (para.length) out.push(`<p>${para.map((l) => render(l)).join("<br>")}</p>`);
    para = [];
  };
  const renderCells = (line: Line) => {
    const trimmed = line.text.trim();
    const text = trimmed.replace(/^\||(?<!\\)\|$/g, "");
    let at =
      line.at + line.text.length - line.text.trimStart().length + Number(trimmed.startsWith("|"));
    return text.split(/(?<!\\)\|/).map((cell) => {
      const html = render(
        { text: cell.trim(), at: at + cell.length - cell.trimStart().length },
        false,
        true,
      );
      at += cell.length + 1;
      return html;
    });
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as Line;
    const t = line.text;
    if (/^\s*```/.test(t)) {
      flush();
      const body: string[] = [];
      for (i++; i < lines.length && !/^\s*```/.test((lines[i] as Line).text); i++)
        body.push(render(lines[i] as Line, true));
      out.push(`<pre><code>${body.join("\n")}</code></pre>`);
      continue;
    }
    if (!t.trim()) {
      flush();
      continue;
    }
    // 只等流式回复的末行。代码围栏已在上面处理，不能吞掉示例中的标记。
    if (line.pending && /^(?:#{1,6}(?:\s.*)?|\s*>\s*(?:\[(?:!\w*)?)?)$/.test(t)) break;
    const h = (context === "note" ? /^ {0,3}(#{1,6})(?:[ \t]+(.*)|$)/ : /^(#{1,6})\s+(.*)$/).exec(
      t,
    );
    if (h) {
      flush();
      const level = (h[1] as string).length;
      const tag = context === "note" ? `h${level}` : level <= 2 ? "h3" : "h4";
      const body = h[2] ?? "";
      out.push(
        `<${tag}>${render({ text: body.replace(/\s#+\s*$/, ""), at: line.at + t.length - body.length })}</${tag}>`,
      );
      continue;
    }
    if (context === "note" && para.length && /^ {0,3}(?:=+|-+)[ \t]*$/.test(t)) {
      const tag = t.trimStart().startsWith("=") ? "h1" : "h2";
      out.push(`<${tag}>${inline(para.map((l) => l.text).join(" "))}</${tag}>`);
      para = [];
      continue;
    }
    if (/^\s*(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/.test(t)) {
      flush();
      out.push("<hr>");
      continue;
    }
    if (/^\s*>/.test(t)) {
      flush();
      const q: Line[] = [];
      for (; i < lines.length; i++) {
        const l = lines[i] as Line;
        const prefix = /^\s*>\s?/.exec(l.text);
        if (!prefix) break;
        q.push(subline(l, prefix[0].length));
      }
      i--;
      const callout = /^\[!(\w+)\][+-]?\s*(.*)$/.exec(q[0]?.text ?? "");
      if (callout) {
        const type = (callout[1] ?? "note").toLowerCase();
        const first = q[0] as Line;
        const title = callout[2]?.trim();
        const rest = title && {
          ...first,
          text: title,
          at: first.at + first.text.trimEnd().length - title.length,
        };
        // 回复里只有一行时，标记后面写的是正文，不是标题。笔记仍按 Obsidian 的写法。
        const body = q.slice(1);
        const inlineBody = rest && context === "reply" && body.every((l) => !l.text.trim());
        const label = rest && !inlineBody ? render(rest) : esc(CALLOUT_NAME[type] || type);
        out.push(
          `<blockquote class="callout callout-${esc(type)}"><div class="callout-t">${label}</div>${renderBlocks(inlineBody ? [rest] : body, context, render)}</blockquote>`,
        );
      } else out.push(`<blockquote>${renderBlocks(q, context, render)}</blockquote>`);
      continue;
    }
    const separator = lines[i + 1];
    if (
      t.includes("|") &&
      separator &&
      TABLE_SEP.test(separator.text) &&
      (!separator.pending ||
        (separator.text.trimEnd().endsWith("|") &&
          renderCells(separator).length === renderCells(line).length))
    ) {
      flush();
      const head = renderCells(line);
      const rows: string[][] = [];
      for (i += 2; i < lines.length && (lines[i] as Line).text.includes("|"); i++)
        rows.push(renderCells(lines[i] as Line));
      i--;
      out.push(
        `<div class="tbl"><table><thead><tr>${head.map((c) => `<th>${c}</th>`).join("")}</tr></thead><tbody>${rows.map((row) => `<tr>${head.map((_, k) => `<td>${row[k] ?? ""}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`,
      );
      continue;
    }
    const li = LIST.exec(t);
    if (li) {
      flush();
      const list = renderList(lines, i, li, render);
      out.push(list.html);
      i = list.next - 1;
      continue;
    }
    para.push(line);
  }
  flush();
  return out.join("");
}

function sourceLines(text: string): Line[] {
  const lines: Line[] = [];
  let at = 0;
  for (const m of text.matchAll(/\r\n|[\r\n]/g)) {
    lines.push({ text: text.slice(at, m.index), at });
    at = m.index + m[0].length;
  }
  lines.push({ text: text.slice(at), at });
  return lines;
}

export function blocks(
  text: string,
  context: "reply" | "note" = "reply",
  streaming = false,
): string {
  const lines = sourceLines(text);
  const last = lines.at(-1);
  if (last && streaming && context === "reply") last.pending = true;
  return renderBlocks(lines, context, (l, code, cell) =>
    code ? esc(l.text) : inline(cell ? l.text.replace(/\\\|/g, "|") : l.text),
  );
}

/** 整段：抽公式 → 排 Markdown。返回的 HTML 里公式还是占位符，由渲染那一步换成 KaTeX。 */
export function richHtml(
  src: string,
  streaming = false,
  context: "reply" | "note" = "reply",
): { html: string; math: MathSeg[] } {
  const { text, math } = extractMath(src, streaming);
  return { html: blocks(text, context, streaming), math };
}

/** 只在题库字段上标记 DOM。offsets 将抽过公式的 UTF-16 偏移映射回原始字段。 */
export function questionHtml(src: string) {
  const offsets: number[] = [];
  const math: MathSeg[] = [];
  let text = "";
  let cursor = 0;
  function copy(to: number) {
    for (; cursor < to; cursor++) {
      offsets.push(cursor);
      text += src[cursor];
    }
  }
  for (const part of questionMath(src).pieces) {
    copy(part.start);
    offsets.push(part.start);
    if (part.kind === "dollar") text += "$";
    else {
      const width = part.delimiter.length;
      const tex = src.slice(part.start + width, part.end - width);
      text += String.fromCharCode(PH0 + math.length);
      math.push({
        tex: unescapeTex(tex.trim()),
        display: part.delimiter === "$$" || part.delimiter === "\\[",
      });
    }
    cursor = part.end;
  }
  copy(src.length);
  offsets.push(src.length);
  function piece(value: string, from: number, to: number, atomic = false) {
    return `<span data-from="${offsets[from]}" data-to="${offsets[to]}"${atomic ? ' data-atomic=""' : ""}>${esc(value)}</span>`;
  }
  function literal(line: Line, cell = false) {
    let html = "";
    let start = 0;
    const { text, at } = line;
    for (let i = 0; i < text.length; i++) {
      const bar = cell && text.startsWith("\\|", i);
      if (
        !bar &&
        !isPlaceholder(text.charAt(i)) &&
        Number(offsets[at + i + 1]) - Number(offsets[at + i]) === 1
      )
        continue;
      if (start < i) html += piece(text.slice(start, i), at + start, at + i);
      const width = bar ? 2 : 1;
      html += piece(bar ? "|" : text.charAt(i), at + i, at + i + width, true);
      start = i + width;
      i = start - 1;
    }
    if (start < text.length) html += piece(text.slice(start), at + start, at + text.length);
    return html;
  }
  function mapped(line: Line, code = false, cell = false): string {
    if (code) return literal(line, cell);
    // d 标志保留每个捕获组的确切起点，同名链接、重复粗体也不用搜索原文。
    const format =
      /`([^`\n]+)`|\[\[([^\]|]+?)(?:\\?\|([^\]]+))?\]\]|==([^=\n]+)==|\*\*([^*\n]+?)\*\*|__([^_\n]+?)__|(?<![\w*])\*([^*\s][^*\n]*?)\*(?!\*)|(?<![\w_])_([^_\s][^_\n]*?)_(?![\w_])/dg;
    let html = "";
    let end = 0;
    for (const match of line.text.matchAll(format)) {
      const wiki = match[2] !== undefined;
      const group = wiki ? (match[3] ? 3 : 2) : match.findIndex((v, i) => i > 0 && v !== undefined);
      const span = match.indices?.[group];
      if (!span) continue;
      html += literal(subline(line, end, match.index), cell);
      let body = subline(line, span[0], span[1]);
      if (wiki && !match[3]) {
        const tail = body.text.lastIndexOf("/") + 1;
        body = subline(
          body,
          tail,
          body.text.indexOf("#", tail) === -1 ? undefined : body.text.indexOf("#", tail),
        );
      }
      const tag = wiki
        ? "span"
        : group === 1
          ? "code"
          : group === 4
            ? "mark"
            : group <= 6
              ? "strong"
              : "em";
      html += `<${tag}${wiki ? ' class="wikilink"' : ""}>${group === 1 ? literal(body, cell) : mapped(body, false, cell)}</${tag}>`;
      end = match.index + match[0].length;
    }
    return html + literal(subline(line, end), cell);
  }
  return { html: renderBlocks(sourceLines(text), "reply", mapped), math };
}
