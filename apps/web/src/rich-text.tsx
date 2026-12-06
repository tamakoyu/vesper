import "katex/dist/katex.min.css";
import katex from "katex";
import { useLayoutEffect, useRef } from "react";
import { type FieldProps, fieldSources } from "./question-selection.ts";
import { isPlaceholder, type MathSeg, questionHtml, richHtml } from "./rich.ts";

/** 新出来的字淡入多久（docs/motion.md「流式输出」） */
const FADE_MS = 180;
const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

function renderMath(m: MathSeg) {
  return katex.renderToString(m.tex, { displayMode: m.display, throwOnError: false });
}

/**
 * 把排好的 HTML 放进元素，公式占位符换成 KaTeX。
 * `born[i]` 是第 i 个可见字（一个公式算一个字）第一次出现的时间：不到 180ms 的包一层 .fr 淡入，
 * 用负的 animation-delay 接着上一帧的进度，重绘时旧字不会闪。
 */
function paint(el: HTMLElement, src: string, streaming: boolean, born: number[], mapped = false) {
  // 笔记正文按段编辑，草稿整篇预览。两处均保留原文标题。
  const context = el.closest(".nin, .note-draft") ? "note" : "reply";
  if (mapped) {
    fieldSources.set(el, src);
    if (!el.closest("button")) el.tabIndex = 0;
    el.setAttribute("aria-keyshortcuts", "Shift+F10");
  } else if (fieldSources.delete(el)) {
    el.removeAttribute("tabindex");
    el.removeAttribute("aria-keyshortcuts");
  }
  const { html, math } = mapped ? questionHtml(src) : richHtml(src, streaming, context);
  el.innerHTML = html;
  const now = performance.now();
  const fade = streaming && !reduced();
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  let idx = 0;
  for (const node of nodes) {
    const text = node.data;
    const hasMath = [...text].some(isPlaceholder);
    const start = idx;
    const chars = [...text];
    for (let k = 0; k < chars.length; k++) born[start + k] ??= now;
    idx += chars.length;
    const young = fade && born[idx - 1] !== undefined && now - (born[idx - 1] as number) < FADE_MS;
    if (!hasMath && !young) continue;
    // 这个文字节点里有公式或刚出来的字：拆开重建
    const frag = document.createDocumentFragment();
    let plain = "";
    const flushPlain = () => {
      if (plain) frag.append(plain);
      plain = "";
    };
    chars.forEach((ch, k) => {
      const age = now - (born[start + k] as number);
      const fresh = fade && age < FADE_MS;
      if (!isPlaceholder(ch) && !fresh) {
        plain += ch;
        return;
      }
      flushPlain();
      const span = document.createElement("span");
      if (isPlaceholder(ch)) {
        const m = math[ch.charCodeAt(0) - 0xe000];
        span.className = m?.display ? "mblock" : "minline";
        span.innerHTML = m ? renderMath(m) : "";
      } else span.textContent = ch;
      if (fresh) {
        span.classList.add("fr");
        span.style.animationDelay = `-${Math.round(age)}ms`;
      }
      frag.append(span);
    });
    flushPlain();
    node.replaceWith(frag);
  }
  // 内容变短（比如 Markdown 把 ** 吃掉了）：多出来的出生时间丢掉
  born.length = Math.min(born.length, idx);
}

/** 光标接在最后一段的末尾（而不是另起一行） */
function appendCaret(el: HTMLElement) {
  let host: Element = el;
  while (
    host.lastElementChild &&
    /^(P|UL|OL|LI|H3|H4|BLOCKQUOTE)$/.test(host.lastElementChild.tagName)
  )
    host = host.lastElementChild;
  const c = document.createElement("span");
  c.className = "caret";
  c.setAttribute("aria-hidden", "true");
  host.append(c);
}

/** AI 回复：Markdown + 公式。`streaming` 时新出来的字淡入、结尾没写完的公式先不显示，末尾带光标。 */
export function RichText({
  text,
  streaming = false,
  className,
  field,
  questionId,
  decorate,
}: FieldProps & {
  /** 旧数据里可能没有：当空字符串 */
  text: string | undefined;
  streaming?: boolean;
  className?: string;
  decorate?: (element: HTMLElement) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const born = useRef<number[]>([]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    paint(el, text ?? "", streaming, born.current, !!field && !!questionId);
    decorate?.(el);
    if (streaming) appendCaret(el);
  }, [text, streaming, decorate, field, questionId]);
  return (
    <div
      ref={ref}
      data-question-id={questionId || undefined}
      data-typo-field={questionId ? field : undefined}
      className={className ? `rich ${className}` : "rich"}
    />
  );
}

/** 一行里的短文字（题干、选项、判分说明）：只渲染公式和行内格式，不分段。 */
export function InlineRich({
  text,
  className,
  field,
  questionId,
}: FieldProps & {
  /** 旧数据里可能没有：当空字符串 */
  text: string | undefined;
  className?: string;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    paint(el, text ?? "", false, [], !!field && !!questionId);
    // 只有一段时去掉 <p>，免得撑出段落间距
    const only = el.firstElementChild;
    if (el.childElementCount === 1 && only?.tagName === "P") only.replaceWith(...only.childNodes);
  }, [text, field, questionId]);
  return (
    <span
      ref={ref}
      data-question-id={questionId || undefined}
      data-typo-field={questionId ? field : undefined}
      className={className}
    />
  );
}
