import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { lanReload } from "../api.ts";
import { drawStrokes, erasePaper, type PenWidth, type Stroke } from "../ink.ts";
import { watchActiveStroke } from "../paper-channel.ts";
import {
  clampPaperView,
  initialPaperView,
  PAPER_HEIGHT,
  PAPER_WIDTH,
  type PaperView,
  type Point,
  paperEraserRadius,
  paperScale,
  resizePaper,
  toPaper,
  zoomPaper,
} from "../paper-geometry.ts";

export type PaperTool = "pen" | "red" | "eraser";

export type PaperBrush =
  | { tool: "pen" | "red"; width: PenWidth }
  | { tool: "eraser"; radius: number; whole: boolean };

interface Drawing {
  id: number;
  brush: PaperBrush;
  stroke: Stroke;
  original: Stroke[];
  erased: Stroke[];
  eraserPoint: Point | null;
}

interface Pinch {
  view: PaperView;
  point: Point;
  distance: number;
}

const round = (n: number, precision: number) => Math.round(n * precision) / precision;

function touchPair(touches: Map<number, Point>) {
  const [a, b] = touches.values();
  if (!a || !b) return null;
  return {
    point: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
    distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
  };
}

export function PaperCanvas({
  children,
  brush,
  strokes,
  onChange,
  onInteract,
  busy,
  session,
}: {
  children: ReactNode;
  brush: PaperBrush;
  strokes: Stroke[];
  onChange: (next: Stroke[], before: Stroke[]) => void;
  onInteract: () => void;
  busy: boolean;
  session: boolean;
}) {
  const surface = useRef<HTMLDivElement>(null);
  const leaf = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const liveCanvas = useRef<HTMLCanvasElement>(null);
  const resetZoom = useRef<() => void>(() => {});
  const repaint = useRef<() => void>(() => {});
  const latest = useRef({ brush, strokes, onChange, onInteract, busy });
  latest.current = { brush, strokes, onChange, onInteract, busy };
  const [zoom, setZoom] = useState(1);

  useLayoutEffect(() => {
    const el = surface.current;
    const page = leaf.current;
    const cv = canvas.current;
    const live = liveCanvas.current;
    const ctx = cv?.getContext("2d");
    const liveCtx = live?.getContext("2d");
    if (!el || !page || !cv || !ctx || !live || !liveCtx) return;
    const overlay = el.closest("dialog");

    let viewport = { width: el.clientWidth, height: el.clientHeight };
    let view = initialPaperView;
    let pen = "";
    let red = "";
    let frame = 0;
    const touches = new Map<number, Point>();
    let drawing: Drawing | null = null;
    const releaseReload = session
      ? watchActiveStroke(() => {
          if (drawing)
            return drawing.stroke.length ? [...drawing.original, drawing.stroke] : drawing.erased;
        })
      : undefined;
    let pinch: Pinch | null = null;
    let gesture: { view: PaperView; point: Point } | null = null;
    let paintedInk: Stroke[] | undefined;
    let paintedView: PaperView | undefined;

    function paintLayer(
      g: CanvasRenderingContext2D,
      layer: HTMLCanvasElement,
      ink: Stroke[],
      activeEraser?: Drawing,
    ) {
      const scale = paperScale(view, viewport);
      const dx = layer.width / viewport.width;
      const dy = layer.height / viewport.height;
      g.resetTransform();
      g.clearRect(0, 0, layer.width, layer.height);
      g.setTransform(dx * scale, 0, 0, dy * scale, dx * view.x, dy * view.y);
      g.save();
      g.beginPath();
      g.rect(0, 0, PAPER_WIDTH, PAPER_HEIGHT);
      g.clip();
      drawStrokes(g, ink, pen, red);
      if (activeEraser?.brush.tool === "eraser" && activeEraser.eraserPoint) {
        const { x, y } = activeEraser.eraserPoint;
        const radius = paperEraserRadius(activeEraser.brush.radius, view, viewport);
        g.strokeStyle = pen;
        g.lineWidth = 1.5 / scale;
        g.beginPath();
        g.arc(x, y, radius, 0, Math.PI * 2);
        g.stroke();
      }
      g.restore();
    }

    function paint() {
      if (!ctx || !cv || !live || !liveCtx || !page || !viewport.width || !viewport.height) return;
      const ink = drawing?.erased ?? latest.current.strokes;
      if (paintedView !== view) {
        page.style.transform = `translate(${view.x}px, ${view.y}px) scale(${paperScale(view, viewport)})`;
      }
      if (paintedView !== view || paintedInk !== ink) {
        paintLayer(ctx, cv, ink);
        paintedInk = ink;
        paintedView = view;
      }
      paintLayer(
        liveCtx,
        live,
        drawing?.stroke.length ? [drawing.stroke] : [],
        drawing ?? undefined,
      );
    }

    function schedulePaint() {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        paint();
      });
    }

    function resize() {
      if (!el || !cv || !live) return;
      const next = { width: el.clientWidth, height: el.clientHeight };
      if (!next.width || !next.height) return;
      if (viewport.width) view = resizePaper(view, viewport, next);
      viewport = next;
      touches.clear();
      pinch = null;
      gesture = null;
      const dpr = devicePixelRatio || 1;
      cv.width = live.width = Math.round(next.width * dpr);
      cv.height = live.height = Math.round(next.height * dpr);
      paintedInk = undefined;
      paint();
    }

    function readColors() {
      if (!el) return;
      const style = getComputedStyle(el);
      pen = style.color;
      red = style.getPropertyValue("--pen-red").trim();
      paintedInk = undefined;
      schedulePaint();
    }

    function updateView(next: PaperView) {
      if (next.zoom !== view.zoom) setZoom(next.zoom);
      view = next;
      schedulePaint();
    }

    function local(e: { clientX: number; clientY: number }): Point {
      const r = el?.getBoundingClientRect();
      return { x: e.clientX - (r?.left ?? 0), y: e.clientY - (r?.top ?? 0) };
    }

    function capture(id: number) {
      // Safari 可能先取消指针再处理捕获。
      try {
        el?.setPointerCapture(id);
      } catch {}
    }

    function sample(active: Drawing, e: PointerEvent) {
      const p = toPaper(local(e), view, viewport);
      if (active.brush.tool === "eraser") {
        const from = active.eraserPoint ?? p;
        if (!active.eraserPoint || from.x !== p.x || from.y !== p.y) {
          active.erased = erasePaper(
            active.erased,
            from,
            p,
            paperEraserRadius(active.brush.radius, view, viewport),
            active.brush.whole,
          );
        }
        active.eraserPoint = p;
        return;
      }
      const x = Math.max(0, Math.min(PAPER_WIDTH, p.x));
      const y = Math.max(0, Math.min(PAPER_HEIGHT, p.y));
      active.stroke.push([
        round(x, 10),
        round(y, 10),
        round(e.pressure, 100),
        ...(active.stroke.length ? [] : [Number(active.brush.tool === "red"), active.brush.width]),
      ]);
    }

    function down(e: PointerEvent) {
      if (latest.current.busy || !viewport.width) return;
      const onText = e.target instanceof Element && !!e.target.closest("[data-typo-field]");
      if (onText && e.pointerType === "mouse") return;
      const p = local(e);
      if (e.pointerType === "touch") {
        if (drawing || touches.size === 2) return;
        latest.current.onInteract();
        gesture = null;
        touches.set(e.pointerId, p);
        const pair = touchPair(touches);
        if (pair) pinch = { ...pair, view };
        // 手指长按题面时保留原生选区；双指仍缩放，笔仍由纸面捕获。
        if (!onText || pair) capture(e.pointerId);
        return;
      }
      if (drawing || e.button !== 0 || (e.pointerType !== "pen" && e.pointerType !== "mouse"))
        return;
      const { x, y } = toPaper(p, view, viewport);
      if (x < 0 || x > PAPER_WIDTH || y < 0 || y > PAPER_HEIGHT) return;
      latest.current.onInteract();
      touches.clear();
      pinch = null;
      gesture = null;
      capture(e.pointerId);
      if (e.pointerType === "pen") overlay?.setAttribute("data-pen-active", "");
      const { strokes: current, brush: selectedBrush } = latest.current;
      drawing = {
        id: e.pointerId,
        brush: selectedBrush,
        stroke: [],
        original: current,
        erased: current,
        eraserPoint: null,
      };
      sample(drawing, e);
      schedulePaint();
    }

    function move(e: PointerEvent) {
      if (drawing?.id === e.pointerId) {
        const samples = e.getCoalescedEvents?.();
        for (const ev of samples?.length ? samples : [e]) sample(drawing, ev);
        schedulePaint();
        return;
      }
      const before = touches.get(e.pointerId);
      if (drawing || !before) return;
      if (
        touches.size === 1 &&
        getSelection()?.isCollapsed === false &&
        e.target instanceof Element &&
        e.target.closest("[data-typo-field]")
      )
        return;
      const point = local(e);
      touches.set(e.pointerId, point);
      const pair = touchPair(touches);
      if (pinch && pair) {
        updateView(
          zoomPaper(
            pinch.view,
            viewport,
            pinch.view.zoom * (pair.distance / pinch.distance),
            pinch.point,
            pair.point,
          ),
        );
      } else {
        updateView(
          clampPaperView(
            { ...view, x: view.x + point.x - before.x, y: view.y + point.y - before.y },
            viewport,
          ),
        );
      }
    }

    function finish(e: PointerEvent) {
      if (touches.delete(e.pointerId)) pinch = null;
      if (drawing?.id !== e.pointerId) return;
      const active = drawing;
      if (active.brush.tool === "eraser" && e.type === "pointerup") sample(active, e);
      drawing = null;
      overlay?.removeAttribute("data-pen-active");
      const next = active.stroke.length ? [...active.original, active.stroke] : active.erased;
      if (next !== active.original) {
        latest.current.strokes = next;
        latest.current.onChange(next, active.original);
      }
      if (releaseReload) lanReload.changed();
      schedulePaint();
    }

    function wheel(e: WheelEvent) {
      e.preventDefault();
      if (latest.current.busy || drawing || touches.size || gesture) return;
      latest.current.onInteract();
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? viewport.height : 1;
      if (e.ctrlKey) {
        updateView(
          zoomPaper(view, viewport, view.zoom * Math.exp(-e.deltaY * unit * 0.01), local(e)),
        );
      } else {
        updateView(
          clampPaperView(
            { ...view, x: view.x - e.deltaX * unit, y: view.y - e.deltaY * unit },
            viewport,
          ),
        );
      }
    }

    // Safari 的触控板捏合也可能发 GestureEvent。屏幕上的双指交给 Pointer Events。
    function gestureStart(event: Event) {
      event.preventDefault();
      if (latest.current.busy || drawing || touches.size) return;
      const e = event as MouseEvent;
      const point = Number.isFinite(e.clientX)
        ? local(e)
        : { x: viewport.width / 2, y: viewport.height / 2 };
      gesture = { view, point };
    }

    function gestureChange(event: Event) {
      event.preventDefault();
      const { scale } = event as Event & { scale: number };
      if (gesture && !touches.size && !drawing && Number.isFinite(scale))
        updateView(zoomPaper(gesture.view, viewport, gesture.view.zoom * scale, gesture.point));
    }

    function gestureEnd(event: Event) {
      event.preventDefault();
      gesture = null;
    }

    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    el.addEventListener("pointerdown", down, options);
    el.addEventListener("pointermove", move, options);
    el.addEventListener("pointerup", finish, options);
    el.addEventListener("pointercancel", finish, options);
    el.addEventListener("lostpointercapture", finish, options);
    el.addEventListener("wheel", wheel, { ...options, passive: false });
    el.addEventListener("gesturestart", gestureStart, { ...options, passive: false });
    el.addEventListener("gesturechange", gestureChange, { ...options, passive: false });
    el.addEventListener("gestureend", gestureEnd, { ...options, passive: false });
    const sizeObserver = new ResizeObserver(resize);
    sizeObserver.observe(el);
    const themeObserver = new MutationObserver(readColors);
    themeObserver.observe(document.documentElement, {
      attributeFilter: ["data-theme", "data-mode"],
    });
    readColors();
    resize();
    resetZoom.current = () => updateView(initialPaperView);
    repaint.current = schedulePaint;
    return () => {
      listeners.abort();
      sizeObserver.disconnect();
      themeObserver.disconnect();
      overlay?.removeAttribute("data-pen-active");
      cancelAnimationFrame(frame);
      releaseReload?.();
    };
  }, [session]);

  useLayoutEffect(() => {
    void strokes;
    repaint.current();
  }, [strokes]);

  return (
    <>
      <div className="paper-surface" ref={surface}>
        <div className="paper-leaf" ref={leaf} style={{ width: PAPER_WIDTH, height: PAPER_HEIGHT }}>
          {children}
        </div>
        <canvas ref={canvas} />
        <canvas ref={liveCanvas} />
      </div>
      {zoom !== 1 && (
        <button
          className="paper-chip paper-zoom n"
          aria-label={`缩放 ${Math.round(zoom * 100)}%，恢复 100%`}
          type="button"
          onClick={() => resetZoom.current()}
        >
          {Math.round(zoom * 100)}%
        </button>
      )}
    </>
  );
}
