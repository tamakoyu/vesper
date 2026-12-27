import { type CSSProperties, useLayoutEffect, useRef } from "react";
import { inkColor } from "../ink.ts";
import {
  erasers,
  isPen,
  opacities,
  pens,
  readSettings,
  type Settings,
  type Shape,
  type Tool,
  widths,
} from "../paper-tools.ts";

const labels = {
  pen: "钢笔",
  fine: "细线笔",
  mark: "荧光笔",
  eraser: "橡皮",
  lasso: "套索",
  ruler: "尺子",
};
const shapes = {
  line: "直线",
  arrow: "箭头",
  rect: "矩形",
  oval: "椭圆",
  tri: "三角形",
  axes: "坐标系",
};
const swatches = { yellow: "黄色", black: "黑色", red: "红色", blue: "蓝色", green: "绿色" };
const illustrations = {
  pen: (
    <svg viewBox="0 0 100 52" aria-hidden="true">
      <path className="b" d="M-4 13H56V39H-4Z" />
      <path className="shade" d="M-4 30H56V39H-4Z" />
      <path className="g" d="M56 13 L84 23V29L56 39Z" />
      <path className="c" d="M80 21.500 L95 26 80 30.500Z" />
      <path className="c" d="M36 13h6v26h-6z" />
    </svg>
  ),
  fine: (
    <svg viewBox="0 0 100 52" aria-hidden="true">
      <path className="b" d="M-4 13H50V39H-4Z" />
      <path className="shade" d="M-4 30H50V39H-4Z" />
      <path className="b" d="M50 16H66V36H50ZM66 20H78V32H66Z" />
      <path className="c" d="M78 24.500H94V27.500H78ZM36 13h3v26h-3z" />
    </svg>
  ),
  mark: (
    <svg viewBox="0 0 100 52" aria-hidden="true">
      <path className="b" d="M-4 13H54V39H-4Z" />
      <path className="shade" d="M-4 30H54V39H-4Z" />
      <path className="b" d="M54 13 L68 18V34L54 39Z" />
      <path className="c" d="M68 18H82L92 34H68ZM34 13h11v26H34z" />
    </svg>
  ),
  eraser: (
    <svg viewBox="0 0 100 52" aria-hidden="true">
      <path className="b" d="M-4 13H62V39H-4Z" />
      <path className="shade" d="M-4 30H62V39H-4Z" />
      <path className="rub" d="M62 13H84a7 7 0 0 1 7 7V32a7 7 0 0 1-7 7H62Z" />
      <path className="g" d="M54 13h8v26h-8z" />
    </svg>
  ),
  lasso: (
    <svg viewBox="0 0 100 52" aria-hidden="true">
      <path className="b" d="M-4 13H56V39H-4Z" />
      <path className="shade" d="M-4 30H56V39H-4Z" />
      <path className="b" d="M56 13 L94 26 56 39Z" />
      <path className="tick" d="M60 15v22M66 17v18M72 19v14M78 21v10" opacity=".55" />
    </svg>
  ),
  ruler: (
    <svg viewBox="0 0 100 52" aria-hidden="true">
      <path className="b" d="M-4 10H90V42H-4Z" />
      <path
        className="tick"
        d="M24 10v12M32 10v6M40 10v6M48 10v6M56 10v12M64 10v6M72 10v6M80 10v6M88 10v12"
      />
    </svg>
  ),
};
const glyphs = {
  prev: "M14 7l-5 5 5 5",
  next: "M10 7l5 5-5 5",
  undo: "M9 6l-4 4 4 4M5 10h9a5 5 0 0 1 0 10h-2",
  redo: "M15 6l4 4-4 4M19 10h-9a5 5 0 0 0 0 10h2",
  exit: "M15 5l-7 7 7 7",
  shape: "M8.500 15A6 6 0 1 1 15 8.500M10 10h10v10H10z",
  pen: "M12 4l4.5 10.5L14 18h-4l-2.500-3.500L12 4ZM12 4v8",
  line: "M4 20 20 4",
  arrow: "M4 20 20 4M12 4h8v8",
  rect: "M3.500 6h17v12h-17z",
  oval: "M12 5.500c5 0 9 2.900 9 6.500s-4 6.500-9 6.500-9-2.900-9-6.500 4-6.500 9-6.500Z",
  tri: "M12 4 21 19H3Z",
  axes: "M3 12h18M18 9l3 3-3 3M12 21V3M9 6l3-3 3 3",
};
export function Glyph({ name }: { name: keyof typeof glyphs }) {
  return (
    <svg className="paper-glyph" viewBox="0 0 24 24" aria-hidden="true">
      <path d={glyphs[name]} />
    </svg>
  );
}

function code(key: keyof typeof swatches) {
  if (key === "black") return 0;
  const hex = getComputedStyle(document.documentElement).getPropertyValue(`--ink-${key}`).trim();
  return 2 + Number.parseInt(hex.slice(1), 16);
}
export const loadTools = () => readSettings(code("blue"), code("yellow"));
const colorStyle = (color: number) =>
  ({ "--c": inkColor(color, "var(--ink-black)", "var(--pen-red)") }) as CSSProperties;
export type Popup = { kind: Exclude<Tool, "lasso"> | "shape"; anchor: HTMLButtonElement };

export function Palette({
  s,
  update,
  shape,
  pickShape,
  ruler,
  toggleRuler,
  color,
  undo,
  redo,
  popup,
  open,
  close,
  busy,
}: {
  s: Settings;
  update: (patch: Partial<Settings>) => void;
  shape: Shape | null;
  pickShape: (k: Shape | null) => void;
  ruler: boolean;
  toggleRuler: () => void;
  color: (value: number) => void;
  undo: (() => void) | undefined;
  redo: (() => void) | undefined;
  popup: Popup | null;
  open: (pop: Popup | null) => void;
  close: () => void;
  busy: boolean;
}) {
  const panel = useRef<HTMLFieldSetElement>(null);
  const palette = useRef<HTMLElement>(null);
  const grab = useRef<number | null>(null);
  useLayoutEffect(() => {
    const el = panel.current;
    if (!popup || !el) return;
    const { anchor, kind } = popup;
    const place = () => {
      const a = anchor.getBoundingClientRect();
      const { width, height } = el.getBoundingClientRect();
      const x =
        kind === "shape"
          ? a.left + (a.width - width) / 2
          : s.right
            ? a.left - width - 10
            : a.right + 10;
      const y = kind === "shape" ? a.bottom + 10 : a.top + (a.height - height) / 2;
      el.style.left = `${Math.max(12, Math.min(innerWidth - width - 12, x))}px`;
      el.style.top = `${Math.max(12, Math.min(innerHeight - height - 12, y))}px`;
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(document.documentElement);
    observer.observe(anchor);
    (
      el.querySelector<HTMLButtonElement>('[aria-pressed="true"]') ?? el.querySelector("button")
    )?.focus({ preventScroll: true });
    function outside(e: PointerEvent) {
      if (e.target instanceof Node && !el?.contains(e.target) && !anchor.contains(e.target))
        open(null);
    }
    document.addEventListener("pointerdown", outside, true);
    return () => {
      observer.disconnect();
      document.removeEventListener("pointerdown", outside, true);
    };
  }, [popup, open, s.right]);

  const cur = s.color[s.lastPen];
  const custom = !(Object.keys(swatches) as (keyof typeof swatches)[]).some((k) => code(k) === cur);
  const option = popup?.kind;
  function change(patch: Partial<Settings>) {
    update(patch);
    close();
  }
  function endDrag() {
    grab.current = null;
    if (palette.current) palette.current.style.translate = "";
  }
  return (
    <>
      <div className="paper-center paper-cap paper-float">
        <button
          type="button"
          aria-label="笔盘"
          aria-pressed={!s.hidden}
          disabled={busy}
          onClick={() => update({ hidden: !s.hidden })}
        >
          <span className="disc">
            <Glyph name="pen" />
          </span>
        </button>
        <button
          type="button"
          aria-label="图形"
          aria-pressed={!!shape}
          aria-expanded={option === "shape"}
          disabled={busy}
          onClick={(e) =>
            open(option === "shape" ? null : { kind: "shape", anchor: e.currentTarget })
          }
        >
          <span className="disc">
            <Glyph name="shape" />
          </span>
        </button>
      </div>
      <aside
        ref={palette}
        className="paper-palette paper-float"
        data-right={s.right}
        data-hide={s.hidden}
        aria-label="笔盘"
        inert={s.hidden}
      >
        <div className="paper-pair">
          <button type="button" aria-label="撤销" disabled={busy || !undo} onClick={undo}>
            <span>
              <Glyph name="undo" />
            </span>
          </button>
          <button type="button" aria-label="重做" disabled={busy || !redo} onClick={redo}>
            <span>
              <Glyph name="redo" />
            </span>
          </button>
        </div>
        <div className="paper-tools">
          {([...pens, "eraser", "lasso", "ruler"] as const).map((k) => (
            <button
              key={k}
              type="button"
              title={labels[k]}
              aria-label={labels[k]}
              disabled={busy}
              aria-pressed={k === "ruler" ? ruler : s.tool === k && !shape}
              aria-expanded={k === "ruler" || k === "lasso" ? undefined : option === k}
              style={k !== "ruler" && isPen(k) ? colorStyle(s.color[k]) : undefined}
              onClick={(e) => {
                if (k === "ruler") return toggleRuler();
                if (s.tool === k && !shape && k !== "lasso")
                  return open(option === k ? null : { kind: k, anchor: e.currentTarget });
                open(null);
                pickShape(null);
                update(isPen(k) ? { tool: k, lastPen: k } : { tool: k });
              }}
            >
              {illustrations[k]}
            </button>
          ))}
        </div>
        <div className="paper-pair paper-sw">
          {(["yellow", "black", "red", "blue", "any", "green"] as const).map((k) =>
            k === "any" ? (
              <button
                key={k}
                type="button"
                className="any"
                aria-label="自选颜色"
                aria-pressed={custom}
                disabled={busy}
                style={colorStyle(cur)}
                onClick={(e) => e.currentTarget.parentElement?.querySelector("input")?.click()}
              >
                <i />
              </button>
            ) : (
              <button
                key={k}
                type="button"
                aria-label={swatches[k]}
                aria-pressed={code(k) === cur}
                disabled={busy}
                style={colorStyle(code(k))}
                onClick={() => color(code(k))}
              >
                <i />
              </button>
            ),
          )}
          <input
            type="color"
            aria-label="自选颜色"
            disabled={busy}
            tabIndex={-1}
            value={inkColor(
              cur,
              getComputedStyle(document.documentElement).getPropertyValue("--ink-black").trim(),
              "",
            )}
            onChange={(e) => color(2 + Number.parseInt(e.target.value.slice(1), 16))}
          />
        </div>
        <button
          className="paper-grip"
          type="button"
          aria-label="移动笔盘"
          disabled={busy}
          onClick={(e) => {
            if (e.detail === 0) update({ right: !s.right });
          }}
          onPointerDown={(e) => {
            grab.current = e.clientX;
            try {
              e.currentTarget.setPointerCapture(e.pointerId);
            } catch {
              endDrag();
            }
          }}
          onPointerMove={(e) => {
            if (grab.current !== null && palette.current)
              palette.current.style.translate = `${e.clientX - grab.current}px 0`;
          }}
          onPointerUp={(e) => {
            if (grab.current !== null && Math.abs(e.clientX - grab.current) > 60)
              update({ right: e.clientX > innerWidth / 2 });
            endDrag();
          }}
          onLostPointerCapture={endDrag}
          onPointerCancel={endDrag}
        />
      </aside>
      {option && (
        <fieldset
          className={`paper-pop paper-float${option === "shape" ? " paper-shapes" : ""}`}
          ref={panel}
          disabled={busy}
          aria-label={
            option === "shape" ? "图形" : option === "eraser" ? "橡皮大小" : `${labels[option]}粗细`
          }
        >
          {option === "shape" ? (
            (Object.keys(shapes) as Shape[]).map((k) => (
              <button
                type="button"
                key={k}
                aria-pressed={shape === k}
                onClick={() => {
                  pickShape(k);
                  close();
                }}
              >
                <Glyph name={k} />
                {shapes[k]}
              </button>
            ))
          ) : option === "eraser" ? (
            <div className="row">
              {erasers.map((radius, i) => (
                <button
                  type="button"
                  key={radius}
                  aria-pressed={!s.whole && s.eraser === radius}
                  aria-label={`${["小", "中", "大"][i]}号橡皮`}
                  onClick={() => change({ eraser: radius, whole: false })}
                >
                  <span className="rubber" style={{ width: radius * 2, height: radius * 2 }} />
                </button>
              ))}
              <button type="button" aria-pressed={s.whole} onClick={() => change({ whole: true })}>
                整笔擦
              </button>
            </div>
          ) : (
            <>
              <div className="row" style={colorStyle(s.color[option])}>
                {widths[option].map((w, i) => (
                  <button
                    type="button"
                    key={w}
                    aria-pressed={s.width[option] === w}
                    aria-label={`粗细 ${i + 1}`}
                    onClick={() => change({ width: { ...s.width, [option]: w } })}
                  >
                    <span className="dotw" style={{ width: 5 + i * 4, height: 5 + i * 4 }} />
                  </button>
                ))}
              </div>
              {option === "mark" && (
                <div className="row">
                  {opacities.map((o) => (
                    <button
                      key={o}
                      type="button"
                      aria-pressed={s.opacity === o}
                      onClick={() => change({ opacity: o })}
                    >
                      {o * 100}%
                    </button>
                  ))}
                </div>
              )}
            </>
          )}
        </fieldset>
      )}
    </>
  );
}
