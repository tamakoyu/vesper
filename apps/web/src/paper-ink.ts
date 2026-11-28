import type { PaperInk } from "@vesper/server";
import { PEN_WIDTHS, type PenWidth, type Stroke } from "./ink.ts";

// 会话接口要求每点恰好三个数值。首点压感的 2–3、4–5、6–7 分别携带三档粗细，
// 其余点和旧笔迹仍用 0–1 的压感。红笔继续走现有的 redStrokes。
const widthBandStart = 2;

export function fromPaperInk({ strokes, redStrokes }: PaperInk): Stroke[] {
  const red = new Set(redStrokes);
  return strokes.map((stroke, index) => {
    const first = stroke[0];
    if (!first) return stroke;
    const [x = 0, y = 0, packed = 0.5] = first;
    const band = Math.floor(packed / widthBandStart);
    const pressure = packed - band * widthBandStart;
    const width = pressure <= 1 ? PEN_WIDTHS[band - 1] : undefined;
    const isRed = red.has(index);
    if (width) {
      return [[x, y, Math.round(pressure * 100) / 100, Number(isRed), width], ...stroke.slice(1)];
    }
    return isRed ? stroke.map(([px = 0, py = 0, p = 0.5]) => [px, py, p, 1]) : stroke;
  });
}

export function toPaperInk(strokes: Stroke[]) {
  return {
    strokes: strokes.map((stroke) => {
      const points = stroke.map((point) => point.slice(0, 3));
      const first = points[0];
      const band = PEN_WIDTHS.indexOf(stroke[0]?.[4] as PenWidth) + 1;
      if (first && band) first[2] = band * widthBandStart + (first[2] ?? 0.5);
      return points;
    }),
    redStrokes: strokes.flatMap((stroke, index) => (stroke[0]?.[3] === 1 ? [index] : [])),
  };
}

export interface PaperHistory {
  past: Stroke[][];
  future: Stroke[][];
}

export function recordPaperInk(history: PaperHistory | undefined, before: Stroke[]): PaperHistory {
  return { past: [...(history?.past ?? []), before], future: [] };
}

export function stepPaperInk(
  history: PaperHistory | undefined,
  current: Stroke[],
  direction: "undo" | "redo",
): { strokes: Stroke[]; history: PaperHistory } | undefined {
  const { past = [], future = [] } = history ?? {};
  if (direction === "undo") {
    const target = past.at(-1);
    if (!target && !current.length) return;
    return {
      strokes: target ?? current.slice(0, -1),
      history: { past: past.slice(0, -1), future: [...future, current] },
    };
  }
  const target = future.at(-1);
  if (target) {
    return {
      strokes: target,
      history: { past: [...past, current], future: future.slice(0, -1) },
    };
  }
}
