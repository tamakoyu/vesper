import { type MatrixSpec, matrixDescription, type Point2 } from "@vesper/core";
import katex from "katex";
import { useLayoutEffect, useRef, useState } from "react";
import { openFigure } from "./lightbox-state.ts";
import { unescapeTex } from "./rich.ts";
import { InlineRich } from "./rich-text.tsx";

type Panel = MatrixSpec["panels"][number];
type Box = Pick<DOMRect, "left" | "top" | "width" | "height">;

// 相同两端也能连多条弧。三次贝塞尔的弧顶高为控制点高度的 3/4。
function arcLayout(p: Extract<Panel, { type: "sequence" }>) {
  const counts = new Map<string, number>();
  const ends = new Map<number, number>();
  const arcs = p.arcs.map(([a, b]) => {
    const from = Math.min(a, b),
      to = Math.max(a, b);
    const key = `${from}-${to}`;
    const n = counts.get(key) ?? 0;
    counts.set(key, n + 1);
    // 多条弧落在同一数字上时，略错开端点。
    const offset = Math.min(ends.get(to) ?? 0, 12);
    ends.set(to, offset + 4);
    return { from, to, offset, lift: 28 + 20 * (to - from - 1) + n * 12 };
  });
  return { arcs, height: 10 + 0.75 * Math.max(28, ...arcs.map((a) => a.lift)) };
}

// 坐标与 viewBox 一起取自同一帧。即使大图弹层正在缩放，线与格子也用相同的比例。
export function matrixLines(panel: Panel, area: Box, cells: Box[]) {
  const { left, top, width, height } = area;
  const cols = panel.type === "grid" ? (panel.cells[0]?.length ?? 0) : panel.numbers.length;
  const at = (r: number, c: number) => cells[(r - 1) * cols + c - 1] as Box;
  const x = (c: number) => at(1, c).left - left + at(1, c).width / 2;
  const y = (r: number) => at(r, 1).top - top + at(r, 1).height / 2;
  const lines: string[] = [];
  if (panel.type === "sequence") {
    const base = at(1, 1).top - top;
    const layout = arcLayout(panel);
    for (const { from, to, offset, lift } of layout.arcs) {
      const l = x(from),
        r = x(to);
      const reach = Math.min(30, (r - l) / 4);
      const peak = base - (lift * base) / layout.height;
      lines.push(`M${l} ${base}C${l + reach} ${peak} ${r - reach} ${peak} ${r - offset} ${base}`);
    }
  } else {
    if (panel.cutRow) lines.push(`M4 ${y(panel.cutRow)}H${width - 4}`);
    if (panel.cutCol) lines.push(`M${x(panel.cutCol)} 3V${height - 3}`);
    if (panel.path) lines.push(`M${panel.path.map(([r, c]) => `${x(c)} ${y(r)}`).join("L")}`);
    for (const r of panel.splitRows ?? []) lines.push(`M0 ${at(r + 1, 1).top - top}H${width}`);
    for (const c of panel.splitCols ?? []) lines.push(`M${at(1, c + 1).left - left} 0V${height}`);
  }
  return { viewBox: `0 0 ${width} ${height}`, d: lines.join("") };
}

function Formula({ value }: { value: number | string }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (!ref.current) return;
    try {
      katex.render(unescapeTex(String(value)), ref.current, { trust: false, maxSize: 10 });
    } catch {
      ref.current.textContent = String(value);
    }
  }, [value]);
  return <span ref={ref} />;
}

function Diagram({ panel }: { panel: Panel }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [lines, setLines] = useState<ReturnType<typeof matrixLines>>();
  useLayoutEffect(() => {
    const host = ref.current;
    if (!host) return;
    const cells = Array.from(host.querySelectorAll(":scope > .mx-cell"));
    const measure = () => {
      const box = host.getBoundingClientRect();
      if (box.width && box.height)
        setLines(
          matrixLines(
            panel,
            box,
            cells.map((c) => c.getBoundingClientRect()),
          ),
        );
    };
    // 字体加载或字号改变可能只移动内部列界，不能仅监听外框。
    const observer = new ResizeObserver(measure);
    for (const cell of cells) observer.observe(cell);
    observer.observe(host);
    measure();
    return () => observer.disconnect();
  }, [panel]);
  const sequence = panel.type === "sequence";
  const columns = sequence ? panel.numbers.length : panel.cells[0]?.length;
  const rows = sequence ? [panel.numbers] : panel.cells;
  return (
    <span
      ref={ref}
      className={sequence ? "mx-sequence" : `mx-grid mx-${panel.frame ?? "bracket"}`}
      role="img"
      aria-label={matrixDescription(panel)}
      style={{
        gridTemplateColumns: `repeat(${columns}, max-content)`,
        paddingTop: sequence ? `${arcLayout(panel).height}px` : undefined,
      }}
    >
      {lines?.d && (
        <svg aria-hidden="true" viewBox={lines.viewBox} preserveAspectRatio="none">
          <path d={lines.d} />
        </svg>
      )}
      {rows.flatMap((row, i) =>
        row.map((v, j) => {
          const pos: Point2 = [i + 1, j + 1];
          let state = "";
          if (!sequence) {
            const focus = panel.focus?.some(([r, c]) => r === pos[0] && c === pos[1]);
            const cut = panel.cutRow === pos[0] || panel.cutCol === pos[1];
            if (!cut && (panel.cutRow || panel.cutCol)) state = "mx-keep";
            if (focus) state += " mx-on";
            else if (cut) state = "mx-off";
            // 只连线不圈选时垫出底色，线不穿过数字。
            else if (panel.path?.some(([r, c]) => r === pos[0] && c === pos[1])) state += " mx-via";
          }
          return (
            <span key={pos.join("-")} className={`mx-cell ${state}`}>
              <Formula value={v} />
            </span>
          );
        }),
      )}
    </span>
  );
}

type Props = { spec: MatrixSpec; caption: string };

export function MatrixFigure({ spec, caption, large = false }: Props & { large?: boolean }) {
  return (
    <figure className={large ? "matrix-figure mx-large" : "matrix-figure"} aria-label={caption}>
      <div className="mx-panels">
        {spec.panels.map((panel, i) => {
          const prev = spec.panels[i - 1];
          const arrow = prev?.type === "grid" && prev.arrow;
          const diagram = <Diagram panel={panel} />;
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: 同一张图各幅顺序固定
            <div key={i} className="mx-panel">
              <div className="mx-content">
                {arrow && (
                  <span className="mx-arrow">
                    <InlineRich text={arrow} />
                    <span className="sr">变换为</span>
                  </span>
                )}
                {large ? (
                  diagram
                ) : (
                  <button
                    type="button"
                    className="mx-zoom"
                    aria-label={`放大图示，${matrixDescription(panel)}`}
                    onClick={(e) =>
                      openFigure(
                        <MatrixFigure spec={spec} caption={caption} large />,
                        e.currentTarget,
                      )
                    }
                  >
                    {diagram}
                  </button>
                )}
              </div>
              {panel.caption && (
                <div className="mx-caption">
                  <InlineRich text={panel.caption} />
                </div>
              )}
            </div>
          );
        })}
      </div>
      <figcaption className={large || !spec.panels.some((p) => p.caption) ? "mx-caption" : "sr"}>
        <InlineRich text={caption} />
      </figcaption>
    </figure>
  );
}
