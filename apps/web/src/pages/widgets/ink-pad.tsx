import { useEffect, useRef } from "react";
import type { InkData } from "./types.ts";

export type Pt = { x: number; y: number; p: number };

/**
 * 手写板：只认笔和鼠标（iPad 上手掌碰到是 touch，直接忽略），读压感；笔迹存成点，
 * 屏幕上用字色画，交卷时另画一张白底黑字的 PNG 给模型看（深色模式下也一样清楚）。
 */
export function InkPad({
  strokes,
  setStrokes,
  disabled,
  hint,
}: {
  strokes: Pt[][];
  setStrokes: (f: (s: Pt[][]) => Pt[][]) => void;
  disabled: boolean;
  /** 还没写的时候左上角的浅色提示 */
  hint?: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const cv = useRef<HTMLCanvasElement>(null);
  const drawing = useRef<Pt[] | null>(null);

  // 尺寸变了、笔迹变了都整张重画
  useEffect(() => {
    const el = box.current;
    const c = cv.current;
    if (!el || !c) return;
    const paint = () => {
      const r = el.getBoundingClientRect();
      const d = devicePixelRatio || 1;
      if (!r.width) return;
      c.width = r.width * d;
      c.height = r.height * d;
      const g = c.getContext("2d");
      if (!g) return;
      g.setTransform(d, 0, 0, d, 0, 0);
      g.strokeStyle = getComputedStyle(el).color;
      drawStrokes(g, [...strokes, ...(drawing.current ? [drawing.current] : [])]);
    };
    paint();
    const ro = new ResizeObserver(paint);
    ro.observe(el);
    return () => ro.disconnect();
  }, [strokes]);

  const pt = (e: React.PointerEvent): Pt => {
    const r = (cv.current as HTMLCanvasElement).getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top, p: e.pressure || 0.5 };
  };
  return (
    <div
      className={`ink${disabled ? " off" : ""}`}
      ref={box}
      onPointerDown={(e) => {
        if (disabled || e.pointerType === "touch") return;
        e.currentTarget.setPointerCapture(e.pointerId);
        drawing.current = [pt(e)];
      }}
      onPointerMove={(e) => {
        const cur = drawing.current;
        const c = cv.current?.getContext("2d");
        if (!cur || !c) return;
        const last = cur[cur.length - 1] as Pt;
        const next = pt(e);
        cur.push(next);
        c.strokeStyle = getComputedStyle(e.currentTarget).color;
        drawStrokes(c, [[last, next]]);
      }}
      onPointerUp={() => {
        const cur = drawing.current;
        drawing.current = null;
        if (cur && cur.length > 1) setStrokes((s) => [...s, cur]);
      }}
    >
      <canvas ref={cv} aria-label="手写板" role="img" />
      {hint && !strokes.length && <span className="hint">{hint}</span>}
    </div>
  );
}

function drawStrokes(g: CanvasRenderingContext2D, strokes: Pt[][]) {
  g.lineCap = "round";
  g.lineJoin = "round";
  for (const s of strokes)
    for (let i = 1; i < s.length; i++) {
      const a = s[i - 1] as Pt;
      const b = s[i] as Pt;
      g.lineWidth = 1.2 + b.p * 1.6;
      g.beginPath();
      g.moveTo(a.x, a.y);
      g.lineTo(b.x, b.y);
      g.stroke();
    }
}

/** 笔迹 → 白底黑字的 PNG（裁到写过的范围，留点边） */
/** 笔迹存成相对左上角的整数坐标和压感，宽高是笔迹的外框。 */
export function inkData(strokes: Pt[][]): InkData {
  const pts = strokes.flat();
  const x0 = Math.min(...pts.map((p) => p.x));
  const y0 = Math.min(...pts.map((p) => p.y));
  return {
    strokes: strokes.map((s) =>
      s.map((p) => [Math.round(p.x - x0), Math.round(p.y - y0), Math.round(p.p * 100) / 100]),
    ),
    width: Math.ceil(Math.max(...pts.map((p) => p.x)) - x0),
    height: Math.ceil(Math.max(...pts.map((p) => p.y)) - y0),
  };
}

export function inkToBlob(strokes: Pt[][]): Promise<Blob> {
  const pts = strokes.flat();
  const pad = 16;
  const x0 = Math.min(...pts.map((p) => p.x)) - pad;
  const y0 = Math.min(...pts.map((p) => p.y)) - pad;
  const w = Math.max(...pts.map((p) => p.x)) - x0 + pad;
  const h = Math.max(...pts.map((p) => p.y)) - y0 + pad;
  const scale = 2;
  const c = document.createElement("canvas");
  c.width = Math.ceil(w * scale);
  c.height = Math.ceil(h * scale);
  const g = c.getContext("2d") as CanvasRenderingContext2D;
  // theme-ok: 交给模型看的手写图永远白底黑字
  g.fillStyle = "#fff";
  g.fillRect(0, 0, c.width, c.height);
  g.setTransform(scale, 0, 0, scale, -x0 * scale, -y0 * scale);
  g.strokeStyle = "#111"; // theme-ok: 判分图固定黑笔
  drawStrokes(g, strokes);
  return new Promise((ok, no) =>
    c.toBlob((b) => (b ? ok(b) : no(new Error("手写转换失败"))), "image/png"),
  );
}
