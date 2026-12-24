import { type Stroke, strokeBox } from "./ink.ts";
import type { Dock, Point } from "./paper-geometry.ts";

export const widths = {
  pen: [1.4, 2, 2.8, 4, 6],
  fine: [1, 1.6, 2.4, 3.6, 5],
  mark: [10, 16, 22, 30, 40],
};
export const pens = ["pen", "fine", "mark"] as const;
export type Pen = (typeof pens)[number];
export type Tool = Pen | "eraser" | "lasso";
export type Shape = "line" | "arrow" | "rect" | "oval" | "tri" | "axes";
export const erasers = [8, 14, 26];
export const opacities = [0.2, 0.4, 0.6, 0.8];
export const isPen = (tool: Tool): tool is Pen => tool !== "eraser" && tool !== "lasso";
export interface Settings extends Dock {
  tool: Tool;
  lastPen: Pen;
  color: Record<Pen, number>;
  width: Record<Pen, number>;
  opacity: number;
  eraser: number;
  whole: boolean;
}
export const settingsKey = "vesper-paper-tools";
export function readSettings(blue: number, yellow: number): Settings {
  const s: Settings = {
    tool: "pen",
    lastPen: "pen",
    color: { pen: 0, fine: blue, mark: yellow },
    width: { pen: 2, fine: 1.6, mark: 22 },
    opacity: 0.4,
    eraser: 14,
    whole: false,
    hidden: false,
    right: false,
  };
  try {
    const v = JSON.parse(localStorage.getItem(settingsKey) ?? "null");
    if (!v) return s;
    if (pens.includes(v.lastPen)) s.lastPen = v.lastPen;
    if (pens.includes(v.tool)) s.tool = s.lastPen = v.tool;
    else if (v.tool === "eraser" || v.tool === "lasso") s.tool = v.tool;
    for (const pen of pens) {
      if (widths[pen].includes(v.width?.[pen])) s.width[pen] = v.width[pen];
      const c = v.color?.[pen];
      if (c === 0 || (Number.isInteger(c) && c >= 2 && c <= 0xffffff + 2)) s.color[pen] = c;
    }
    if (opacities.includes(v.opacity)) s.opacity = v.opacity;
    if (erasers.includes(v.eraser)) s.eraser = v.eraser;
    for (const k of ["right", "hidden", "whole"] as const)
      if (typeof v[k] === "boolean") s[k] = v[k];
  } catch {}
  return s;
}

type XY = [number, number];
function dense(pts: XY[], color: number, width: number): Stroke {
  const first = pts[0] as XY;
  const out = [[...first, 0.5, color, width, 4]];
  for (let i = 1; i < pts.length; i++) {
    const [ax, ay] = pts[i - 1] as XY,
      [bx, by] = pts[i] as XY;
    const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / 4));
    for (let k = 1; k <= n; k++)
      out.push([ax + ((bx - ax) * k) / n, ay + ((by - ay) * k) / n, 0.5]);
  }
  return out;
}

export function shapeStrokes(
  kind: Shape,
  from: Point,
  to: Point | null,
  color: number,
  width: number,
) {
  const ax = to ? from.x : from.x - 90,
    ay = to ? from.y : from.y - 60;
  const bx = to?.x ?? from.x + 90,
    by = to?.y ?? from.y + 60;
  const head = (x: number, y: number, a: number, s = 12): XY[] => [
    [x - s * Math.cos(a - 0.45), y - s * Math.sin(a - 0.45)],
    [x, y],
    [x - s * Math.cos(a + 0.45), y - s * Math.sin(a + 0.45)],
  ];
  const cx = (ax + bx) / 2,
    cy = (ay + by) / 2,
    a = Math.atan2(by - ay, bx - ax);
  const l = Math.min(ax, bx),
    r = Math.max(ax, bx),
    t = Math.min(ay, by),
    b = Math.max(ay, by);
  const lines: Record<Shape, () => XY[][]> = {
    line: () => [
      [
        [ax, ay],
        [bx, by],
      ],
    ],
    arrow: () => [
      [
        [ax, ay],
        [bx, by],
      ],
      head(bx, by, a),
    ],
    rect: () => [
      [
        [l, t],
        [r, t],
        [r, b],
        [l, b],
        [l, t],
      ],
    ],
    oval: () => [
      Array.from({ length: 61 }, (_, i) => [
        cx + ((r - l) / 2) * Math.cos((i * Math.PI) / 30),
        cy + ((b - t) / 2) * Math.sin((i * Math.PI) / 30),
      ]),
    ],
    tri: () => [
      [
        [cx, t],
        [r, b],
        [l, b],
        [cx, t],
      ],
    ],
    axes: () => [
      [
        [l, cy],
        [r, cy],
      ],
      head(r, cy, 0, 10),
      [
        [cx, b],
        [cx, t],
      ],
      head(cx, t, -Math.PI / 2, 10),
    ],
  };
  return lines[kind]().map((pts) => dense(pts, color, width));
}

export function selectionBox(selection: Stroke[]) {
  let left = Infinity,
    top = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  for (const s of selection) {
    const b = strokeBox(s);
    left = Math.min(left, b.left - 8);
    top = Math.min(top, b.top - 8);
    right = Math.max(right, b.right + 8);
    bottom = Math.max(bottom, b.bottom + 8);
  }
  return { left, top, right, bottom };
}

export function lasso(strokes: Stroke[], loop: Point[]) {
  const inside = ([x = 0, y = 0]: number[]) => {
    let on = false;
    for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) {
      const a = loop[i] as Point,
        b = loop[j] as Point;
      if (a.y > y !== b.y > y && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) on = !on;
    }
    return on;
  };
  const bounds = loop.reduce(
    (b, p) => ({
      left: Math.min(b.left, p.x),
      right: Math.max(b.right, p.x),
      top: Math.min(b.top, p.y),
      bottom: Math.max(b.bottom, p.y),
    }),
    { left: Infinity, right: -Infinity, top: Infinity, bottom: -Infinity },
  );
  return strokes.filter((s) => {
    const b = strokeBox(s);
    if (
      b.left > bounds.right ||
      b.right < bounds.left ||
      b.top > bounds.bottom ||
      b.bottom < bounds.top
    )
      return false;
    return s.filter(inside).length > s.length * 0.6;
  });
}

export function recolor(stroke: Stroke, color: number) {
  const next = stroke.slice();
  const first = stroke[0];
  if (first) {
    next[0] = first.slice();
    next[0][3] = color;
  }
  return next;
}

export interface Ruler extends Point {
  a: number;
}
function local(r: Ruler, p: Point) {
  const c = Math.cos(r.a),
    s = Math.sin(r.a),
    dx = p.x - r.x,
    dy = p.y - r.y;
  return { u: dx * c + dy * s, v: -dx * s + dy * c, c, s };
}
export function rulerSide(r: Ruler | null, p: Point, pad = 26) {
  if (!r) return 0;
  const { u, v } = local(r, p);
  return Math.abs(u) < 500 && Math.abs(v) < 38 + pad ? (v < 0 ? -1 : 1) : 0;
}
export function snap(r: Ruler, p: Point, side: number) {
  const { u, c, s } = local(r, p),
    v = side * 39;
  return { x: r.x + u * c - v * s, y: r.y + u * s + v * c };
}
export function turn(a: number) {
  const q = Math.PI / 4,
    n = Math.round(a / q) * q;
  return Math.abs(a - n) < 0.035 ? n : a;
}
