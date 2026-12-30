// @vitest-environment jsdom
import type { FigureSpec } from "@vesper/core";
import { expect, it, vi } from "vitest";

it("出图页不启动会话连接，等字体和 KaTeX，按矩阵实际宽度加两侧留白", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  host.id = "drawing";
  host.style.padding = "12px";
  const socket = vi.fn();
  vi.stubGlobal("WebSocket", socket);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("requestAnimationFrame", (fn: () => void) => queueMicrotask(fn));
  let release = () => {};
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  Object.defineProperty(document, "fonts", { value: { ready }, configurable: true });
  let width = 120;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    return new DOMRect(
      12,
      12,
      this.matches(".figure-canvas, .explanation-figure") ? 560 : width,
      72,
    );
  });
  try {
    await import("./figure-page.tsx");
    expect(socket).not.toHaveBeenCalled();
    const { renderFigure } = window as unknown as {
      renderFigure: (figure: FigureSpec) => Promise<{ width: number; height: number }>;
    };
    const matrix: FigureSpec = {
      type: "matrix",
      panels: [
        {
          type: "grid",
          cells: [
            [1, 2],
            [3, 4],
          ],
        },
      ],
    };
    const done = vi.fn();
    const result = renderFigure(matrix).then(done);
    await Promise.resolve();
    expect(host.querySelectorAll(".mx-cell .katex")).toHaveLength(4);
    expect(done).not.toHaveBeenCalled();
    release();
    await result;
    expect(done).toHaveBeenCalledWith(expect.objectContaining({ width: 144, height: 96 }));
    width = 792;
    expect(await renderFigure(matrix)).toMatchObject({ width: 816, height: 96 });
    expect(
      await renderFigure({ type: "plot", x: [0, 2], elements: [{ type: "func", expr: "x" }] }),
    ).toMatchObject({ width: 584, height: 96 });
    expect(host.querySelector("figcaption")?.textContent).toBe("");
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(document, "fonts");
    host.remove();
  }
});
