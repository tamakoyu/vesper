import { useEffect, useRef } from "react";
import { drawStrokes, inkBounds, smallInkView, strokesToBlob } from "../../ink.ts";
import { useInkTrace } from "../../paper-trace.ts";
import type { InkData } from "./types.ts";

export type Pt = number[];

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
  const view = useRef({ x: 0, y: 0, scale: 1 });
  const drawing = useRef<Pt[] | null>(null);

  const begin = useInkTrace(box, "pad", "pen", drawing);

  // 尺寸变了、笔迹变了都整张重画
  useEffect(() => {
    const el = box.current;
    const c = cv.current;
    if (!el || !c) return;
    const paint = () => {
      const r = el.getBoundingClientRect();
      const d = devicePixelRatio || 1;
      if (!r.width || !r.height) return;
      c.width = r.width * d;
      c.height = r.height * d;
      const g = c.getContext("2d");
      if (!g) return;
      view.current = smallInkView(strokes, r);
      const { scale, x, y } = view.current;
      const ratio = d * scale;
      g.setTransform(ratio, 0, 0, ratio, -x * ratio, -y * ratio);
      const style = getComputedStyle(el);
      drawStrokes(
        g,
        [...strokes, ...(drawing.current ? [drawing.current] : [])],
        style.color,
        style.getPropertyValue("--pen-red").trim(),
      );
    };
    paint();
    const ro = new ResizeObserver(paint);
    ro.observe(el);
    return () => ro.disconnect();
  }, [strokes]);

  const pt = (e: React.PointerEvent): Pt => {
    const r = (cv.current as HTMLCanvasElement).getBoundingClientRect();
    const { x, y, scale } = view.current;
    return [x + (e.clientX - r.left) / scale, y + (e.clientY - r.top) / scale, e.pressure || 0.5];
  };
  return (
    <div
      className={`ink${disabled ? " off" : ""}`}
      ref={box}
      onPointerDown={(e) => {
        if (!begin(e, disabled)) return;
        drawing.current = [pt(e)];
      }}
      onPointerMove={(e) => {
        const cur = drawing.current;
        const c = cv.current?.getContext("2d");
        if (!cur || !c) return;
        const last = cur[cur.length - 1] as Pt;
        const next = pt(e);
        cur.push(next);
        const style = getComputedStyle(e.currentTarget);
        drawStrokes(c, [[last, next]], style.color, style.getPropertyValue("--pen-red").trim());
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

/** 小板保留原先的整数相对坐标，首点属性跟随笔画。 */
export function inkData(strokes: Pt[][]): InkData {
  const bounds = inkBounds(strokes, 0);
  if (!bounds) return { strokes: [], width: 0, height: 0 };
  return {
    strokes: strokes.map((stroke) =>
      stroke.map(([x = 0, y = 0, p = 0.5, ...attrs], i) => [
        Math.round(x - bounds.x),
        Math.round(y - bounds.y),
        Math.round(p * 100) / 100,
        ...(i ? [] : attrs),
      ]),
    ),
    width: Math.ceil(bounds.width),
    height: Math.ceil(bounds.height),
  };
}

export async function inkToBlob(strokes: Pt[][]): Promise<Blob> {
  const blob = await strokesToBlob(strokes);
  if (!blob) throw new Error("手写转换失败");
  return blob;
}
