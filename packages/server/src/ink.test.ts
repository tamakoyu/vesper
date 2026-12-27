import { expect, it } from "vitest";
import { validInk, validStrokes } from "./ink.ts";

it("首点允许 3–7 个有限数，后续严格三字段，限制笔数和总点数", () => {
  for (let n = 3; n <= 7; n++)
    expect(
      validInk({ width: 1400, height: 2400, strokes: [[Array(n).fill(-1), [1, 2, 0.7]]] }),
    ).toBe(true);
  for (const bad of [
    [],
    [1, 2],
    [1, 2, 3, 4, 5, 6, 7, 8],
    [0, 0, 0, Infinity],
    [1, 2, NaN],
    [1, 2, "3"],
  ])
    expect(validStrokes([[bad]])).toBe(false);
  expect(
    validStrokes([
      [
        [1, 2, 3],
        [4, 5, 6, 1],
      ],
    ]),
  ).toBe(false);
  const point = [1, 2, 0.5];
  expect(validStrokes(Array(10001).fill([point]))).toBe(false);
  expect(validStrokes([Array(200001).fill(point)])).toBe(false);
  expect(validStrokes(Array(10000).fill(Array(20).fill(point)))).toBe(true);
});
