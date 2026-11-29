import { type Point2, sampleFigureCurve } from "@vesper/core";
import { describe, expect, it } from "vitest";
import { curveAnchors, placePlotLabels, visiblePaths } from "./figure-layout.ts";

describe("讲解图的标签位置", () => {
  it("点标签贴在右上，右侧撞到线或出界时贴到左上", () => {
    const sizes = new Map([[0, { width: 42, height: 20 }]]);
    const labels = [{ id: 0, point: true, anchors: [{ at: [80, 70] as Point2 }] }];
    const area = { width: 200, height: 140 };
    expect(placePlotLabels(labels, sizes, area, [], []).get(0)).toEqual({
      left: 86,
      right: 128,
      top: 44,
      bottom: 64,
    });

    const left = { left: 32, right: 74, top: 44, bottom: 64 };
    expect(
      placePlotLabels(
        labels,
        sizes,
        area,
        [
          [
            [96, 30],
            [96, 100],
          ],
        ],
        [],
      ).get(0),
    ).toEqual(left);
    expect(placePlotLabels(labels, sizes, { ...area, width: 110 }, [], []).get(0)).toEqual(left);
  });

  it("两条曲线的标签靠近可见端点，不遮住曲线和彼此", () => {
    const frame = { left: 61, right: 435, top: 20, bottom: 253 };
    const project = ([x, y]: Point2): Point2 => [
      frame.left + ((x + 3) * (frame.right - frame.left)) / 6,
      frame.top + ((3 - y) * (frame.bottom - frame.top)) / 6,
    ];
    const curves = [(x: number) => x ** 3 - 3 * x, (x: number) => 1 / x].map((f) =>
      visiblePaths(
        sampleFigureCurve([-3, 3], (x) => [[x, f(x)]], [6, 6]).map((path) =>
          path.flatMap(([point]) => (point ? [project(point)] : [])),
        ),
        frame,
      ),
    );
    const labels = curves.map((curve, id) => ({ id, anchors: curveAnchors(curve) }));
    const sizes = new Map([
      [0, { width: 75, height: 20 }],
      [1, { width: 50, height: 24 }],
    ]);
    const axes: Point2[][] = [
      [
        [frame.left, 136.5],
        [frame.right, 136.5],
      ],
      [
        [248, frame.top],
        [248, frame.bottom],
      ],
    ];
    const paths = [...curves.flat(), ...axes];
    const positions = placePlotLabels(labels, sizes, { width: 460, height: 290 }, paths, []);
    const a = positions.get(0);
    const b = positions.get(1);
    expect(a).toBeDefined();
    expect(b).toBeDefined();
    if (!a || !b) return;
    expect(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top).toBe(
      true,
    );
    for (const [id, box] of positions) {
      expect(visiblePaths(paths, box)).toEqual([]);
      expect(
        labels[id]?.anchors.some(
          ({ at: [x, y] }) =>
            Math.hypot(
              Math.max(box.left - x, x - box.right, 0),
              Math.max(box.top - y, y - box.bottom, 0),
            ) < 15,
        ),
      ).toBe(true);
    }
  });

  it("分别计算离开画框前和重新进入画框后的端点", () => {
    const paths = visiblePaths(
      [
        [
          [10, 40],
          [30, 40],
          [50, -20],
          [70, -20],
          [90, 40],
        ],
      ],
      { left: 0, top: 0, right: 100, bottom: 80 },
    );
    expect(paths).toHaveLength(2);
    expect(paths[0]?.at(-1)?.[1]).toBeCloseTo(0);
    expect(paths[1]?.[0]?.[1]).toBeCloseTo(0);
  });
});
