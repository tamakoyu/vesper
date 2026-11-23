import "katex/dist/katex.min.css";
import renderMathInElement from "katex/contrib/auto-render";
import { useLayoutEffect, useRef } from "react";

const esc = (s: string) =>
  s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c);

/** 纯文本 → 段落 HTML。完整的 Markdown 渲染在 M3 做，这里只处理段落和换行。 */
function toHtml(text: string) {
  return text
    .split(/\n{2,}/)
    .map((p) => `<p>${esc(p).replace(/\n/g, "<br>")}</p>`)
    .join("");
}

/** 显示一段带 LaTeX 公式的文字（$…$ 行内，$$…$$ 独立成行）。 */
export function MathText({ text, className }: { text: string; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.innerHTML = toHtml(text);
    renderMathInElement(el, {
      delimiters: [
        { left: "$$", right: "$$", display: true },
        { left: "$", right: "$", display: false },
        { left: "\\(", right: "\\)", display: false },
        { left: "\\[", right: "\\]", display: true },
      ],
      throwOnError: false,
    });
  }, [text]);
  return <div ref={ref} className={className} />;
}
