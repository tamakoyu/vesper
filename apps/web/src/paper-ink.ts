import type { PaperInk } from "@vesper/server";
import type { Stroke } from "./ink.ts";

export function fromPaperInk({ strokes, redStrokes }: PaperInk): Stroke[] {
  const red = new Set(redStrokes);
  return strokes.map((stroke, index) =>
    red.has(index) ? stroke.map(([x, y, p]) => [x ?? 0, y ?? 0, p ?? 0.5, 1]) : stroke,
  );
}

export function toPaperInk(strokes: Stroke[]) {
  return {
    strokes: strokes.map((stroke) => stroke.map((point) => point.slice(0, 3))),
    redStrokes: strokes.flatMap((stroke, index) => (stroke[0]?.[3] === 1 ? [index] : [])),
  };
}
