import { PAPER_QUESTION_WIDTH, type Point, paperSize } from "./paper-geometry.ts";

/** 手写笔迹：[x, y, 压感, 颜色, 粗细, 工具, 不透明度]。后四项只取首点。 */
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
    stroke.map(([x = 0, y = 0, ...attrs], i) => {
      // 旧粗细是倍率，新粗细才是纸坐标的长度。
      if (!i && attrs[3] && attrs[2] !== undefined) attrs[2] *= factor;
      return [x * factor, y * factor, ...attrs];
    }),
  );
}

export function inkColor(code: number | undefined, pen: string, red: string) {
  if (code === 1) return red;
  if (code !== undefined && Number.isInteger(code) && code >= 2 && code <= 0xffffff + 2)
    return `#${(code - 2).toString(16).padStart(6, "0")}`;
  return pen;
}

type Sample = [number, number, number];
function drawStroke(g: CanvasRenderingContext2D, s: Stroke, pen: string, red: string) {
  const first = s[0];
  if (!first) return;
  const [x = 0, y = 0, p = 0.5, color, width = 1, tool, opacity = 0.4] = first;
  g.strokeStyle = inkColor(color, pen, red);
  const fixed = tool === 2 || tool === 3 || tool === 4;
  const size = (pressure: number) =>
    fixed ? width : tool === 1 ? width * (0.45 + pressure * 1.1) : lineWidth(pressure, width);
  if (tool === 3) g.globalAlpha = opacity;
  if (s.length === 1) {
    g.fillStyle = g.strokeStyle;
    g.beginPath();
    g.arc(x, y, Math.max(0, size(p) / 2), 0, Math.PI * 2);
    g.fill();
  } else if (fixed) {
    // 荧光笔只描一次，自交处不会叠深。
    g.lineWidth = width;
    g.beginPath();
    g.moveTo(x, y);
    for (let i = 1; i < s.length; i++) {
      const [u, v] = s[i] as Sample;
      const next = s[i + 1] as Sample | undefined;
      if (tool === 4 || !next) g.lineTo(u, v);
      else g.quadraticCurveTo(u, v, (u + next[0]) / 2, (v + next[1]) / 2);
    }
    g.stroke();
  } else {
    let px = x,
      py = y,
      pressure = p;
    for (let i = 1; i < s.length; i++) {
      const [u, v, q = 0.5] = s[i] as Sample;
      const next = s[i + 1] as Sample | undefined;
      g.beginPath();
      g.moveTo(px, py);
      if (tool === 1) {
        pressure += (q - pressure) * 0.4;
        px = next ? (u + next[0]) / 2 : u;
        py = next ? (v + next[1]) / 2 : v;
        g.quadraticCurveTo(u, v, px, py);
      } else {
        // 老笔迹逐段用终点压感，既不插值也不平滑。
        pressure = q;
        px = u;
        py = v;
        g.lineTo(u, v);
      }
      g.lineWidth = size(pressure);
      g.stroke();
    }
  }
  if (tool === 3) g.globalAlpha = 1;
}

export function drawStrokes(
  g: CanvasRenderingContext2D,
  strokes: readonly Stroke[],
  pen: string,
  red: string,
) {
  g.lineCap = "round";
  g.lineJoin = "round";
  for (const marks of [true, false])
    for (const stroke of strokes) {
      if ((stroke[0]?.[5] === 3) === marks) drawStroke(g, stroke, pen, red);
    }
}

interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
}
const boxes = new WeakMap<Stroke, Box>();
// 只缓存已落笔的不可变笔画，正在书写的上层笔迹不走这里。
export function strokeBox(stroke: Stroke) {
  const cached = boxes.get(stroke);
  if (cached) return cached;
  let left = Infinity,
    top = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  for (const [x, y] of stroke as Sample[]) {
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
  }
  const box = { left, top, right, bottom };
  boxes.set(stroke, box);
  return box;
}

type Rect = InkSize & Point;
export function strokeVisible(s: Stroke, { x, y, width, height }: Rect) {
  const { left, right, top, bottom } = strokeBox(s);
  const pad = (s[0]?.[4] ?? 1) * (s[0]?.[5] ? 1 : 1.4);
  return (
    right + pad >= x && left - pad <= x + width && bottom + pad >= y && top - pad <= y + height
  );
}

export function visibleInk(strokes: Stroke[], rect: Rect) {
  return strokes.filter((s) => strokeVisible(s, rect));
}

export function inkBounds(strokes: readonly Stroke[], pad = 16) {
  let left = Infinity,
    top = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  for (const s of strokes) {
    const b = strokeBox(s);
    // 旧格式裁切保持逐像素一致，宽荧光笔额外计入笔尖。
    const r = pad && s[0]?.[5] === 3 ? (s[0][4] ?? 0) / 2 : 0;
    left = Math.min(left, b.left - r);
    right = Math.max(right, b.right + r);
    top = Math.min(top, b.top - r);
    bottom = Math.max(bottom, b.bottom + r);
  }
  if (!Number.isFinite(left)) return null;
  return {
    x: left - pad,
    y: top - pad,
    width: right - left + 2 * pad,
    height: bottom - top + 2 * pad,
  };
}

/** 小板沿用原来的比例和原点，只有无边画布的内容超出视口时才调整。 */
export function smallInkView(strokes: Stroke[], viewport: InkSize, size?: InkSize) {
  const scale = size ? fitInkScale(size, viewport) : 1;
  const original = { x: 0, y: 0, scale };
  if (!strokes.some((s) => s[0]?.[5])) return original;
  const b = inkBounds(strokes);
  if (!b) return original;
  const width = viewport.width / scale,
    height = viewport.height / scale;
  if (b.x >= 0 && b.y >= 0 && b.x + b.width <= width && b.y + b.height <= height) return original;
  const fit = Math.min(scale, fitInkScale(b, viewport));
  return {
    scale: fit,
    x: Math.min(Math.max(0, b.x + b.width - viewport.width / fit), b.x),
    y: Math.min(Math.max(0, b.y + b.height - viewport.height / fit), b.y),
  };
}

export function shift(s: Stroke, dx: number, dy: number): Stroke {
  return s.map(([x = 0, y = 0, ...rest]) => [x + dx, y + dy, ...rest]);
}

/** 扫描每轴的投影并集，跨越空白的长笔画不会被拆开。 */
export function foldInk(strokes: readonly Stroke[]) {
  const occupied = strokes.filter((s) => s.length);
  function offsets(start: "left" | "top", end: "right" | "bottom") {
    const result = new Map<Stroke, number>();
    let edge = Infinity,
      removed = 0;
    for (const s of [...occupied].sort((a, b) => strokeBox(a)[start] - strokeBox(b)[start])) {
      const b = strokeBox(s);
      const gap = b[start] - edge;
      if (gap > 240) removed += gap - 80;
      edge = edge === Infinity ? b[end] : Math.max(edge, b[end]);
      result.set(s, -removed);
    }
    return result;
  }
  const xs = offsets("left", "right"),
    ys = offsets("top", "bottom");
  return occupied.map((s) => {
    const x = xs.get(s) ?? 0,
      y = ys.get(s) ?? 0;
    return x || y ? shift(s, x, y) : s;
  });
}

export function exportScale({ width, height }: InkSize) {
  function fits(scale: number) {
    const w = Math.ceil(width * scale),
      h = Math.ceil(height * scale);
    return w <= 4096 && h <= 4096 && w * h <= 12_000_000;
  }
  // 浮点比值乘回去再向上取整可能多一行或一列，以实际画布像素数为准。
  let upper = Math.min(2, 4096 / width, 4096 / height);
  if (fits(upper)) return upper;
  let lower = 0;
  for (let i = 0; i < 32; i++) {
    const mid = (lower + upper) / 2;
    if (fits(mid)) lower = mid;
    else upper = mid;
  }
  return lower;
}

/** 笔迹 → 白底 PNG（裁到写过的范围，留点边）；没写东西返回 null */
export function strokesToBlob(strokes: readonly Stroke[]): Promise<Blob | null> {
  const folded = foldInk(strokes);
  const bounds = inkBounds(folded);
  if (!bounds) return Promise.resolve(null);
  const scale = exportScale(bounds);
  const c = document.createElement("canvas");
  c.width = Math.ceil(bounds.width * scale);
  c.height = Math.ceil(bounds.height * scale);
  const g = c.getContext("2d") as CanvasRenderingContext2D;
  // theme-ok: 交给模型判分的图永远白底黑字（红笔保留红色），不随主题
  g.fillStyle = "#fff";
  g.fillRect(0, 0, c.width, c.height);
  g.setTransform(scale, 0, 0, scale, -bounds.x * scale, -bounds.y * scale);
  drawStrokes(g, folded, "#111", "#b91c1c"); // theme-ok: 判分图固定黑笔红笔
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
  const clips = new Map<number, ReturnType<typeof eraserClip>>();
  let changed = false;
  const next = strokes.flatMap((stroke) => {
    const first = stroke[0];
    if (!first) return [stroke];
    // 新笔迹按圆头半径外扩切口，否则粗荧光笔会把橡皮留下的空白盖住。
    const reach = radius + (first[5] ? (first[4] ?? 0) / 2 : 0);
    const box = strokeBox(stroke);
    if (
      box.right < Math.min(from.x, to.x) - reach ||
      box.left > Math.max(from.x, to.x) + reach ||
      box.bottom < Math.min(from.y, to.y) - reach ||
      box.top > Math.max(from.y, to.y) + reach
    )
      return [stroke];
    let clip = clips.get(reach);
    if (!clip) {
      clip = eraserClip(from, to, reach);
      clips.set(reach, clip);
    }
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
