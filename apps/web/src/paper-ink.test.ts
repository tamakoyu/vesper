import { describe, expect, it } from "vitest";
import { fitInkScale, inkBounds, scaleInk } from "./ink.ts";
import { fromPaperInk, toPaperInk } from "./paper-ink.ts";

describe("会话纸面的笔迹", () => {
  it("裁掉纸面空白，包含红笔、普通笔和单点所占的范围", () => {
    expect(inkBounds([[], [[830, 2200, 0.5]]])).toEqual({
      x: 814,
      y: 2184,
      width: 32,
      height: 32,
    });
    expect(
      inkBounds([
        [
          [300, 820, 0.5, 1],
          [480, 900, 0.8],
        ],
        [[550, 920, 0.5]],
      ]),
    ).toEqual({
      x: 284,
      y: 804,
      width: 282,
      height: 132,
    });
    expect(inkBounds([[]])).toBeNull();
  });

  it("旧红笔下次发送时直接带在首点", () => {
    const ink = {
      width: 1000,
      height: 2400,
      strokes: [[[100, 750, 0.3]], [[120, 760, 0.8]]],
      redStrokes: [1],
    };
    const strokes = fromPaperInk(ink);
    expect(strokes).toEqual([[[100, 750, 0.3]], [[120, 760, 0.8, 1]]]);
    expect(toPaperInk(strokes)).toEqual({ strokes, redStrokes: [] });
  });

  it("旧三档打包精确解码，再以首点属性传输", () => {
    const strokes = [
      [
        [1035, 15, 0, 0, 0.7],
        [1150, 45, 0.6],
      ],
      [[40, 60, 0.51, 0, 1]],
      [
        [1180, 220, 1, 1, 1.8],
        [1375, 255, 0.28],
      ],
      [[80, 85, 0.2]],
    ];
    const packet = {
      strokes: [
        [
          [1035, 15, 2],
          [1150, 45, 0.6],
        ],
        [[40, 60, 4.51]],
        [
          [1180, 220, 7],
          [1375, 255, 0.28],
        ],
        [[80, 85, 0.2]],
      ],
      redStrokes: [2],
    };
    expect(toPaperInk(strokes)).toEqual({ strokes, redStrokes: [] });
    expect(fromPaperInk({ width: 1000, height: 2400, ...packet })).toEqual(strokes);
  });

  it("只在显示时缩放旧练习笔迹，转回存储尺寸时保留坐标、压感和颜色", () => {
    const scale = fitInkScale({ width: 500, height: 800 }, { width: 1000, height: 2400 });
    const original = [[[200, 300, 0.6, 1, 1.8]]];
    expect(scaleInk(original, scale)).toEqual([[[400, 600, 0.6, 1, 1.8]]]);
    expect(scaleInk(scaleInk(original, scale), 1 / scale)).toEqual(original);
  });
});

it("新首点属性直接往返，非首点截断，不误拆有属性的压感", () => {
  const strokes = [
    [
      [-50, 2, 0.5, 0x345678 + 2, 22, 3, 0.4],
      [0, 2, 0.6],
    ],
    [[2, 3, 2, 1, 1.8]],
  ];
  const packet = JSON.parse(JSON.stringify(toPaperInk(strokes)));
  expect(packet).toEqual({ strokes, redStrokes: [] });
  expect(fromPaperInk({ ...packet, width: 1400, height: 2400 })).toEqual(strokes);
  expect(
    toPaperInk([
      [
        [2, 3, 0.4, 1],
        [3, 4, 0.5, 1],
      ],
    ]).strokes,
  ).toEqual([
    [
      [2, 3, 0.4, 1],
      [3, 4, 0.5],
    ],
  ]);
});

it("旧练习尺寸往返时新线宽随坐标一起换算，旧倍率不变", () => {
  const strokes = [[[2, 3, 0.5, 1, 1.8]], [[2, 3, 0.5, 0, 22, 3, 0.6]]];
  expect(scaleInk(strokes, 2)).toEqual([[[4, 6, 0.5, 1, 1.8]], [[4, 6, 0.5, 0, 44, 3, 0.6]]]);
  expect(scaleInk(scaleInk(strokes, 2), 0.5)).toEqual(strokes);
});
