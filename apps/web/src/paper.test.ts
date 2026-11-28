import { afterEach, describe, expect, it, vi } from "vitest";
import {
  drawStrokes,
  erasePaper,
  fitInkScale,
  type Stroke,
  scaleInk,
  strokesToBlob,
} from "./ink.ts";
import {
  clampPaperView,
  initialPaperView,
  PAPER_HEIGHT,
  PAPER_QUESTION_WIDTH,
  PAPER_WIDTH,
  paperEraserRadius,
  paperScale,
  paperSize,
  resizePaper,
  toPaper,
  zoomPaper,
} from "./paper-geometry.ts";
import { recordPaperInk, stepPaperInk } from "./paper-ink.ts";

describe("纸面坐标", () => {
  const viewport = { width: 1120, height: 600 };
  const view = { x: -340, y: -560, zoom: 2 };

  it("将缩放和平移后的屏幕位置还原到纸上", () => {
    expect(paperScale(view, viewport)).toBe(1.6);
    expect(toPaper({ x: 300, y: 80 }, view, viewport)).toEqual({ x: 400, y: 400 });
  });

  it("在双指中点移动时保持同一纸面锚点", () => {
    const from = { x: 300, y: 80 };
    const to = { x: 370, y: 180 };
    const next = zoomPaper(view, viewport, 3, from, to);
    const actual = toPaper(to, next, viewport);
    const expected = toPaper(from, view, viewport);
    expect(actual.x).toBeCloseTo(expected.x);
    expect(actual.y).toBeCloseTo(expected.y);
  });

  it("将缩放夹在 60%–400%，缩小的纸居中且不能拖过纸边", () => {
    expect(clampPaperView({ x: 1, y: 2, zoom: 0.1 }, viewport)).toEqual({
      x: 224,
      y: 0,
      zoom: 0.6,
    });
    expect(clampPaperView({ x: -1e4, y: -1e4, zoom: 5 }, viewport)).toEqual({
      x: -3360,
      y: -7080,
      zoom: 4,
    });
    const center = { x: 400, y: 140 };
    const zoomed = zoomPaper(view, viewport, 8, center);
    expect(zoomed.zoom).toBe(4);
    expect(toPaper(center, zoomed, viewport)).toEqual(toPaper(center, view, viewport));
  });

  it("转屏时保持横向中心和纵向顶边的纸面坐标", () => {
    const portrait = { width: 700, height: 1000 };
    const rotated = resizePaper(view, viewport, portrait);
    expect(rotated.zoom).toBe(view.zoom);
    const point = toPaper({ x: portrait.width / 2, y: 0 }, rotated, portrait);
    const before = toPaper({ x: viewport.width / 2, y: 0 }, view, viewport);
    expect(point.x).toBeCloseTo(before.x);
    expect(point.y).toBeCloseTo(before.y);
    expect(resizePaper(rotated, portrait, viewport)).toEqual(view);
    expect(resizePaper(initialPaperView, viewport, portrait)).toEqual(initialPaperView);
  });

  it("横屏铺满纸宽，竖屏贴左显示题栏并能向右拖到草稿区", () => {
    expect(PAPER_WIDTH * paperScale(initialPaperView, viewport)).toBe(viewport.width);
    const portrait = { width: 700, height: 1000 };
    expect(PAPER_QUESTION_WIDTH * paperScale(initialPaperView, portrait)).toBe(portrait.width);
    const panned = clampPaperView({ ...initialPaperView, x: -1000 }, portrait);
    expect(panned.x).toBeCloseTo(-280);
    expect(toPaper({ x: portrait.width, y: 0 }, panned, portrait).x).toBeCloseTo(PAPER_WIDTH);
  });

  it("新纸宽沿用旧草稿的坐标和压感", () => {
    expect(PAPER_WIDTH).toBe(1400);
    const oldDraft = [
      [
        [40, 220, 0.5],
        [970, 2100, 0.6],
      ],
    ];
    expect(PAPER_HEIGHT).toBe(2400);
    const scale = fitInkScale({ width: 1000, height: 2400 }, paperSize);
    expect(scale).toBe(1);
    expect(scaleInk(oldDraft, scale)).toBe(oldDraft);
    expect(fitInkScale({ width: 500, height: 800 }, paperSize)).toBe(2);
    expect(fitInkScale({ ...paperSize }, paperSize)).toBe(1);
  });

  it("缩放后同一档橡皮保持屏幕半径，纸面切口相应缩放", () => {
    const base = paperEraserRadius(16, initialPaperView, viewport);
    const zoomed = paperEraserRadius(16, view, viewport);
    const center = { x: 40, y: 0 };
    const ink = [
      [
        [0, 0, 0.5],
        [100, 0, 0.5],
      ],
    ];
    expect(base).toBe(20);
    expect(zoomed).toBe(10);
    expect(zoomed * paperScale(view, viewport)).toBe(16);
    expect(erasePaper(ink, center, center, base)[0]?.at(-1)?.[0]).toBeCloseTo(20);
    expect(erasePaper(ink, center, center, zoomed)[0]?.at(-1)?.[0]).toBeCloseTo(30);
  });
});

describe("纸面笔迹", () => {
  const old: Stroke = [
    [0, 0, 0.3],
    [100, 0, 0.8],
  ];
  const red: Stroke = [
    [40, 30, 0.5, 1],
    [60, 30, 0.6, 1],
  ];
  const dot: Stroke = [[50, 10, 0.2]];

  afterEach(() => vi.unstubAllGlobals());

  it("按整条笔画擦除，能命中稀疏线段中间和单点", () => {
    const ink = [old, red, dot];
    const middle = { x: 50, y: 1 };
    const nearDot = { x: 50, y: 9 };
    const outside = { x: -8, y: 0 };
    expect(erasePaper(ink, middle, middle, 3, true)).toEqual([red, dot]);
    expect(erasePaper(ink, nearDot, nearDot, 3, true)).toEqual([old, red]);
    expect(erasePaper(ink, outside, outside, 3, true)).toBe(ink);
    expect(erasePaper(ink, outside, outside, 3)).toBe(ink);
  });

  it("局部擦掉中间，切出两段并保留笔色、粗细和插值后的压感", () => {
    const thickRed = [
      [0, 0, 0.3, 1, 1.8],
      [100, 0, 0.8],
    ];
    const middle = { x: 50, y: 0 };
    expect(erasePaper([thickRed], middle, middle, 10)).toEqual([
      [
        [0, 0, 0.3, 1, 1.8],
        [40, 0, 0.5],
      ],
      [
        [60, 0, 0.6, 1, 1.8],
        [100, 0, 0.8],
      ],
    ]);
  });

  it("局部擦掉一端或整条，单点也能擦掉", () => {
    const start = { x: 0, y: 0 };
    const end = { x: 100, y: 0 };
    expect(erasePaper([old], start, start, 20)).toEqual([[[20, 0, 0.4], old[1]]]);
    expect(erasePaper([old], end, end, 20)).toEqual([[old[0], [80, 0, 0.7]]]);
    expect(erasePaper([old, dot], start, end, 20)).toEqual([]);
  });

  it("快速划过相隔较远的采样点也会连续擦除", () => {
    const erased = erasePaper([old], { x: 50, y: -100 }, { x: 50, y: 100 }, 10);
    expect(erased).toEqual([
      [old[0], [40, 0, 0.5]],
      [[60, 0, 0.6], old[1]],
    ]);
  });

  it("一次擦除扫过多处后可以整次撤销和重做", () => {
    const before = [old, dot, red];
    const start = { x: 50, y: -10 };
    const middle = { x: 50, y: 10 };
    const first = erasePaper(before, start, middle, 5);
    const after = erasePaper(first, middle, { x: 50, y: 40 }, 5);
    expect(after).not.toEqual(first);
    const history = recordPaperInk(undefined, before);
    const undone = stepPaperInk(history, after, "undo");
    expect(undone?.strokes).toBe(before);
    expect(undone?.history.past).toEqual([]);
    expect(stepPaperInk(undone?.history, before, "redo")?.strokes).toBe(after);
  });

  it("同时绘制旧版三字段点、红笔与单点，保留压感", () => {
    const log: unknown[] = [];
    const g = {
      strokeStyle: "",
      fillStyle: "",
      lineWidth: 0,
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      arc: vi.fn(),
      stroke() {
        log.push([this.strokeStyle, this.lineWidth]);
      },
      fill() {
        log.push(this.fillStyle);
      },
    };
    const thickRed = [
      [40, 30, 0.5, 1, 1.8],
      [60, 30, 0.6],
    ];
    const thinDot = [[50, 20, 0.5, 0, 0.7]];
    drawStrokes(
      g as unknown as CanvasRenderingContext2D,
      [old, red, dot, thickRed, thinDot],
      "黑",
      "红",
    );
    expect(log).toEqual([["黑", 1.2 + 0.8 * 1.6], ["红", 2.16], "黑", ["红", 2.16 * 1.8], "黑"]);
    expect(g.arc).toHaveBeenCalledWith(50, 10, 0.6 + 0.2 * 0.8, 0, 2 * Math.PI);
    expect(g.arc).toHaveBeenCalledWith(50, 20, 0.7, 0, 2 * Math.PI);
  });

  it("裁到笔迹范围并导出旧版与单点笔迹，空页返回 null", async () => {
    const g = {
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      arc: vi.fn(),
      stroke: vi.fn(),
      fill: vi.fn(),
      fillRect: vi.fn(),
      setTransform: vi.fn(),
    };
    const png = new Blob([], { type: "image/png" });
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => g,
      toBlob: (callback: (blob: Blob) => void) => callback(png),
    };
    vi.stubGlobal("document", { createElement: () => canvas });
    await expect(strokesToBlob([])).resolves.toBeNull();
    await expect(strokesToBlob([old, dot])).resolves.toBe(png);
    expect(canvas).toMatchObject({ width: 264, height: 84 });
    expect(g.setTransform).toHaveBeenLastCalledWith(2, 0, 0, 2, 32, 32);
    await expect(strokesToBlob([[[50, 10, 0.5, 1, 1.8]]])).resolves.toBe(png);
    expect(canvas).toMatchObject({ width: 64, height: 64 });
    expect(g.arc).toHaveBeenLastCalledWith(50, 10, 1.8, 0, 2 * Math.PI);
  });
});
