/**
 * 手写板（练习整套共用、错题重做用）：只认笔和鼠标（手掌碰到的 touch 忽略），读压感。
 * 笔迹由外面保管（每题一页），这里只负责画和改。
 */
import { useEffect, useRef, useState } from "react";
import {
  drawStrokes,
  eraseAt,
  type InkSize,
  type Stroke,
  smallInkView,
  strokesToBlob,
} from "../ink.ts";
import { toast } from "../motion.tsx";
import { useInkTrace } from "../paper-trace.ts";

function paintInk(g: CanvasRenderingContext2D, el: HTMLElement, strokes: Stroke[]) {
  const style = getComputedStyle(el);
  drawStrokes(g, strokes, style.color, style.getPropertyValue("--pen-red").trim());
}

export function InkBoard({
  strokes,
  onChange,
  page,
  inkSize,
  className = "",
}: {
  strokes: Stroke[];
  onChange: (s: Stroke[]) => void;
  /** 右下角的页名：「第 3 题」 */
  page?: string;
  inkSize?: InkSize;
  className?: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const cv = useRef<HTMLCanvasElement>(null);
  const drawing = useRef<Stroke | null>(null);
  const view = useRef({ scale: 1, x: 0, y: 0 });
  const [tool, setTool] = useState<"pen" | "red" | "eraser">("pen");
  const latest = useRef(strokes);
  latest.current = strokes;

  const begin = useInkTrace(box, "board", tool, drawing);
  useEffect(() => {
    const el = box.current;
    const c = cv.current;
    if (!el || !c) return;
    const paint = () => {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) return;
      const d = devicePixelRatio || 1;
      c.width = r.width * d;
      c.height = r.height * d;
      const g = c.getContext("2d");
      if (!g) return;
      view.current = smallInkView(strokes, r, inkSize);
      const ratio = d * view.current.scale;
      g.setTransform(ratio, 0, 0, ratio, -view.current.x * ratio, -view.current.y * ratio);
      paintInk(g, el, strokes);
    };
    paint();
    const ro = new ResizeObserver(paint);
    ro.observe(el);
    return () => ro.disconnect();
  }, [inkSize, strokes]);

  const pt = (e: React.PointerEvent) => {
    const r = (cv.current as HTMLCanvasElement).getBoundingClientRect();
    return [
      Math.round((view.current.x + (e.clientX - r.left) / view.current.scale) * 10) / 10,
      Math.round((view.current.y + (e.clientY - r.top) / view.current.scale) * 10) / 10,
      Math.round((e.pressure || 0.5) * 100) / 100,
      ...(tool === "red" ? [1] : []),
    ];
  };
  return (
    <div className={`board ${className}`}>
      <div className="btools">
        <button
          className="tool-b"
          type="button"
          aria-pressed={tool === "pen"}
          onClick={() => setTool("pen")}
        >
          <i className="fillc" />笔
        </button>
        <button
          className="tool-b"
          type="button"
          aria-pressed={tool === "red"}
          onClick={() => setTool("red")}
        >
          <i className="fillc" style={{ color: "var(--pen-red)" }} />
          红笔
        </button>
        <button
          className="tool-b"
          type="button"
          aria-pressed={tool === "eraser"}
          onClick={() => setTool("eraser")}
        >
          <i />
          橡皮
        </button>
        <span className="sp" />
        <button
          className="tool-b"
          type="button"
          disabled={!strokes.length}
          onClick={() => onChange(strokes.slice(0, -1))}
        >
          撤销
        </button>
        <button
          className="tool-b"
          type="button"
          disabled={!strokes.length}
          onClick={() => {
            const old = strokes;
            onChange([]);
            toast(`已清空${page ? `${page}的` : ""}手写`, { undo: () => onChange(old) });
          }}
        >
          清空本页
        </button>
      </div>
      <div
        className="canvas"
        ref={box}
        onPointerDown={(e) => {
          if (!begin(e)) return;
          const p = pt(e);
          if (tool === "eraser")
            onChange(eraseAt(strokes, p[0] as number, p[1] as number, 10 / view.current.scale));
          else drawing.current = [p];
        }}
        onPointerMove={(e) => {
          if (tool === "eraser") {
            if (e.buttons !== 1 || e.pointerType === "touch") return;
            const p = pt(e);
            const next = eraseAt(
              latest.current,
              p[0] as number,
              p[1] as number,
              10 / view.current.scale,
            );
            if (next.length !== latest.current.length) onChange(next);
            return;
          }
          const cur = drawing.current;
          const g = cv.current?.getContext("2d");
          if (!cur || !g) return;
          const last = cur[cur.length - 1] as number[];
          const next = pt(e);
          cur.push(next.slice(0, 3));
          paintInk(g, e.currentTarget, [
            [[...last.slice(0, 3), ...(cur[0]?.slice(3) ?? [])], next.slice(0, 3)],
          ]);
        }}
        onPointerUp={() => {
          const cur = drawing.current;
          drawing.current = null;
          if (cur && cur.length > 1) onChange([...latest.current, cur]);
        }}
      >
        <canvas ref={cv} role="img" aria-label={`手写板${page ? ` · ${page}` : ""}`} />
        {page && <span className="pg n">{page}</span>}
      </div>
    </div>
  );
}

/** 只读的笔迹（电脑上看 iPad 写的或以前写的）：渲染成判分用的那张图 */
export function InkView({ strokes, label = "手写" }: { strokes: Stroke[]; label?: string }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let u: string | null = null;
    let live = true;
    void strokesToBlob(strokes).then((b) => {
      if (!b || !live) return;
      u = URL.createObjectURL(b);
      setUrl(u);
    });
    return () => {
      live = false;
      if (u) URL.revokeObjectURL(u);
    };
  }, [strokes]);
  if (!url) return null;
  return (
    <figure className="ink-view">
      <figcaption>{label}</figcaption>
      <img src={url} alt={label} />
    </figure>
  );
}
