import "@vesper/ui/fonts.css";
import "@vesper/ui/tokens.css";
import "./styles/conversation.css";
import "./styles/timeline-content.css";
import type { FigureBlock } from "@vesper/core";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { Figure } from "./figure.tsx";
import "./figure-page.css";

const host = document.getElementById("drawing");
if (!host) throw Error("缺少讲解图画布");
const root = createRoot(host);
const frame = () => new Promise(requestAnimationFrame);
let sequence = 0;

const renderFigure = async (figure: FigureBlock["figure"]) => {
  // InlineRich 和矩阵单元格在 layout effect 里排 KaTeX，先让浏览器发现所需的字体。
  flushSync(() => root.render(<Figure key={++sequence} figure={figure} caption="" />));
  await frame();
  await document.fonts.ready;
  // 字体到齐后，标签和矩阵连线还要经 ResizeObserver 测量再更新。
  let stable = 0;
  const observer = new MutationObserver(() => {
    stable = 0;
  });
  observer.observe(host, { attributes: true, childList: true, subtree: true, characterData: true });
  try {
    while (stable < 3) {
      await frame();
      stable++;
    }
    const boxes = Array.from(host.querySelectorAll(".figure-canvas, .mx-content"), (el) =>
      el.getBoundingClientRect(),
    );
    if (!boxes.length || boxes.some((b) => !b.width || !b.height)) throw Error("讲解图没有画出来");
    const padding = parseFloat(getComputedStyle(host).paddingRight);
    return {
      width: Math.ceil(Math.max(...boxes.map((b) => b.right)) + padding),
      height: Math.ceil(Math.max(...boxes.map((b) => b.bottom)) + padding),
      devicePixelRatio: window.devicePixelRatio,
    };
  } finally {
    observer.disconnect();
  }
};

Object.assign(window, { renderFigure });
