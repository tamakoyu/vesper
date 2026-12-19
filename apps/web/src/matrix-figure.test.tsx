// @vitest-environment jsdom
import { type MatrixSpec, validateFigure } from "@vesper/core";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { Figure } from "./figure.tsx";
import { Lightbox } from "./lightbox.tsx";
import { matrixLines } from "./matrix-figure.tsx";

vi.mock("./api.ts", () => ({}));
let root: Root;
afterEach(() => {
  root?.unmount();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// jsdom 不排版。按样板给出实测框的输入，另测不等宽列和高行。
function show(...panels: MatrixSpec["panels"]) {
  const figure = validateFigure({ type: "matrix", panels });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  vi.stubGlobal("requestAnimationFrame", (fn: () => void) => fn());
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    const cell = this.matches(".mx-cell");
    const grid = cell ? this.parentElement : this;
    const seq = grid?.matches(".mx-sequence");
    const cols = Number(grid?.style.gridTemplateColumns.match(/\d+/)?.[0]);
    const all = Array.from(grid?.querySelectorAll(".mx-cell") ?? []);
    const i = all.indexOf(this);
    return cell
      ? new DOMRect(
          10 + (i % cols) * (seq ? 80 : 44),
          20 + (seq ? 46 : 36 * Math.floor(i / cols)),
          seq ? 60 : 44,
          36,
        )
      : new DOMRect(10, 20, seq ? 220 : cols * 44, seq ? 92 : (36 * all.length) / cols);
  });
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  flushSync(() =>
    root.render(
      <>
        <Figure figure={figure} caption="读图" />
        <Lightbox />
      </>,
    ),
  );
  expect(host.querySelector(".katex-error")).toBeNull();
  return host;
}
const tex = (el: Element, selector: string) =>
  Array.from(el.querySelectorAll(`${selector} annotation`), (e) => e.textContent);
const paths = (el: Element) =>
  Array.from(el.querySelectorAll(".mx-content svg > path"), (p) => p.getAttribute("d")).filter(
    Boolean,
  );

it("样板一，负数和两条对角线，放大图沿用图注与连线", () => {
  const cells = [
    [2, -3],
    [5, 4],
  ];
  const host = show(
    {
      type: "grid",
      frame: "det",
      cells,
      focus: [
        [1, 1],
        [2, 2],
      ],
      path: [
        [1, 1],
        [2, 2],
      ],
      caption: "左上乘右下　$2\\times4=8$",
    },
    {
      type: "grid",
      frame: "det",
      cells,
      focus: [
        [1, 2],
        [2, 1],
      ],
      path: [
        [1, 2],
        [2, 1],
      ],
      caption: "右上乘左下　$(-3)\\times5=-15$",
    },
  );
  expect(host.querySelectorAll(".mx-det")).toHaveLength(2);
  expect(tex(host, ".mx-on")).toEqual(["2", "4", "-3", "5"]);
  expect(paths(host)).toEqual(["M22 18L66 54", "M66 18L22 54"]);
  expect(tex(host, ".mx-caption")).toEqual(["2\\times4=8", "(-3)\\times5=-15"]);
  const zoom = host.querySelector<HTMLButtonElement>(".mx-zoom");
  flushSync(() => zoom?.click());
  const dialog = host.querySelector('[role="dialog"]');
  expect(dialog?.querySelectorAll(".mx-large .mx-grid")).toHaveLength(2);
  expect(dialog && paths(dialog)).toHaveLength(2);
  expect(dialog && tex(dialog, ".mx-caption")).toContain("(-3)\\times5=-15");
  flushSync(() => host.querySelector<HTMLButtonElement>("[data-first]")?.click());
  expect(host.querySelector('[role="dialog"]')).toBeNull();
  expect(document.activeElement).toBe(zoom);
});

it("样板二，取列号 2、3、1，共用右端点的两条逆序弧", () => {
  const cells = [1, 2, 3].map((r) => [1, 2, 3].map((c) => `a_{${r}${c}}`));
  const host = show(
    {
      type: "grid",
      frame: "det",
      cells,
      focus: [
        [1, 2],
        [2, 3],
        [3, 1],
      ],
      caption: "每行取一个，列号依次是 $2,3,1$",
    },
    {
      type: "sequence",
      numbers: [2, 3, 1],
      arcs: [
        [1, 3],
        [2, 3],
      ],
      caption: "$2$ 和 $1$、$3$ 和 $1$，共 $2$ 个逆序",
    },
  );
  expect(tex(host, ".mx-on")).toEqual(["a_{12}", "a_{23}", "a_{31}"]);
  expect(tex(host, ".mx-sequence")).toEqual(["2", "3", "1"]);
  expect(paths(host)).toEqual(["M30 46C60 -2 160 -2 190 46M110 46C130 18 170 18 186 46"]);
  expect(host.querySelector(".mx-sequence")?.getAttribute("aria-label")).toContain(
    "第 2 和第 3 个数",
  );
});

it("样板三，沿首列展开，两幅各保留四格并写出余子式", () => {
  const cells = [
    [0, -2, 3],
    [1, 2, 4],
    [5, 6, 7],
  ];
  const host = show(
    {
      type: "grid",
      frame: "det",
      cells,
      focus: [[2, 1]],
      cutRow: 2,
      cutCol: 1,
      caption:
        "选 $1$，划去第 2 行、第 1 列\n\n$M_{21}=\\begin{vmatrix}-2&3\\\\6&7\\end{vmatrix}=-32$",
    },
    {
      type: "grid",
      frame: "det",
      cells,
      focus: [[3, 1]],
      cutRow: 3,
      cutCol: 1,
      caption:
        "选 $5$，划去第 3 行、第 1 列\n\n$M_{31}=\\begin{vmatrix}-2&3\\\\2&4\\end{vmatrix}=-14$",
    },
  );
  expect(tex(host, ".mx-on")).toEqual(["1", "5"]);
  expect(tex(host, ".mx-keep")).toEqual(["-2", "3", "6", "7", "-2", "3", "2", "4"]);
  expect(paths(host)).toEqual(["M4 54H128M22 3V105", "M4 90H128M22 3V105"]);
  expect(tex(host, ".mx-caption")).toEqual([
    "1",
    expect.stringContaining("=-32"),
    "5",
    expect.stringContaining("=-14"),
  ]);
});

it("分式、负数、省略号和行变换，路径按实际尺寸取中心，分块线走格子边界", () => {
  const cells = [
    ["\\frac{1}{20}", "\\cdots"],
    ["-2", "a_{11}"],
  ];
  const host = show(
    { type: "grid", cells, arrow: "$r_2-2r_1$" },
    { type: "grid", cells, frame: "paren", cutRow: 1 },
  );
  expect(tex(host, ".mx-bracket")).toEqual(cells.flat());
  expect(tex(host, ".mx-arrow")).toEqual(["r_2-2r_1"]);
  expect(tex(host, ".mx-paren .mx-keep")).toEqual(["-2", "a_{11}"]);
  const rect = (x: number, y: number, w: number, h: number) => new DOMRect(10 + x, 20 + y, w, h);
  expect(
    matrixLines(
      {
        type: "grid",
        cells,
        path: [
          [1, 2],
          [2, 1],
        ],
        cutRow: 2,
        cutCol: 1,
        splitCols: [1],
        splitRows: [1],
      },
      rect(0, 0, 120, 90),
      [rect(0, 0, 70, 54), rect(70, 0, 50, 54), rect(0, 54, 70, 36), rect(70, 54, 50, 36)],
    ).d,
  ).toBe("M4 72H116M35 3V87M95 27L35 72M0 54H120M70 0V90");
});

it("同一对位置的多条弧高度不同，零逆序也可单列数串", () => {
  const numbers = [2, 1];
  const host = show(
    {
      type: "sequence",
      numbers,
      arcs: [
        [1, 2],
        [1, 2],
      ],
    },
    { type: "sequence", numbers: [1, 2], arcs: [] },
  );
  const [path] = paths(host);
  expect(paths(host)).toHaveLength(1);
  expect(new Set(path?.split("M").filter(Boolean)).size).toBe(2);
  expect(host.querySelectorAll(".mx-sequence")[1]?.getAttribute("aria-label")).toBe("数列 1、2");
});
