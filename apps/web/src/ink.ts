import { PAPER_QUESTION_WIDTH, type Point, paperSize } from "./paper-geometry.ts";

/** 手写笔迹：[x, y, 压感, 可选红笔标记, 可选粗细倍率]。颜色和粗细取首点。 */
export type Stroke = number[][];
export type InkSize = { width: number; height: number };
export const PEN_WIDTHS = [0.7, 1, 1.8] as const;
export type PenWidth = (typeof PEN_WIDTHS)[number];

const lineWidth = (pressure = 0.5, width = 1) => (1.2 + pressure * 1.6) * width;

export function fitInkScale(from: InkSize, to: InkSize) {
  if (!(from.width > 0 && from.height > 0)) return 1;
  // 练习已有尺寸的草稿仍按原题栏宽度对齐到纸上的题目。新尺寸可用整张纸。
  const legacyDraft =
    to === paperSize && (from.width !== paperSize.width || from.height !== paperSize.height);
  const width = legacyDraft ? PAPER_QUESTION_WIDTH : to.width;
  return Math.min(width / from.width, to.height / from.height);
}

export function scaleInk(strokes: Stroke[], factor: number): Stroke[] {
  if (factor === 1) return strokes;
  return strokes.map((stroke) =>
    stroke.map(([x, y, ...attributes]) => [
      (x as number) * factor,
      (y as number) * factor,
      ...attributes,
    ]),
  );
}

export function drawStrokes(
  g: CanvasRenderingContext2D,
  strokes: readonly Stroke[],
  pen: string,
  red: string,
) {
  g.lineCap = "round";
  g.lineJoin = "round";
  for (const s of strokes) {
    g.strokeStyle = s[0]?.[3] === 1 ? red : pen;
    const width = s[0]?.[4];
    const dot = s.length === 1 ? s[0] : undefined;
    if (dot) {
      g.fillStyle = g.strokeStyle;
      g.beginPath();
      g.arc(dot[0] as number, dot[1] as number, lineWidth(dot[2], width) / 2, 0, Math.PI * 2);
      g.fill();
    }
    for (let i = 1; i < s.length; i++) {
      const a = s[i - 1] as number[];
      const b = s[i] as number[];
      g.lineWidth = lineWidth(b[2], width);
      g.beginPath();
      g.moveTo(a[0] as number, a[1] as number);
      g.lineTo(b[0] as number, b[1] as number);
      g.stroke();
    }
  }
}

/** 笔迹范围留边，包含单点和笔尖宽度。 */
export function inkBounds(strokes: readonly Stroke[], pad = 16) {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const stroke of strokes) {
    for (const [x, y] of stroke) {
      left = Math.min(left, x as number);
      top = Math.min(top, y as number);
      right = Math.max(right, x as number);
      bottom = Math.max(bottom, y as number);
    }
  }
  if (!Number.isFinite(left)) return null;
  return {
    x: left - pad,
    y: top - pad,
    width: right - left + pad * 2,
    height: bottom - top + pad * 2,
  };
}

/** 笔迹 → 白底 PNG（裁到写过的范围，留点边）；没写东西返回 null */
export function strokesToBlob(strokes: readonly Stroke[]): Promise<Blob | null> {
  const bounds = inkBounds(strokes);
  if (!bounds) return Promise.resolve(null);
  const scale = 2;
  const c = document.createElement("canvas");
  c.width = Math.ceil(bounds.width * scale);
  c.height = Math.ceil(bounds.height * scale);
  const g = c.getContext("2d") as CanvasRenderingContext2D;
  // theme-ok: 交给模型判分的图永远白底黑字（红笔保留红色），不随主题
  g.fillStyle = "#fff";
  g.fillRect(0, 0, c.width, c.height);
  g.setTransform(scale, 0, 0, scale, -bounds.x * scale, -bounds.y * scale);
  drawStrokes(g, strokes, "#111", "#b91c1c"); // theme-ok: 判分图固定黑笔红笔
  return new Promise((ok, no) =>
    c.toBlob((b) => (b ? ok(b) : no(new Error("手写转换失败"))), "image/png"),
  );
}

/** 橡皮：去掉经过这个点附近的整笔 */
export const eraseAt = (strokes: readonly Stroke[], x: number, y: number, r = 10) =>
  strokes.filter((s) => !s.some((p) => Math.hypot((p[0] as number) - x, (p[1] as number) - y) < r));

type Interval = [number, number];

function intersect([a, b]: Interval, [c, d]: Interval): Interval | null {
  const start = Math.max(a, c);
  const end = Math.min(b, d);
  return start <= end ? [start, end] : null;
}

function within(start: number, delta: number, min: number, max: number): Interval | null {
  if (!delta) return start >= min && start <= max ? [0, 1] : null;
  const a = (min - start) / delta;
  const b = (max - start) / delta;
  return intersect([Math.min(a, b), Math.max(a, b)], [0, 1]);
}

function insideDisk(
  x: number,
  y: number,
  dx: number,
  dy: number,
  length2: number,
  radius2: number,
): Interval | null {
  if (!length2) return x * x + y * y <= radius2 ? [0, 1] : null;
  const distance2 = (x * dy - y * dx) ** 2 / length2;
  if (distance2 > radius2) return null;
  const middle = -(x * dx + y * dy) / length2;
  const half = Math.sqrt((radius2 - distance2) / length2);
  return intersect([middle - half, middle + half], [0, 1]);
}

/** 橡皮两次采样之间扫过两端为圆形的长条，求笔画线段落在其中的参数区间。 */
function eraserClip(from: Point, to: Point, radius: number) {
  const sx = to.x - from.x;
  const sy = to.y - from.y;
  const length = Math.hypot(sx, sy);
  const ux = length ? sx / length : 0;
  const uy = length ? sy / length : 0;
  const left = Math.min(from.x, to.x) - radius;
  const right = Math.max(from.x, to.x) + radius;
  const top = Math.min(from.y, to.y) - radius;
  const bottom = Math.max(from.y, to.y) + radius;
  const radius2 = radius * radius;
  return (a: number[], b: number[]): Interval | null => {
    const [ax, ay] = a as [number, number];
    const [bx, by] = b as [number, number];
    if (
      (ax < left && bx < left) ||
      (ax > right && bx > right) ||
      (ay < top && by < top) ||
      (ay > bottom && by > bottom)
    )
      return null;

    const x = ax - from.x;
    const y = ay - from.y;
    const dx = bx - ax;
    const dy = by - ay;
    const length2 = dx * dx + dy * dy;
    const first = insideDisk(x, y, dx, dy, length2, radius2);
    if (!length) return first;

    const along = within(x * ux + y * uy, dx * ux + dy * uy, 0, length);
    const across = within(y * ux - x * uy, dy * ux - dx * uy, -radius, radius);
    const middle = along && across && intersect(along, across);
    const last = insideDisk(x - sx, y - sy, dx, dy, length2, radius2);
    let interval = first;
    for (const part of [middle, last]) {
      if (part) {
        interval = interval
          ? [Math.min(interval[0], part[0]), Math.max(interval[1], part[1])]
          : part;
      }
    }
    return interval;
  };
}

function cutPoint(a: number[], b: number[], t: number) {
  const [x, y, pressure = 0.5] = a as [number, number, number?];
  const [endX, endY, endPressure = 0.5] = b as [number, number, number?];
  return [
    x + (endX - x) * t,
    y + (endY - y) * t,
    Math.round((pressure + (endPressure - pressure) * t) * 100) / 100,
  ];
}

/** 切出橡皮未经过的片段。未命中的笔画沿用原对象。 */
export function erasePaper(
  strokes: Stroke[],
  from: Point,
  to: Point,
  radius: number,
  whole = false,
): Stroke[] {
  const clip = eraserClip(from, to, radius);
  let changed = false;
  const next = strokes.flatMap((stroke) => {
    const first = stroke[0];
    if (!first) return [stroke];
    if (whole || stroke.length === 1) {
      if (!stroke.some((b, i) => clip(stroke[i - 1] ?? b, b))) return [stroke];
      changed = true;
      return [];
    }

    let keptStart = 0;
    let startPoint: number[] | undefined;
    const pieces: Stroke[] = [];
    const save = (endIndex: number, endPoint?: number[]) => {
      const piece = stroke.slice(keptStart, endIndex);
      if (startPoint) piece.unshift(startPoint);
      if (endPoint) piece.push(endPoint);
      if (piece.length < 2) return;
      const start = piece[0] as number[];
      // 片段有自己的首点，原笔画和撤销快照仍共用原数据。
      piece[0] = [...start.slice(0, 3), ...first.slice(3)];
      pieces.push(piece);
    };
    for (let i = 1; i < stroke.length; i++) {
      const a = stroke[i - 1] as number[];
      const b = stroke[i] as number[];
      const erased = clip(a, b);
      if (!erased || erased[0] === erased[1]) continue;
      const [start, end] = erased;
      save(i, start > 0 ? cutPoint(a, b, start) : undefined);
      keptStart = i;
      startPoint = end < 1 ? cutPoint(a, b, end) : undefined;
    }
    if (!keptStart) return [stroke];
    changed = true;
    save(stroke.length);
    return pieces;
  });
  return changed ? next : strokes;
}
