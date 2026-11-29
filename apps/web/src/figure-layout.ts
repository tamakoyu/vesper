import type { Point2 } from "@vesper/core";

export type Rect = { left: number; top: number; right: number; bottom: number };
export type Size = { width: number; height: number };
type Line = [Point2, Point2];
type Anchor = { at: Point2; outward?: Point2 };
export type PlotLabel = { id: number; anchors: Anchor[]; point?: boolean };

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

/** 裁到绘图区，保留穿出边框的交点作为可见曲线的端点。 */
function clipLine([a, b]: Line, box: Rect): Line | undefined {
  let start = 0;
  let end = 1;
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  for (const [p, q] of [
    [-dx, a[0] - box.left],
    [dx, box.right - a[0]],
    [-dy, a[1] - box.top],
    [dy, box.bottom - a[1]],
  ] as const) {
    if (p < 0) start = Math.max(start, q / p);
    else if (p > 0) end = Math.min(end, q / p);
    else if (q < 0) return;
    if (start > end) return;
  }
  const at = (t: number): Point2 => (t === 0 ? a : t === 1 ? b : [a[0] + dx * t, a[1] + dy * t]);
  return [at(start), at(end)];
}

export function visiblePaths(paths: Point2[][], frame: Rect): Point2[][] {
  const visible: Point2[][] = [];
  for (const path of paths) {
    let run: Point2[] | undefined;
    for (const [i, a] of path.entries()) {
      const b = path[i + 1];
      if (!b) break;
      const line = clipLine([a, b], frame);
      if (!line) {
        run = undefined;
        continue;
      }
      const [from, to] = line;
      // 原采样点仍在框内才续接。离开再进入时保留两段。
      if (run && from === a) run.push(to);
      else {
        run = [from, to];
        visible.push(run);
      }
      if (to !== b) run = undefined;
    }
  }
  return visible;
}

export function curveAnchors(paths: Point2[][]): Anchor[] {
  const anchors: Anchor[] = [];
  for (const path of paths) {
    for (const [at, neighbors] of [
      [path[0], path.slice(1, 4)],
      [path.at(-1), path.slice(-4, -1).reverse()],
    ] as const) {
      if (!at) continue;
      const next = neighbors.findLast((p) => p[0] !== at[0] || p[1] !== at[1]);
      if (next) anchors.push({ at, outward: [at[0] - next[0], at[1] - next[1]] });
    }
  }
  anchors.sort((a, b) => b.at[0] - a.at[0]);
  return anchors.length <= 8 ? anchors : [...anchors.slice(0, 6), ...anchors.slice(-2)];
}

const directions: Point2[] = [
  [1, -1],
  [-1, -1],
  [1, 1],
  [-1, 1],
  [1, 0],
  [-1, 0],
  [0, -1],
  [0, 1],
];
const overlap = (a: Rect, b: Rect) =>
  a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

function boxAt(left: number, top: number, size: Size): Rect {
  return { left, top, right: left + size.width, bottom: top + size.height };
}

export function labelBox(x: number, y: number, size: Size, area: Size) {
  return boxAt(
    clamp(x, 2, area.width - size.width - 2),
    clamp(y, 2, area.height - size.height - 2),
    size,
  );
}

/** 在锚点附近逐个试方位，优先使用离它最近、避开线和已有标注的位置。 */
export function placePlotLabels(
  labels: PlotLabel[],
  sizes: ReadonlyMap<number, Size>,
  area: Size,
  paths: Point2[][],
  occupied: Rect[],
): Map<number, Rect> {
  const segments: Line[] = paths.flatMap((path) =>
    path.flatMap((p, i): Line[] => {
      const next = path[i + 1];
      return next ? [[p, next]] : [];
    }),
  );
  const boxes = [...occupied];
  const placed = new Map<number, Rect>();
  const ordered = [...labels].sort((a, b) => Number(!!b.point) - Number(!!a.point));
  for (const label of ordered) {
    const size = sizes.get(label.id);
    if (!size) continue;
    const anchors = label.anchors.map(({ at, outward }) => {
      const facing = ([dx, dy]: Point2) =>
        outward ? (dx * outward[0] + dy * outward[1]) / Math.hypot(dx, dy) : 0;
      return {
        at,
        sides: outward ? [...directions].sort((a, b) => facing(b) - facing(a)) : directions,
      };
    });
    let best: Rect | undefined;
    let bestScore = Infinity;
    search: for (const gap of label.point ? [6, 12, 18] : [6, 13, 22, 34]) {
      for (const {
        at: [x, y],
        sides,
      } of anchors) {
        for (const [dx, dy] of sides) {
          const ideal = boxAt(
            x + (dx > 0 ? gap : dx < 0 ? -gap - size.width : -size.width / 2),
            y + (dy > 0 ? gap : dy < 0 ? -gap - size.height : -size.height / 2),
            size,
          );
          const box = labelBox(ideal.left, ideal.top, size, area);
          const margin = {
            left: box.left - 2,
            top: box.top - 2,
            right: box.right + 2,
            bottom: box.bottom + 2,
          };
          const score =
            Math.abs(ideal.left - box.left) +
            Math.abs(ideal.top - box.top) +
            (boxes.some((other) => overlap(margin, other)) ? 40 : 0) +
            (segments.some((segment) => clipLine(segment, margin)) ? 25 : 0);
          if (score < bestScore) {
            best = box;
            bestScore = score;
          }
          if (!score) break search;
        }
      }
    }
    if (best) {
      boxes.push(best);
      placed.set(label.id, best);
    }
  }
  return placed;
}
