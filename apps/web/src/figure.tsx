import {
  type FigureBlock,
  figurePair,
  figureValue,
  type GraphEdge,
  type GraphSpec,
  graphLevels,
  type PlotElement,
  type PlotSpec,
  type Point2,
  parseFigureExpression,
  sampleFigureCurve,
} from "@vesper/core";
import { memo, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  curveAnchors,
  labelBox,
  type PlotLabel,
  placePlotLabels,
  type Rect,
  type Size,
  visiblePaths,
} from "./figure-layout.ts";
import { MatrixFigure } from "./matrix-figure.tsx";
import { InlineRich } from "./rich-text.tsx";
import "./figure.css";

type Bounds = { x: Point2; y: Point2 };
type AxisLabel = { x: number; y: number; text: string; align: "start" | "middle" | "end" };
type PlotDrawing = {
  element: PlotElement;
  lines: Point2[][];
  fills: Point2[][];
  dots: Point2[];
  anchor: Point2 | undefined;
};

const bounded = (value: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, value));
const finite = (point: Point2) => point.every(Number.isFinite);
const atAngle = (r: number, theta: number): Point2 => [r * Math.cos(theta), r * Math.sin(theta)];
const rangeSpan = ([lo, hi]: Point2) => hi - lo;
const midpoint = ([lo, hi]: Point2) => lo + (hi - lo) / 2;
const pathOf = (points: Point2[]) =>
  points.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(2)},${y.toFixed(2)}`).join(" ");

function curveOf(
  e: PlotElement,
  xRange: Point2,
):
  | {
      range: Point2;
      evaluate: (t: number) => Point2[] | undefined;
    }
  | undefined {
  if (e.type === "func") {
    const f = parseFigureExpression(e.expr, "x");
    const [lo, hi] = e.domain ? figurePair(e.domain) : xRange;
    return {
      range: [Math.max(lo, xRange[0]), Math.min(hi, xRange[1])],
      evaluate: (x) => [[x, f(x)]],
    };
  }
  if (e.type === "param") {
    const x = parseFigureExpression(e.x, "t");
    const y = parseFigureExpression(e.y, "t");
    return { range: figurePair(e.domain), evaluate: (t) => [[x(t), y(t)]] };
  }
  if (e.type === "polar") {
    const r = parseFigureExpression(e.r, "theta");
    return { range: figurePair(e.domain), evaluate: (theta) => [atAngle(r(theta), theta)] };
  }
  if (e.type === "region") {
    const variable = e.axis === "polar" ? "theta" : e.axis;
    const lower = parseFigureExpression(e.lower, variable);
    const upper = parseFigureExpression(e.upper, variable);
    const range = figurePair(e.domain);
    if (e.axis === "x") {
      range[0] = Math.max(range[0], xRange[0]);
      range[1] = Math.min(range[1], xRange[1]);
    }
    const point =
      e.axis === "polar"
        ? (t: number, r: number) => atAngle(r, t)
        : e.axis === "x"
          ? (x: number, y: number): Point2 => [x, y]
          : (y: number, x: number): Point2 => [x, y];
    return {
      range,
      evaluate: (t) => {
        const a = lower(t);
        const b = upper(t);
        return a <= b ? [point(t, a), point(t, b)] : undefined;
      },
    };
  }
}

function explicitPoints(e: PlotElement, x: Point2): Point2[] {
  switch (e.type) {
    case "seq": {
      const [lo, hi] = figurePair(e.n);
      const start = Math.max(lo, Math.ceil(x[0]));
      const end = Math.min(hi, Math.floor(x[1]));
      const f = parseFigureExpression(e.expr, "n");
      const values: Point2[] = [];
      const step = Math.max(1, Math.ceil((end - start) / 999));
      for (let n = start; n < end; n += step) {
        const p: Point2 = [n, f(n)];
        if (finite(p)) values.push(p);
      }
      if (end >= start) {
        const last: Point2 = [end, f(end)];
        if (finite(last)) values.push(last);
      }
      return values;
    }
    case "polygon":
      return e.points.map(figurePair);
    case "point":
    case "label":
      return [figurePair(e.at)];
    case "segment":
      return [figurePair(e.from), figurePair(e.to)];
    case "hline":
      return [
        [x[0], figureValue(e.at)],
        [x[1], figureValue(e.at)],
      ];
    default:
      return [];
  }
}

function automaticY(x: Point2, drawings: ReturnType<typeof sources>): Point2 {
  const limits: number[] = [];
  const visible = (p: Point2) => finite(p) && p[0] >= x[0] && p[0] <= x[1];
  for (const { element, curve, points } of drawings) {
    if (!curve) {
      const candidates = points.filter(visible).map((p) => p[1]);
      // 顶点可能都在画框外，仍用相交的线段推断可见部分的高度。
      if (element.type === "segment" || element.type === "polygon") {
        const previous = element.type === "polygon" ? points.at(-1) : undefined;
        let a = previous;
        for (const b of points) {
          if (a && a[0] !== b[0])
            for (const edge of x) {
              const t = (edge - a[0]) / (b[0] - a[0]);
              if (t > 0 && t < 1) candidates.push(a[1] + t * (b[1] - a[1]));
            }
          a = b;
        }
      }
      if (element.type === "seq" && candidates.length > 25) {
        candidates.sort((a, b) => a - b);
        const edge = Math.floor(candidates.length * 0.04);
        limits.push(...candidates.slice(edge, -edge));
      } else limits.push(...candidates);
      continue;
    }
    const [lo, hi] = curve.range;
    if (!(lo < hi)) continue;
    const ys: number[] = [];
    for (let i = 0; i <= 128; i++) {
      const p = curve.evaluate(lo + ((hi - lo) * i) / 128);
      for (const v of p ?? []) if (visible(v)) ys.push(v[1]);
    }
    ys.sort((a, b) => a - b);
    if (!ys.length) continue;
    const edge = Math.floor(ys.length * 0.045);
    const low = ys[edge] ?? 0;
    const high = ys[ys.length - 1 - edge] ?? 0;
    const typical = Math.max(1e-12, high - low);
    limits.push(
      Math.max(ys[0] ?? low, low - typical * 0.25),
      Math.min(ys.at(-1) ?? high, high + typical * 0.25),
    );
  }
  if (!limits.length) return [-1, 1];
  // 表达式可以在极点附近产生很大的有限数，坐标范围留在可靠的数量级内。
  const lo = bounded(Math.min(...limits), -1e12, 1e12);
  const hi = bounded(Math.max(...limits), -1e12, 1e12);
  const pad = hi > lo ? Math.max(1e-12, (hi - lo) * 0.09) : Math.max(1, Math.abs(lo) * 0.08);
  return [lo - pad, hi + pad];
}

function sources(spec: PlotSpec, x: Point2) {
  return spec.elements.map((element) => ({
    element,
    curve: curveOf(element, x),
    points: explicitPoints(element, x),
  }));
}

function plotDrawings(spec: PlotSpec): { bounds: Bounds; drawings: PlotDrawing[] } {
  const x = figurePair(spec.x);
  const data = sources(spec, x);
  const y = spec.y ? figurePair(spec.y) : automaticY(x, data);
  const span: Point2 = [rangeSpan(x), rangeSpan(y)];
  const visible = ([px, py]: Point2) => px >= x[0] && px <= x[1] && py >= y[0] && py <= y[1];
  const drawings = data.map(({ element, curve, points }): PlotDrawing => {
    const lines: Point2[][] = [];
    const fills: Point2[][] = [];
    let dots: Point2[] = [];
    if (curve) {
      const paths = sampleFigureCurve(curve.range, curve.evaluate, span);
      for (const path of paths) {
        const boundary = path.flatMap((p) => (p[0] ? [p[0]] : []));
        if (element.type === "region")
          fills.push([...boundary, ...path.flatMap((p) => (p[1] ? [p[1]] : [])).reverse()]);
        else lines.push(boundary);
      }
    } else if (element.type === "polygon") fills.push(points);
    else if (element.type === "seq" || element.type === "point") dots = points;
    else if (element.type === "vline")
      lines.push([
        [figureValue(element.at), y[0]],
        [figureValue(element.at), y[1]],
      ]);
    else if (element.type !== "label") lines.push(points);
    const candidates = [...lines.flat(), ...fills.flat(), ...dots].filter(visible);
    const anchor =
      element.type === "label"
        ? points.find(visible)
        : candidates[Math.floor(candidates.length * 0.72)];
    return { element, lines, fills, dots, anchor };
  });
  return { bounds: { x, y }, drawings };
}

function ticks(range: Point2, count: number) {
  const [lo, hi] = range;
  const span = rangeSpan(range);
  const units = [lo, hi].map((v) => v / Math.PI);
  const pi =
    units.some((v) => v !== 0) &&
    units.every((v) => Math.abs(v * 4 - Math.round(v * 4)) < 1e-7) &&
    span >= Math.PI / 4 &&
    span <= 64 * Math.PI;
  const rough = span / count;
  const base = 10 ** Math.floor(Math.log10(rough));
  const step = pi
    ? ([0.25, 0.5, 1, 2, 4, 8, 16].find((n) => n * Math.PI >= rough) ?? 16) * Math.PI
    : ([1, 2, 5, 10].find((n) => n * base >= rough) ?? 10) * base;
  const marks: { value: number; label: string }[] = [];
  const first = Math.ceil(lo / step - 1e-9);
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(Math.ceil(hi / step))) return marks;
  for (let k = first; k <= hi / step + 1e-9 && marks.length < 10; k++) {
    const value = k * step;
    if (!k) continue;
    let label = Number(value.toPrecision(8)).toString();
    if (pi) {
      const quarters = Math.round(Math.abs(value / Math.PI) * 4);
      const denominator = quarters % 2 ? 4 : quarters % 4 ? 2 : 1;
      const numerator = (quarters * denominator) / 4;
      label = `${value < 0 ? "−" : ""}${numerator === 1 ? "" : numerator}π${denominator === 1 ? "" : `/${denominator}`}`;
    } else if (label.length > 8) label = Number(value.toPrecision(5)).toString();
    marks.push({ value, label });
  }
  return marks;
}

type FigureLabel = {
  id: number;
  text: string;
  hi?: boolean | undefined;
  dim?: boolean | undefined;
};

function FigureLabels({
  labels,
  area,
  place,
}: {
  labels: FigureLabel[];
  area: Size;
  place: (sizes: ReadonlyMap<number, Size>) => Map<number, Rect>;
}) {
  const host = useRef<HTMLDivElement>(null);
  const [sizes, setSizes] = useState(() => new Map<number, Size>());
  useLayoutEffect(() => {
    if (!labels.length) return;
    const elements = Array.from(host.current?.children ?? []).filter(
      (child): child is HTMLElement => child instanceof HTMLElement,
    );
    if (!elements.length) return;
    const measure = () => {
      const scale = area.width / (host.current?.clientWidth || area.width);
      const measured = new Map<number, Size>();
      for (const el of elements) {
        const { width, height } = el.getBoundingClientRect();
        measured.set(Number(el.dataset.figureLabel), {
          width: Math.ceil(width * scale),
          height: Math.ceil(height * scale),
        });
      }
      setSizes((old) =>
        old.size === measured.size &&
        Array.from(measured).every(
          ([key, size]) =>
            size.width === old.get(key)?.width && size.height === old.get(key)?.height,
        )
          ? old
          : measured,
      );
    };
    const observer = new ResizeObserver(measure);
    for (const el of elements) observer.observe(el);
    measure();
    return () => observer.disconnect();
  }, [labels, area.width]);

  const positions = place(sizes);
  return (
    <div className="figure-labels" ref={host}>
      {labels.map(({ id, text, hi, dim }) => {
        const box = positions.get(id);
        return (
          <div
            key={id}
            className={`figure-label${hi ? " figure-hi" : ""}${dim ? " figure-dim" : ""}`}
            data-figure-label={id}
            style={{
              left: box ? `${(box.left / area.width) * 100}%` : 0,
              top: box ? `${(box.top / area.height) * 100}%` : 0,
              visibility: box ? undefined : "hidden",
            }}
          >
            <InlineRich text={text} />
          </div>
        );
      })}
    </div>
  );
}

function Markers({ id }: { id: string }) {
  return (
    <defs>
      {[false, true].map((hi) => (
        <marker
          key={String(hi)}
          id={`${id}-${hi ? "hi" : "ink"}`}
          markerWidth={8}
          markerHeight={8}
          markerUnits="userSpaceOnUse"
          refX={7.5}
          refY={4}
          orient="auto"
        >
          <path className={hi ? "figure-arrow-hi" : "figure-arrow"} d="M0 0 L8 4 L0 8 Z" />
        </marker>
      ))}
    </defs>
  );
}

const arrow = (id: string, hi?: boolean) => `url(#${id}-${hi ? "hi" : "ink"})`;

function Plot({ spec, width, id }: { spec: PlotSpec; width: number; id: string }) {
  const {
    bounds: { x, y },
    drawings,
  } = useMemo(() => plotDrawings(spec), [spec]);
  const height = bounded(Math.round(width * 0.64), 230, 360);
  const left = 61;
  const top = 20;
  const bottom = height - 37;
  const right = width - 25;
  const scale = Math.min((right - left) / rangeSpan(x), (bottom - top) / rangeSpan(y));
  const plotWidth = spec.equal ? rangeSpan(x) * scale : right - left;
  const plotHeight = spec.equal ? rangeSpan(y) * scale : bottom - top;
  const x0 = (left + right - plotWidth) / 2;
  const y0 = (top + bottom - plotHeight) / 2;
  const x1 = x0 + plotWidth;
  const y1 = y0 + plotHeight;
  const px = (u: number) => x0 + bounded((u - x[0]) / rangeSpan(x), -100, 101) * plotWidth;
  const py = (v: number) => y1 - bounded((v - y[0]) / rangeSpan(y), -100, 101) * plotHeight;
  const project = ([u, v]: Point2): Point2 => [px(u), py(v)];
  const ox = bounded(px(0), x0, x1);
  const oy = bounded(py(0), y0, y1);
  const hasOrigin = x[0] <= 0 && x[1] >= 0 && y[0] <= 0 && y[1] >= 0;
  const verticalAtRight = ox > x1 - 24 && ox > x0 + 26;
  const xTicks = ticks(x, Math.max(2, Math.round(plotWidth / 67)));
  const yTicks = ticks(y, Math.max(2, Math.round(plotHeight / 47)));
  const yLabelX = ox + (verticalAtRight ? 7 : -7);
  const yAlign = verticalAtRight ? "start" : "end";
  const axisLabels: AxisLabel[] = [
    { x: x1 + 8, y: oy + 4, text: "x", align: "start" },
    { x: ox, y: y0 - 8, text: "y", align: "middle" },
    ...(hasOrigin ? [{ x: yLabelX, y: oy + 16, text: "0", align: yAlign } as const] : []),
    ...xTicks
      .filter(({ value }) => !hasOrigin || Math.abs(px(value) - ox) > 24)
      .map<AxisLabel>(({ value, label }) => ({
        x: px(value),
        y: oy + 18,
        text: label,
        align: "middle",
      })),
    ...yTicks
      .filter(({ value }) => !hasOrigin || Math.abs(py(value) - oy) > 18)
      .map<AxisLabel>(({ value, label }) => ({
        x: yLabelX,
        y: py(value) + 4,
        text: label,
        align: yAlign,
      })),
  ];
  const axes: Point2[][] = [
    [
      [x0, oy],
      [x1, oy],
    ],
    [
      [ox, y0],
      [ox, y1],
    ],
  ];
  const frame = { left: x0, top: y0, right: x1, bottom: y1 };
  const labels: (FigureLabel & PlotLabel)[] = [];
  const obstacles = [...axes];
  const occupied = axisLabels.map(({ x, y, text, align }) => {
    const width = text.length * 7;
    const left = x - (align === "middle" ? width / 2 : align === "end" ? width : 0);
    return { left, right: left + width, top: y - 12, bottom: y + 3 };
  });
  if (drawings.some(({ element }) => element.label)) {
    for (const [i, { element, anchor, lines, fills, dots }] of drawings.entries()) {
      const visible = visiblePaths(
        lines.map((line) => line.map(project)),
        frame,
      );
      obstacles.push(...visible);
      for (const fill of fills) {
        const outline = fill.map(project);
        if (outline[0]) outline.push(outline[0]);
        obstacles.push(...visiblePaths([outline], frame));
      }
      for (const [x, y] of dots.map(project)) {
        if (x >= x0 && x <= x1 && y >= y0 && y <= y1)
          occupied.push({ left: x - 4, top: y - 4, right: x + 4, bottom: y + 4 });
      }
      if (!element.label) continue;
      const curve =
        element.type === "func" ||
        element.type === "param" ||
        element.type === "polar" ||
        element.type === "segment";
      const ends = curve ? curveAnchors(visible) : [];
      const anchors = ends.length ? ends : anchor ? [{ at: project(anchor) }] : [];
      if (anchors.length)
        labels.push({
          id: i,
          text: element.label,
          hi: element.hi,
          anchors,
          point: element.type === "point",
        });
    }
  }
  let curveIndex = 0;
  return (
    <div className="figure-canvas">
      <svg viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
        <Markers id={id} />
        <defs>
          <clipPath id={`${id}-plot`}>
            <rect x={x0 - 1} y={y0 - 1} width={plotWidth + 2} height={plotHeight + 2} />
          </clipPath>
        </defs>
        <g className="figure-axes">
          <path d={`M${x0},${oy}H${x1} M${ox},${y0}V${y1}`} />
          {xTicks.map(({ value }) => (
            <path key={value} d={`M${px(value)},${oy - 3}v6`} />
          ))}
          {yTicks.map(({ value }) => (
            <path key={value} d={`M${ox - 3},${py(value)}h6`} />
          ))}
        </g>
        <g clipPath={`url(#${id}-plot)`}>
          {drawings.map(({ fills, element }, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: 图形描述顺序固定，元素标签可以重复
            <g key={i} className={element.hi ? "figure-hi" : undefined}>
              {fills.map((points, j) => (
                <path
                  // biome-ignore lint/suspicious/noArrayIndexKey: 同一元素采样后可能有多段
                  key={j}
                  className="figure-region"
                  strokeDasharray={element.line === "dashed" ? "6 4" : undefined}
                  d={`${pathOf(points.map(project))} Z`}
                />
              ))}
            </g>
          ))}
          {drawings.map(({ lines, element }, i) => {
            const variableCurve =
              element.type === "func" || element.type === "param" || element.type === "polar";
            const dash = element.line
              ? element.line === "dashed"
                ? "6 4"
                : undefined
              : variableCurve
                ? [undefined, "7 4", "2 4", "9 3 2 3"][curveIndex++ % 4]
                : element.type === "vline" || element.type === "hline"
                  ? "5 4"
                  : undefined;
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: 图形描述顺序固定
              <g key={i} className={element.hi ? "figure-hi" : undefined}>
                {lines.map((points, j) => (
                  <path
                    // biome-ignore lint/suspicious/noArrayIndexKey: 同一曲线采样后可能有多段
                    key={j}
                    className="figure-line"
                    strokeDasharray={dash}
                    d={pathOf(points.map(project))}
                    markerEnd={
                      element.type === "segment" && element.arrow
                        ? arrow(id, element.hi)
                        : undefined
                    }
                  />
                ))}
              </g>
            );
          })}
          {drawings.map(
            ({ dots, element }, i) =>
              dots.length > 0 && (
                // biome-ignore lint/suspicious/noArrayIndexKey: 图形描述顺序固定
                <g key={i} className={element.hi ? "figure-hi" : undefined}>
                  {dots.map(([u, v]) => (
                    <circle
                      key={u}
                      className={
                        element.type === "point" && element.open ? "figure-open" : "figure-dot"
                      }
                      cx={px(u)}
                      cy={py(v)}
                      r={element.type === "seq" ? 2.8 : 4.2}
                    />
                  ))}
                </g>
              ),
          )}
        </g>
        <g className="figure-axis-labels">
          {axisLabels.map(({ x, y, text, align }) => (
            <text key={`${x}:${y}:${text}`} x={x} y={y} textAnchor={align}>
              {text}
            </text>
          ))}
        </g>
      </svg>
      <FigureLabels
        area={{ width, height }}
        labels={labels}
        place={(sizes) => placePlotLabels(labels, sizes, { width, height }, obstacles, occupied)}
      />
    </div>
  );
}

function rowsOf(spec: GraphSpec, levels: Map<string, number>) {
  const rows = new Map<number, string[]>();
  for (const n of spec.nodes) {
    const level = levels.get(n.id) ?? 0;
    const row = rows.get(level) ?? [];
    row.push(n.id);
    rows.set(level, row);
  }
  return rows;
}

function treeLayout(spec: GraphSpec, width: number) {
  const { levels, children } = graphLevels(spec);
  const points = new Map<string, Point2>();
  let slot = 0;
  function visit(id: string): number {
    const edges = children.get(id) ?? [];
    const left = edges.find((e) => e.side === "L");
    const right = edges.find((e) => e.side === "R");
    let childSlots: number[];
    if (left || right) {
      // 每一侧至少占一个槽，单个左孩子或右孩子也会落在父节点相应一侧。
      const other = edges.find((e) => !e.side);
      const a = left ?? (right ? other : undefined);
      const b = right ?? (left ? other : undefined);
      childSlots = [a ? visit(a.to) : slot++, b ? visit(b.to) : slot++];
    } else childSlots = edges.map((e) => visit(e.to));
    const x = childSlots.length ? ((childSlots[0] ?? 0) + (childSlots.at(-1) ?? 0)) / 2 : slot++;
    points.set(id, [x, 33 + (levels.get(id) ?? 0) * 66]);
    return x;
  }
  for (const n of spec.nodes) if (!levels.get(n.id)) visit(n.id);
  const depth = Math.max(...levels.values());
  const step = Math.min(110, (width - 58) / Math.max(1, slot - 1));
  for (const p of points.values()) p[0] = width / 2 + (p[0] - (slot - 1) / 2) * step;
  return { points, height: Math.max(125, 70 + depth * 66), radius: bounded(step * 0.36, 5, 18) };
}

function graphLayout(spec: GraphSpec, width: number) {
  if (spec.layout === "tree") return treeLayout(spec, width);
  const points = new Map<string, Point2>();
  const height = Math.max(210, Math.round(width * 0.72));
  if (spec.layout === "manual") {
    const coords = spec.nodes.map((node) => (node.at ? figurePair(node.at) : ([0, 0] as Point2)));
    const xs = coords.map(([x]) => x);
    const ys = coords.map(([, y]) => y);
    const x: Point2 = [Math.min(...xs), Math.max(...xs)];
    const y: Point2 = [Math.min(...ys), Math.max(...ys)];
    const fit = Math.min((width - 64) / rangeSpan(x), (height - 56) / rangeSpan(y));
    const scale = Number.isFinite(fit) ? fit : 1;
    spec.nodes.forEach((n, i) => {
      const p = coords[i];
      if (p)
        points.set(n.id, [
          width / 2 + (p[0] - midpoint(x)) * scale,
          height / 2 - (p[1] - midpoint(y)) * scale,
        ]);
    });
    return { points, height, radius: 17 };
  }
  if (spec.layout === "circle") {
    const rx = width / 2 - 28;
    const ry = height / 2 - 29;
    spec.nodes.forEach((n, i) => {
      const angle = (2 * Math.PI * i) / spec.nodes.length - Math.PI / 2;
      points.set(
        n.id,
        spec.nodes.length === 1
          ? [width / 2, height / 2]
          : [width / 2 + rx * Math.cos(angle), height / 2 + ry * Math.sin(angle)],
      );
    });
    return {
      points,
      height,
      radius: bounded(ry * Math.sin(Math.PI / Math.max(2, spec.nodes.length)) * 0.8, 5, 18),
    };
  }

  const { levels } = graphLevels(spec);
  const rows = rowsOf(spec, levels);
  const count = Math.max(...levels.values()) + 1;
  const tall = Math.max(150, Math.max(...Array.from(rows.values(), (r) => r.length)) * 47 + 35);
  const step = (width - 62) / Math.max(1, count - 1);
  for (const [level, nodes] of rows)
    nodes.forEach((node, i) => {
      points.set(node, [
        count === 1 ? width / 2 : 31 + step * level,
        tall / 2 + (i - (nodes.length - 1) / 2) * 47,
      ]);
    });
  return { points, height: tall, radius: bounded(step * 0.35, 3.2, 18) };
}

function edgePath(a: Point2, b: Point2, radius: number, bend: number) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const d = Math.hypot(dx, dy);
  if (!d) {
    const lift = 22 + Math.abs(bend);
    const [x, y] = a;
    return {
      d: `M${x - radius * 0.7},${y - radius * 0.7} c${-lift},${-lift} ${lift * 2},${-lift} ${radius * 1.4},0`,
      label: [x, y - radius * 0.7 - lift * 0.75] as Point2,
    };
  }
  const pull = Math.min(radius + 1, d * 0.4);
  const control: Point2 = [
    (a[0] + b[0]) / 2 - (dy * bend) / d,
    (a[1] + b[1]) / 2 + (dx * bend) / d,
  ];
  const trim = (p: Point2): Point2 => {
    const t = Math.hypot(control[0] - p[0], control[1] - p[1]);
    return [p[0] + ((control[0] - p[0]) * pull) / t, p[1] + ((control[1] - p[1]) * pull) / t];
  };
  const from = trim(a);
  const to = trim(b);
  return {
    d: `M${from.join(",")}Q${control.join(",")} ${to.join(",")}`,
    label: [
      (from[0] + to[0]) / 4 + control[0] / 2,
      (from[1] + to[1]) / 4 + control[1] / 2,
    ] as Point2,
  };
}

function Graph({ spec, width, id }: { spec: GraphSpec; width: number; id: string }) {
  const { points, height, radius } = useMemo(() => graphLayout(spec, width), [spec, width]);
  const pairs = new Map<string, GraphEdge[]>();
  for (const edge of spec.edges) {
    const key = JSON.stringify([edge.from, edge.to]);
    const list = pairs.get(key) ?? [];
    list.push(edge);
    pairs.set(key, list);
  }
  const edges = spec.edges.flatMap((edge, i) => {
    const a = points.get(edge.from);
    const b = points.get(edge.to);
    if (!a || !b) return [];
    const same = pairs.get(JSON.stringify([edge.from, edge.to])) ?? [];
    const reverse = edge.to !== edge.from && pairs.has(JSON.stringify([edge.to, edge.from]));
    const bend = reverse
      ? 18 + same.indexOf(edge) * 12
      : (same.indexOf(edge) - (same.length - 1) / 2) * 22;
    return [{ i, edge, route: edgePath(a, b, radius, bend) }];
  });
  const nodes = spec.nodes.flatMap((node, i) => {
    const point = points.get(node.id);
    return point ? [{ i, node, point }] : [];
  });
  const labels = [
    ...edges.flatMap(({ i, edge, route }) =>
      edge.label
        ? [{ id: i, text: edge.label, hi: edge.hi, dim: false, point: route.label, above: true }]
        : [],
    ),
    ...nodes.map(({ i, node, point: [x, y] }) => ({
      id: spec.edges.length + i,
      text: node.label,
      hi: node.hi,
      dim: node.dim,
      point: [x, radius < 10 ? y + radius + 10 : y] as Point2,
      above: false,
    })),
  ];
  const area = { width, height };
  return (
    <div className="figure-canvas">
      <svg viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
        <Markers id={id} />
        {edges.map(({ i, edge, route }) => (
          <path
            key={i}
            className={`figure-line${edge.hi ? " figure-hi" : ""}`}
            d={route.d}
            markerEnd={spec.directed ? arrow(id, edge.hi) : undefined}
          />
        ))}
        {nodes.map(({ node, point: [x, y] }) => (
          <g
            key={node.id}
            className={`${node.hi ? "figure-hi " : ""}${node.dim ? "figure-dim" : ""}`}
          >
            <title>{node.label}</title>
            <circle className="figure-node" cx={x} cy={y} r={radius} />
          </g>
        ))}
      </svg>
      <FigureLabels
        area={area}
        labels={labels}
        place={(sizes) => {
          const boxes = new Map<number, Rect>();
          for (const {
            id,
            point: [x, y],
            above,
          } of labels) {
            const size = sizes.get(id);
            if (size)
              boxes.set(
                id,
                labelBox(
                  x - size.width / 2,
                  y - (above ? size.height + 2 : size.height / 2),
                  size,
                  area,
                ),
              );
          }
          return boxes;
        }}
      />
    </div>
  );
}

export const Figure = memo(function Figure({
  figure,
  caption,
}: Pick<FigureBlock, "figure" | "caption">) {
  if (figure.type === "matrix") return <MatrixFigure spec={figure} caption={caption} />;
  return <CanvasFigure figure={figure} caption={caption} />;
});

function CanvasFigure({ figure, caption }: { figure: PlotSpec | GraphSpec; caption: string }) {
  const id = useId();
  const host = useRef<HTMLElement>(null);
  const [width, setWidth] = useState(560);
  useLayoutEffect(() => {
    const el = host.current;
    if (!el) return;
    const update = () => setWidth(Math.max(180, Math.round(el.getBoundingClientRect().width)));
    const observer = new ResizeObserver(update);
    observer.observe(el);
    update();
    return () => observer.disconnect();
  }, []);
  return (
    <figure className="explanation-figure" ref={host} aria-label={caption}>
      {figure.type === "plot" ? (
        <Plot spec={figure} width={width} id={id} />
      ) : (
        <Graph spec={figure} width={width} id={id} />
      )}
      <figcaption>
        <InlineRich text={caption} />
      </figcaption>
    </figure>
  );
}
