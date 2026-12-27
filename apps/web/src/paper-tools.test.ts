import { expect, it, vi } from "vitest";
import {
  drawStrokes,
  erasePaper,
  exportScale,
  foldInk,
  inkBounds,
  shift,
  smallInkView,
  visibleInk,
} from "./ink.ts";
import { inkData } from "./pages/widgets/ink-pad.tsx";
import { recordPaperInk, stepPaperInk } from "./paper-ink.ts";
import { lasso, recolor, rulerSide, shapeStrokes, snap, turn } from "./paper-tools.ts";

vi.mock("./api.ts", () => ({ authHeaders: () => ({}) }));

const mark = [
  [0, 0, 0.5, 0x123456 + 2, 22, 3, 0.4],
  [50, 0, 0.5],
  [100, 0, 0.5],
];
it("局部擦保留完整首点，套索按超过六成选中，移动改色不改原笔", () => {
  const p = { x: 50, y: 0 };
  const pieces = erasePaper([mark], p, p, 10);
  expect(pieces.map((s) => s[0]?.slice(3))).toEqual([mark[0]?.slice(3), mark[0]?.slice(3)]);
  const selected = lasso(
    [mark, [[500, 100, 1]]],
    [
      { x: -1, y: -1 },
      { x: 60, y: -1 },
      { x: 60, y: 1 },
      { x: -1, y: 1 },
    ],
  );
  expect(selected).toEqual([mark]);
  const moved = shift(mark, -200, 30);
  expect(recolor(moved, 0)).toEqual([
    [-200, 30, 0.5, 0, 22, 3, 0.4],
    [-150, 30, 0.5],
    [-100, 30, 0.5],
  ]);
  expect(mark[0]).toEqual([0, 0, 0.5, 0x123456 + 2, 22, 3, 0.4]);
  expect(visibleInk([mark, moved], { x: -210, y: 20, width: 50, height: 50 })).toEqual([moved]);
});
it("图形每段间距不超过 4，默认大小和折线属性正确", () => {
  const a = { x: 0, y: 0 };
  for (const kind of ["line", "arrow", "rect", "oval", "tri", "axes"] as const) {
    const paths = shapeStrokes(kind, a, null, 1, 2);
    expect(paths).toHaveLength(kind === "axes" ? 4 : kind === "arrow" ? 2 : 1);
    expect(inkBounds(paths, 0)?.width).toBeCloseTo(180);
    for (const path of paths) {
      expect(path[0]?.slice(3)).toEqual([1, 2, 4]);
      path.slice(1).forEach(([x = 0, y = 0], i) => {
        const [u = 0, v = 0] = path[i] ?? [];
        expect(Math.hypot(x - u, y - v)).toBeLessThanOrEqual(4.00001);
      });
    }
  }
});
it("尺子按 45° 吸附，只在起笔附近贴边", () => {
  const r = { x: 10, y: 20, a: turn(Math.PI / 2 + 0.02) };
  expect(r.a).toBe(Math.PI / 2);
  expect(turn(0.1)).toBe(0.1);
  expect(rulerSide(r, { x: 50, y: 80 })).toBe(-1);
  expect(rulerSide(r, { x: 90, y: 80 })).toBe(0);
  expect(snap(r, { x: 120, y: 100 }, -1).x).toBeCloseTo(49);
  expect(snap(r, { x: 120, y: 100 }, -1).y).toBeCloseTo(100);
});
it("导出只压超过 240 的空白，重叠区间一起平移，倍率算上向上取整", () => {
  const far = shift(mark, 5000, -1000);
  const folded = foldInk([far, mark, shift(far, 80, 100), shift(mark, 340, 0)]);
  expect(folded).toEqual([
    shift(mark, 520, -1000),
    shift(mark, 0, -820),
    shift(mark, 600, -900),
    shift(mark, 340, -820),
  ]);
  expect(far[0]?.slice(0, 2)).toEqual([5000, -1000]);
  expect(exportScale({ width: 500, height: 80 })).toBe(2);
  for (const [width, height] of [
    [10000, 100],
    [4000, 4000],
    [3890, 4217],
    [10859, 12502],
    [80, 1e6],
  ] as const) {
    const z = exportScale({ width, height });
    const w = Math.ceil(width * z),
      h = Math.ceil(height * z);
    expect(Math.max(w, h)).toBeLessThanOrEqual(4096);
    expect(w * h).toBeLessThanOrEqual(12e6);
    expect(z).toBeGreaterThan(0);
  }
});
it("荧光笔整笔一次描在下层，细线平滑，图形保留折角", () => {
  const log: unknown[] = [];
  const g = {
    globalAlpha: 1,
    strokeStyle: "",
    lineWidth: 0,
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    quadraticCurveTo: vi.fn(),
    stroke() {
      log.push([this.strokeStyle, this.lineWidth, this.globalAlpha]);
    },
  };
  drawStrokes(
    g as unknown as CanvasRenderingContext2D,
    [
      [
        [0, 0, 0.4, 0, 2, 2],
        [1, 2, 0.7],
        [5, 0, 0.3],
      ],
      mark,
      [
        [0, 0, 0.4, 1, 3, 4],
        [2, 2, 0.6],
        [4, 0, 0.2],
      ],
    ],
    "黑",
    "红",
  );
  expect(log).toEqual([
    ["#123456", 22, 0.4],
    ["黑", 2, 1],
    ["红", 3, 1],
  ]);
  expect(g.quadraticCurveTo).toHaveBeenCalledTimes(2);
});
it("旧笔迹逐笔退，整组编辑一次撤销，再编辑清空重做", () => {
  const old = [mark, shift(mark, 10, 0)];
  const first = stepPaperInk(undefined, old, "undo");
  expect(first?.strokes).toEqual([mark]);
  const history = recordPaperInk(first?.history, [mark]);
  expect(history.future).toEqual([]);
  const edited = [shift(mark, 24, 24), recolor(mark, 1)];
  const undo = stepPaperInk(history, edited, "undo");
  expect(undo?.strokes).toEqual([mark]);
  expect(stepPaperInk(undo?.history, [mark], "redo")?.strokes).toBe(edited);
});

it("小手写板保留原坐标，越界的新笔迹能完整显示并能反算落笔点", () => {
  const viewport = { width: 500, height: 200 };
  expect(smallInkView([[[100, 50, 0.5]]], viewport)).toEqual({ x: 0, y: 0, scale: 1 });
  const ink = [shift(mark, -800, -200), shift(mark, 1500, 3000)];
  const v = smallInkView(ink, viewport, { width: 1400, height: 2400 });
  for (const s of ink)
    for (const [x = 0, y = 0] of s) {
      expect((x - v.x) * v.scale).toBeGreaterThan(0);
      expect((x - v.x) * v.scale).toBeLessThan(viewport.width);
      expect((y - v.y) * v.scale).toBeGreaterThan(0);
      expect((y - v.y) * v.scale).toBeLessThan(viewport.height);
    }
  expect(inkData([mark])).toEqual({ strokes: [mark], width: 100, height: 0 });
});

it("细橡皮经过宽荧光笔时仍会擦出可见缺口", () => {
  const p = { x: 50, y: 0 };
  const pieces = erasePaper([mark], p, p, 8);
  expect(pieces[0]?.at(-1)?.[0]).toBeCloseTo(31);
  expect(pieces[1]?.[0]?.[0]).toBeCloseTo(69);
});
