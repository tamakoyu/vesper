import { afterEach, describe, expect, it, vi } from "vitest";
import { drawStrokes, erasePaperAt, type Stroke, strokesToBlob } from "./ink.ts";
import {
  clampPaperView,
  initialPaperView,
  paperScale,
  resizePaper,
  toPaper,
  zoomPaper,
} from "./paper-geometry.ts";

describe("纸面坐标", () => {
  const viewport = { width: 800, height: 600 };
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
      x: 160,
      y: 0,
      zoom: 0.6,
    });
    expect(clampPaperView({ x: -1e4, y: -1e4, zoom: 5 }, viewport)).toEqual({
      x: -2400,
      y: -7080,
      zoom: 4,
    });
    const center = { x: 400, y: 140 };
    const zoomed = zoomPaper(view, viewport, 8, center);
    expect(zoomed.zoom).toBe(4);
    expect(toPaper(center, zoomed, viewport)).toEqual(toPaper(center, view, viewport));
  });

  it("转屏时保持横向中心和纵向顶边的纸面坐标", () => {
    const landscape = { width: 1200, height: 480 };
    const rotated = resizePaper(view, viewport, landscape);
    expect(rotated.zoom).toBe(view.zoom);
    const point = toPaper({ x: 600, y: 0 }, rotated, landscape);
    const before = toPaper({ x: 400, y: 0 }, view, viewport);
    expect(point.x).toBeCloseTo(before.x);
    expect(point.y).toBeCloseTo(before.y);
    expect(resizePaper(rotated, landscape, viewport)).toEqual(view);
    expect(resizePaper(initialPaperView, viewport, landscape)).toEqual(initialPaperView);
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
    expect(erasePaperAt(ink, 50, 1, 3)).toEqual([red, dot]);
    expect(erasePaperAt(ink, 50, 9, 3)).toEqual([old, red]);
    expect(erasePaperAt(ink, -8, 0, 3)).toBe(ink);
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
    drawStrokes(g as unknown as CanvasRenderingContext2D, [old, red, dot], "黑", "红");
    expect(log).toEqual([["黑", 1.2 + 0.8 * 1.6], ["红", 2.16], "黑"]);
    expect(g.arc).toHaveBeenCalledWith(50, 10, 0.6 + 0.2 * 0.8, 0, 2 * Math.PI);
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
    await expect(strokesToBlob([dot])).resolves.toBe(png);
    expect(canvas).toMatchObject({ width: 64, height: 64 });
  });
});
