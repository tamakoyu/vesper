import { type ReactNode, useLayoutEffect, useRef } from "react";
import { lanReload } from "../api.ts";
import { drawStrokes, type Stroke, visibleInk } from "../ink.ts";
import { watchActiveStroke } from "../paper-channel.ts";
import {
  type Dock,
  homePaper,
  type PaperView,
  type Point,
  paperScale,
  resizePaper,
  type Viewport,
  zoomPaper,
} from "../paper-geometry.ts";
import {
  type Ruler,
  rulerSide,
  type Settings,
  type Shape,
  selectionBox,
  turn,
} from "../paper-tools.ts";
import { Drawing } from "./paper-drawing.ts";

export interface PaperCamera {
  saved?: { view: PaperView; viewport: Viewport; dock: Dock };
}
interface Props {
  children: ReactNode;
  camera: PaperCamera;
  settings: Settings;
  rulerOn: boolean;
  shape: Shape | null;
  strokes: Stroke[];
  selection: Stroke[];
  onChange: (next: Stroke[], selection: Stroke[]) => void;
  onInteract: () => void;
  onShape: () => void;
  onCopy: () => void;
  onDelete: () => void;
  onTravel: (direction: "undo" | "redo") => void;
  busy: boolean;
  session: boolean;
}

function touchPair(touches: Map<number, Point>) {
  const [a, b] = touches.values();
  if (!a || !b) return null;
  return {
    point: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
    distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
    angle: Math.atan2(b.y - a.y, b.x - a.x),
  };
}
type Trail = Point & { t: number };
const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

export function PaperCanvas(props: Props) {
  const { session, camera, settings, rulerOn, selection, strokes, busy } = props;
  const surface = useRef<HTMLDivElement>(null);
  const leaf = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const liveCanvas = useRef<HTMLCanvasElement>(null);
  const rulerEl = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const zoom = useRef<HTMLButtonElement>(null);
  const look = useRef<HTMLButtonElement>(null);
  const latest = useRef(props);
  latest.current = props;
  const refresh = useRef<() => void>(() => {});

  useLayoutEffect(() => {
    const el = surface.current,
      page = leaf.current,
      cv = canvas.current,
      live = liveCanvas.current;
    const ctx = cv?.getContext("2d"),
      liveCtx = live?.getContext("2d");
    const overlay = el?.closest("dialog");
    const print = page?.querySelector("section");
    const rule = rulerEl.current,
      sel = menu.current,
      percent = zoom.current,
      homeButton = look.current;
    if (
      !el ||
      !page ||
      !cv ||
      !ctx ||
      !live ||
      !liveCtx ||
      !print ||
      !rule ||
      !sel ||
      !percent ||
      !homeButton ||
      !overlay
    )
      return;
    let viewport: Viewport = { width: 0, height: 0 };
    let dock: Dock = latest.current.settings;
    const home = () => homePaper(viewport, dock);
    const center = () => ({ x: viewport.width / 2, y: viewport.height / 2 });
    let view = home();
    let back: PaperView | null = null;
    let printHeight = print.offsetHeight;
    let ruler: Ruler | null = null;
    let pen = "",
      red = "",
      guide = "";
    let frame = 0,
      anim = 0;
    const touches = new Map<number, Point>();
    let drawing: Drawing | null = null;
    const releaseReload = session ? watchActiveStroke(() => drawing?.snapshot()) : undefined;
    let pinch:
      | (NonNullable<ReturnType<typeof touchPair>> & { view: PaperView; angle0: number })
      | null = null;
    let gesture: { view: PaperView; point: Point } | null = null;
    let trail: Trail[] = [];
    let onRule = false;
    let paintedInk: Stroke[] | undefined;
    let paintedView: PaperView | undefined;

    function clear(g: CanvasRenderingContext2D, layer: HTMLCanvasElement) {
      const dx = layer.width / viewport.width,
        dy = layer.height / viewport.height,
        scale = paperScale(view);
      g.resetTransform();
      g.clearRect(0, 0, layer.width, layer.height);
      g.setTransform(dx * scale, 0, 0, dy * scale, dx * view.x, dy * view.y);
    }

    function paint() {
      if (
        !el ||
        !page ||
        !ctx ||
        !cv ||
        !liveCtx ||
        !live ||
        !print ||
        !sel ||
        !percent ||
        !homeButton ||
        !viewport.width
      )
        return;
      const ink = drawing?.ink ?? latest.current.strokes;
      const scale = paperScale(view),
        px = 1 / scale;
      if (paintedView !== view) {
        page.style.transform = `translate(${view.x}px,${view.y}px) scale(${scale})`;
        let step = 24 * view.zoom;
        while (step < 14) step *= 2;
        el.style.backgroundSize = `${step}px ${step}px`;
        el.style.backgroundPosition = `${view.x - step / 2}px ${view.y - step / 2}px`;
        percent.textContent = `${Math.round(view.zoom * 100)}%`;
      }
      if (paintedView !== view || paintedInk !== ink) {
        clear(ctx, cv);
        const visible = visibleInk(ink, {
          x: -view.x * px,
          y: -view.y * px,
          width: viewport.width * px,
          height: viewport.height * px,
        });
        drawStrokes(ctx, visible, pen, red);
        paintedInk = ink;
        paintedView = view;
      }
      const x = view.x + 64 * scale,
        y = view.y + 88 * scale;
      const lost =
        y + printHeight * scale < 100 ||
        y > viewport.height - 60 ||
        x + 872 * scale < 160 ||
        x > viewport.width - 60;
      homeButton.hidden = !lost && !back;
      const label = back && !lost ? "回到刚才" : "看题";
      if (homeButton.textContent !== label) homeButton.textContent = label;
      clear(liveCtx, live);
      // 荧光笔预览也从底层透出，抬笔后并入按工具分层的底图。
      live.style.zIndex = drawing?.live[0]?.[0]?.[5] === 3 ? "0" : "2";
      if (drawing?.live.length) drawStrokes(liveCtx, drawing.live, pen, red);
      liveCtx.strokeStyle = guide;
      liveCtx.lineWidth = 1.2 * px;
      if (drawing?.erase) {
        liveCtx.beginPath();
        liveCtx.arc(drawing.erase.x, drawing.erase.y, drawing.settings.eraser * px, 0, Math.PI * 2);
        liveCtx.stroke();
      }
      if (drawing?.loop) {
        liveCtx.lineWidth = 1.5 * px;
        liveCtx.setLineDash([6 * px, 5 * px]);
        liveCtx.beginPath();
        for (const p of drawing.loop) liveCtx.lineTo(p.x, p.y);
        liveCtx.stroke();
        liveCtx.setLineDash([]);
      }
      const selected = drawing?.selection ?? latest.current.selection;
      sel.hidden = !!drawing || !selected.length;
      if (selected.length) {
        const b = selectionBox(selected);
        liveCtx.setLineDash([5 * px, 4 * px]);
        liveCtx.strokeRect(b.left, b.top, b.right - b.left, b.bottom - b.top);
        liveCtx.setLineDash([]);
        if (!sel.hidden) {
          const left = !dock.hidden && !dock.right ? 220 : 90,
            right = !dock.hidden && dock.right ? 220 : 90;
          sel.style.left = `${Math.max(left, Math.min(viewport.width - right, ((b.left + b.right) * scale) / 2 + view.x))}px`;
          sel.style.top = `${Math.max(120, Math.min(viewport.height - 130, b.top * scale + view.y - 10))}px`;
        }
      }
    }
    function schedulePaint() {
      if (!frame)
        frame = requestAnimationFrame(() => {
          frame = 0;
          paint();
        });
    }
    function placeRuler() {
      if (!rule) return;
      rule.hidden = !ruler;
      if (!ruler) return;
      rule.style.transform = `translate(${ruler.x}px,${ruler.y}px) rotate(${ruler.a}rad)`;
      const label = rule.querySelector("b");
      if (label)
        label.textContent = `${((Math.round((-ruler.a * 180) / Math.PI) % 180) + 180) % 180}°`;
    }
    function resize() {
      if (!el || !cv || !live) return;
      const next = { width: el.clientWidth, height: el.clientHeight };
      if (!next.width || !next.height) return;
      cancelAnimationFrame(anim);
      const saved = viewport.width ? { view, viewport, dock } : camera.saved;
      viewport = next;
      view = saved ? resizePaper(saved.view, saved.viewport, next, saved.dock, dock) : home();
      if (back && saved) back = resizePaper(back, saved.viewport, next, saved.dock, dock);
      touches.clear();
      pinch = null;
      gesture = null;
      const dpr = devicePixelRatio || 1;
      cv.width = live.width = Math.round(next.width * dpr);
      cv.height = live.height = Math.round(next.height * dpr);
      if (ruler) {
        ruler.x = Math.min(next.width, ruler.x);
        ruler.y = Math.min(next.height, ruler.y);
        placeRuler();
      }
      paintedInk = undefined;
      paint();
    }
    function readColors() {
      if (!el) return;
      const style = getComputedStyle(el);
      pen = style.color;
      red = style.getPropertyValue("--pen-red").trim();
      guide = style.getPropertyValue("--ink2").trim();
      paintedInk = undefined;
      schedulePaint();
    }
    function updateView(next: PaperView) {
      view = next;
      schedulePaint();
    }
    // 动画回调已在帧内，直接绘制，避免笔尖命中尚未显示的下一帧坐标。
    function animateView(next: PaperView) {
      view = next;
      cancelAnimationFrame(frame);
      frame = 0;
      paint();
    }
    function fly(to: PaperView) {
      cancelAnimationFrame(anim);
      if (reduced()) return updateView(to);
      const from = view,
        t0 = performance.now();
      const step = (t: number) => {
        const k = Math.min(1, Math.max(0, (t - t0) / 280)),
          e = 1 - (1 - k) ** 3;
        animateView(
          k === 1
            ? to
            : {
                x: from.x + (to.x - from.x) * e,
                y: from.y + (to.y - from.y) * e,
                zoom: from.zoom + (to.zoom - from.zoom) * e,
              },
        );
        if (k < 1) anim = requestAnimationFrame(step);
      };
      anim = requestAnimationFrame(step);
    }
    function glide(vx: number, vy: number) {
      if (reduced()) return;
      let last = performance.now();
      const step = (t: number) => {
        const dt = Math.max(0, Math.min(32, t - last));
        last = t;
        animateView({ ...view, x: view.x + vx * dt, y: view.y + vy * dt });
        const f = 0.994 ** dt;
        vx *= f;
        vy *= f;
        if (Math.hypot(vx, vy) > 0.02) anim = requestAnimationFrame(step);
      };
      anim = requestAnimationFrame(step);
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

    function down(e: PointerEvent) {
      if (drawing && e.pointerType === "touch") e.preventDefault();
      if (latest.current.busy || !viewport.width || drawing) return;
      cancelAnimationFrame(anim);
      const onText = e.target instanceof Element && !!e.target.closest("[data-typo-field]");
      const p = local(e);
      if (e.pointerType === "touch" || (e.pointerType === "mouse" && rulerSide(ruler, p, -14))) {
        if (touches.size >= 2) return;
        latest.current.onInteract();
        gesture = null;
        touches.set(e.pointerId, p);
        if (touches.size === 1) {
          onRule = !!rulerSide(ruler, p, 0);
          trail = [];
        }
        const pair = touchPair(touches);
        if (pair) pinch = { ...pair, view, angle0: ruler?.a ?? 0 };
        if (!onText || pair || onRule) capture(e.pointerId);
        return;
      }
      if (e.button !== 0 || (e.pointerType !== "pen" && e.pointerType !== "mouse")) return;
      e.preventDefault();
      latest.current.onInteract();
      // 清空后只有新的 pointerdown 能加入触摸表，写字时落下的手掌抬笔后也不会开始平移。
      touches.clear();
      pinch = null;
      gesture = null;
      capture(e.pointerId);
      overlay?.setAttribute("data-pen-active", "");
      drawing = new Drawing(e.pointerId, p, view, ruler, latest.current);
      drawing.sample(p, e.pointerType === "mouse" ? 0.5 : e.pressure, view, ruler);
      schedulePaint();
    }
    function move(e: PointerEvent) {
      if (drawing?.id === e.pointerId) {
        const samples = e.getCoalescedEvents?.();
        for (const ev of samples?.length ? samples : [e])
          drawing.sample(local(ev), e.pointerType === "mouse" ? 0.5 : ev.pressure, view, ruler);
        schedulePaint();
        return;
      }
      const before = touches.get(e.pointerId);
      if (drawing || !before) return;
      if (
        touches.size === 1 &&
        !onRule &&
        getSelection()?.isCollapsed === false &&
        e.target instanceof Element &&
        e.target.closest("[data-typo-field]")
      )
        return;
      const point = local(e);
      touches.set(e.pointerId, point);
      const pair = touchPair(touches);
      const dx = point.x - before.x,
        dy = point.y - before.y;
      if (onRule && ruler) {
        if (pinch && pair) ruler.a = turn(pinch.angle0 + pair.angle - pinch.angle);
        ruler.x += dx / touches.size;
        ruler.y += dy / touches.size;
        return placeRuler();
      }
      if (pinch && pair) {
        updateView(
          zoomPaper(
            pinch.view,
            viewport,
            (pinch.view.zoom * pair.distance) / pinch.distance,
            pinch.point,
            pair.point,
          ),
        );
      } else {
        updateView({ ...view, x: view.x + dx, y: view.y + dy });
        trail.push({ ...point, t: performance.now() });
        if (trail.length > 6) trail.shift();
      }
    }
    function endDrawing() {
      drawing = null;
      overlay?.removeAttribute("data-pen-active");
      if (releaseReload) lanReload.changed();
      schedulePaint();
    }
    function finish(e: PointerEvent) {
      if (touches.delete(e.pointerId)) {
        if (pinch) {
          pinch = null;
          trail = [];
        } else if (!onRule && e.type === "pointerup" && trail.length > 2) {
          const a = trail[0],
            b = trail.at(-1);
          if (
            a &&
            b &&
            b.t > a.t &&
            performance.now() - b.t < 50 &&
            Math.hypot(b.x - a.x, b.y - a.y) > 8
          )
            glide((b.x - a.x) / (b.t - a.t), (b.y - a.y) / (b.t - a.t));
        }
        return;
      }
      if (drawing?.id !== e.pointerId) return;
      const active = drawing;
      if ((active.erase || active.shape || active.moving) && e.type === "pointerup")
        active.sample(local(e), e.pressure, view, ruler);
      if (active.original === latest.current.strokes && !latest.current.busy) {
        const next = active.finish();
        if (active.live.length) back = null;
        latest.current.onChange(next, active.selection);
        if (active.shape) latest.current.onShape();
      }
      endDrawing();
    }
    function wheel(e: WheelEvent) {
      e.preventDefault();
      if (latest.current.busy || drawing || touches.size || gesture) return;
      cancelAnimationFrame(anim);
      latest.current.onInteract();
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? viewport.height : 1;
      if (ruler && rulerSide(ruler, local(e), 0)) {
        ruler.a = turn(ruler.a + e.deltaY * unit * 0.003);
        return placeRuler();
      }
      if (e.ctrlKey)
        updateView(
          zoomPaper(view, viewport, view.zoom * Math.exp(-e.deltaY * unit * 0.01), local(e)),
        );
      else updateView({ ...view, x: view.x - e.deltaX * unit, y: view.y - e.deltaY * unit });
    }
    // Safari 的触控板捏合也可能发 GestureEvent。屏幕上的双指交给 Pointer Events。
    function gestureStart(event: Event) {
      event.preventDefault();
      if (latest.current.busy || drawing || touches.size) return;
      cancelAnimationFrame(anim);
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
    const printObserver = new ResizeObserver(() => {
      printHeight = print.offsetHeight;
      schedulePaint();
    });
    printObserver.observe(print);
    const themeObserver = new MutationObserver(readColors);
    themeObserver.observe(document.documentElement, {
      attributeFilter: ["data-theme", "data-mode"],
    });
    percent.addEventListener("click", () => fly(zoomPaper(view, viewport, 1, center())), options);
    homeButton.addEventListener(
      "click",
      () => {
        if (back && homeButton.textContent === "回到刚才") {
          const to = back;
          back = null;
          fly(to);
        } else {
          back = view;
          fly(home());
        }
      },
      options,
    );
    overlay.addEventListener(
      "keydown",
      (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
          e.preventDefault();
          if (!drawing) latest.current.onTravel(e.shiftKey ? "redo" : "undo");
        }
      },
      options,
    );
    readColors();
    resize();
    refresh.current = () => {
      const current = latest.current;
      if (drawing && (drawing.original !== current.strokes || current.busy)) endDrawing();
      if (dock.right !== current.settings.right || dock.hidden !== current.settings.hidden) {
        cancelAnimationFrame(anim);
        view = resizePaper(view, viewport, viewport, dock, current.settings);
        dock = current.settings;
      }
      if (current.rulerOn !== !!ruler) {
        ruler = current.rulerOn ? { x: center().x + 40, y: center().y, a: 0 } : null;
        placeRuler();
      }
      schedulePaint();
    };
    return () => {
      if (viewport.width) camera.saved = { view, viewport, dock };
      listeners.abort();
      sizeObserver.disconnect();
      printObserver.disconnect();
      themeObserver.disconnect();
      overlay.removeAttribute("data-pen-active");
      cancelAnimationFrame(frame);
      cancelAnimationFrame(anim);
      releaseReload?.();
    };
  }, [session, camera]);

  useLayoutEffect(() => {
    void settings;
    void rulerOn;
    void selection;
    void strokes;
    void busy;
    refresh.current();
  }, [settings, rulerOn, selection, strokes, busy]);

  return (
    <>
      <div className="paper-surface" ref={surface}>
        <div className="paper-leaf" ref={leaf}>
          {props.children}
        </div>
        <canvas ref={canvas} />
        <canvas ref={liveCanvas} />
        <div className="paper-ruler" ref={rulerEl} hidden>
          <b />
        </div>
      </div>
      <div className="paper-selection paper-cap paper-float" ref={menu} hidden>
        <button type="button" onClick={props.onCopy} disabled={busy}>
          复制
        </button>
        <button type="button" onClick={props.onDelete} disabled={busy}>
          删除
        </button>
      </div>
      <div className="paper-zoom paper-cap paper-float">
        <button type="button" ref={look} hidden disabled={busy}>
          看题
        </button>
        <button type="button" ref={zoom} className="n" aria-label="恢复 100%" disabled={busy} />
      </div>
    </>
  );
}
