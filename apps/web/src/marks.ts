import type { SessionMark } from "./session-model.ts";

export const REPLY_TEXT = ".m.ai .rich";

type TextPart = { text: string } | { tex: string; display?: boolean };
type Span = { start: number; end: number };
const withoutSpace = (text: string) => text.replace(/\s/g, "");
const partText = (part: TextPart, preserveDisplay = false) =>
  "tex" in part
    ? preserveDisplay && part.display
      ? `\n$$${part.tex}$$\n`
      : `$${part.tex}$`
    : part.text;

/** 同一消息的多个 rich 块连续计数，公式内部不能作为一次匹配的起止。 */
export function indexMarkText<T extends TextPart>(parts: T[]) {
  const pieces: (Span & { part: T })[] = [];
  const insideFormula = new Set<number>();
  let text = "";
  for (const part of parts) {
    const compact = withoutSpace(partText(part));
    if (!compact) continue;
    const start = text.length;
    text += compact;
    pieces.push({ part, start, end: text.length });
    if ("tex" in part) {
      for (let i = start + 1; i < text.length; i++) insideFormula.add(i);
    }
  }
  return { text, pieces, insideFormula };
}

type TextIndex = ReturnType<typeof indexMarkText>;

function* matches(index: TextIndex, quote: string): Generator<Span> {
  const needle = withoutSpace(quote);
  if (!needle) return;
  // 部分重叠也算不同的出现位置，所以从上一个匹配的后一个字接着找。
  for (
    let start = index.text.indexOf(needle);
    start >= 0;
    start = index.text.indexOf(needle, start + 1)
  ) {
    const end = start + needle.length;
    if (!index.insideFormula.has(start) && !index.insideFormula.has(end)) yield { start, end };
  }
}

export function findMarkSpan(
  index: TextIndex,
  quote: string,
  occurrence: number,
): Span | undefined {
  for (const match of matches(index, quote)) if (occurrence-- === 0) return match;
}

export function markOccurrence(index: TextIndex, quote: string, at: number) {
  let occurrence = 0;
  for (const match of matches(index, quote)) {
    if (match.start === at) return occurrence;
    if (match.start > at) break;
    occurrence++;
  }
  return -1;
}

export const replyMessageId = (host: Element) =>
  host.closest<HTMLElement>("[data-mid]")?.dataset.mid;

type DomPart = TextPart & { node: Node; host: Element };

/** KaTeX 的 MathML 和可见 HTML 都来自同一个 tex，只记录一次。 */
function domParts(root: Node, host: Element): DomPart[] {
  const out: DomPart[] = [];
  function visit(node: Node) {
    if (node.nodeType === Node.TEXT_NODE) {
      out.push({ node, host, text: node.nodeValue ?? "" });
      return;
    }
    if (node instanceof Element && node.matches(".katex-display, .katex")) {
      const tex = node.querySelector('annotation[encoding="application/x-tex"]')?.textContent;
      if (tex != null) {
        out.push({ node, host, tex, display: node.matches(".katex-display") });
        return;
      }
    }
    for (const child of node.childNodes) visit(child);
  }
  visit(root);
  return out;
}

/** 选到公式的任一部分就带上整个公式，确保复制和标注的原话都完整。 */
function wholeFormulas(range: Range) {
  const edge = (node: Node) => {
    const math = (node instanceof Element ? node : node.parentElement)?.closest(
      ".katex, .katex-display",
    );
    return math?.closest(".katex-display") ?? math;
  };
  const out = range.cloneRange();
  const first = edge(range.startContainer);
  const last = edge(range.endContainer);
  if (first) out.setStartBefore(first);
  if (last) out.setEndAfter(last);
  return out;
}

function fragmentText(range: Range, host: Element, preserveDisplay = false) {
  return domParts(range.cloneContents(), host)
    .map((part) => partText(part, preserveDisplay))
    .join("")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function selectionText(range: Range, host: Element) {
  return fragmentText(wholeFormulas(range), host, true);
}

export function selectedMark(root: Element, host: Element, range: Range, messageId: string) {
  const selected = wholeFormulas(range);
  const quote = fragmentText(selected, host);
  const through = selected.cloneRange();
  through.setStart(host, 0);
  through.setEnd(selected.startContainer, selected.startOffset);
  const parts: DomPart[] = [];
  for (const block of root.querySelectorAll(REPLY_TEXT)) {
    if (replyMessageId(block) === messageId) parts.push(...domParts(block, block));
  }
  const index = indexMarkText(parts);
  const blockStart = index.pieces.find(({ part }) => part.host === host)?.start;
  if (blockStart == null) return;
  const start = blockStart + withoutSpace(fragmentText(through, host)).length;
  const occurrence = markOccurrence(index, quote, start);
  if (occurrence < 0) return;
  return {
    input: { messageId, quote, occurrence },
    span: { start, end: start + withoutSpace(quote).length },
  };
}

/** 去空白后的字下标换回原始文本节点的下标。Range 和字符串都以 UTF-16 计数。 */
function textOffset(text: string, offset: number) {
  let at = offset;
  for (let i = 0; i <= at; i++) if (/\s/.test(text[i] ?? "")) at++;
  return at;
}

function rangesForSpan(index: ReturnType<typeof indexMarkText<DomPart>>, span: Span) {
  const ranges = new Map<Element, Range>();
  for (const { part, start, end } of index.pieces) {
    if (end <= span.start) continue;
    if (start >= span.end) break;
    let range = ranges.get(part.host);
    if (!range) {
      range = part.host.ownerDocument.createRange();
      if ("tex" in part) range.setStartBefore(part.node);
      else range.setStart(part.node, textOffset(part.text, Math.max(0, span.start - start)));
      ranges.set(part.host, range);
    }
    if ("tex" in part) range.setEndAfter(part.node);
    else range.setEnd(part.node, textOffset(part.text, Math.min(end, span.end) - start - 1) + 1);
  }
  return [...ranges.values()];
}

export type LocatedMark = Span & { mark: SessionMark; ranges: Range[] };

export function locateMarks(root: Element, marks: SessionMark[]): LocatedMark[] {
  const groups = new Map(marks.map(({ messageId }) => [messageId, [] as DomPart[]]));
  for (const host of root.querySelectorAll(REPLY_TEXT)) {
    const mid = replyMessageId(host);
    if (mid) groups.get(mid)?.push(...domParts(host, host));
  }
  const indexed = new Map([...groups].map(([mid, parts]) => [mid, indexMarkText(parts)]));
  return marks.flatMap((mark) => {
    const index = indexed.get(mark.messageId);
    const span = index && findMarkSpan(index, mark.quote, mark.occurrence);
    return index && span ? [{ ...span, mark, ranges: rangesForSpan(index, span) }] : [];
  });
}

export function clearMarkHighlights() {
  globalThis.CSS?.highlights?.delete("vesper-weak");
  globalThis.CSS?.highlights?.delete("vesper-key");
}

export function paintMarkHighlights(located: LocatedMark[]) {
  const registry = globalThis.CSS?.highlights;
  if (!registry || typeof Highlight !== "function") return;
  const weak = new Highlight();
  const key = new Highlight();
  for (const { mark, ranges } of located) {
    for (const range of ranges) (mark.kind === "weak" ? weak : key).add(range);
  }
  registry.set("vesper-weak", weak);
  registry.set("vesper-key", key);
}
