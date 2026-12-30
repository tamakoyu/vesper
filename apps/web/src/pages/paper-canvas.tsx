import { type ReactNode, type RefObject, useLayoutEffect, useRef } from "react";
import { flushSync } from "react-dom";
import { lanReload } from "../api.ts";
import { drawStrokes, type Stroke, strokeVisible, visibleInk } from "../ink.ts";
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
import type { EndReason, PaperTrace } from "../paper-trace.ts";
import { Drawing } from "./paper-drawing.ts";

export interface PaperCamera {
  saved?: { view: PaperView; viewport: Viewport; dock: Dock };
}
interface Props {
  children: ReactNode;
  camera: PaperCamera;
  trace: RefObject<PaperTrace | null>;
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
  suspended: boolean;
  busy: boolean;
  session: boolean;
  readOnly: boolean;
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
const PREVIEW_SEGMENTS = 12_000;
const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

export function PaperCanvas(props: Props) {
  const {
    session,
    readOnly,
    camera,
    trace,
    shape,
    settings,
    rulerOn,
    selection,
    strokes,
    busy,
    suspended,
  } = props;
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
    if (!el || !page || !cv || !ctx || !live || !liveCtx || !print || !rule || !sel || !overlay)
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
    let lastSample = 0;
    let lostTimer: ReturnType<typeof setTimeout> | undefined;
    let ending = false;
    // 仅为未收到真实 up/cancel 的接触保留续写资格。
    const resumable = new Set<number>();
    // 只有丢捕获和掌触解锁允许从上一段末点连线。
    let tail: { id: number; point: number[]; settings: Settings } | null = null;
    let pendingText: number | null = null;
    const targets = new Map<number, Element>();
    let selecting: number | null = null;
    const releaseReload = session
      ? watchActiveStroke(() => drawing?.snapshot())
      : lanReload.blockWhile(() => !!drawing);
    let pinch:
      | (NonNullable<ReturnType<typeof touchPair>> & { view: PaperView; angle0: number })
      | null = null;
    let gesture: { view: PaperView; point: Point } | null = null;
    let trail: Trail[] = [];
    let onRule = false;
    let paintedInk: Stroke[] | undefined;
    let paintedView: PaperView | undefined;

    let shownView: PaperView | undefined;
    let segments = 0;
    let refine: ReturnType<typeof setTimeout> | undefined;
    // 底图四边各留一段可平移区域，超出时当帧补齐。临时层仍按视口大小绘制。
    const margin = 96;
    function clear(g: CanvasRenderingContext2D, layer: HTMLCanvasElement) {
      const pad = layer === cv ? margin : 0;
      const dx = layer.width / (viewport.width + 2 * pad),
        dy = layer.height / (viewport.height + 2 * pad),
        scale = paperScale(view);
      g.resetTransform();
      g.clearRect(0, 0, layer.width, layer.height);
      g.setTransform(dx * scale, 0, 0, dy * scale, dx * (view.x + pad), dy * (view.y + pad));
    }

    function paintBase(
      g: CanvasRenderingContext2D,
      layer: HTMLCanvasElement,
      ink: Stroke[],
      exact: boolean,
    ) {
      if (paintedView === view && paintedInk === ink) {
        if (layer.style.transform) layer.style.transform = "";
        return;
      }
      clearTimeout(refine);
      refine = undefined;
      if (!exact && !drawing && paintedView && paintedInk === ink && segments >= PREVIEW_SEGMENTS) {
        const ratio = view.zoom / paintedView.zoom;
        const x = view.x + margin - (paintedView.x + margin) * ratio;
        const y = view.y + margin - (paintedView.y + margin) * ratio;
        const covers = (offset: number, size: number) =>
          offset <= margin && offset + (size + 2 * margin) * ratio >= size + margin;
        if (covers(x, viewport.width) && covers(y, viewport.height)) {
          layer.style.transform = `translate(${x}px,${y}px) scale(${ratio})`;
          refine = setTimeout(() => paint(true), 85);
          return;
        }
      }
      layer.style.transform = "";
      const last = ink.at(-1);
      const append =
        paintedView === view &&
        paintedInk &&
        last &&
        last[0]?.[5] !== 3 &&
        ink.length === paintedInk.length + 1 &&
        paintedInk.every((s, i) => s === ink[i]);
      if (!append) {
        clear(g, layer);
        segments = 0;
      }
      const scale = paperScale(view);
      const visible = visibleInk(append && last ? [last] : ink, {
        x: -(view.x + margin) / scale,
        y: -(view.y + margin) / scale,
        width: (viewport.width + 2 * margin) / scale,
        height: (viewport.height + 2 * margin) / scale,
      });
      drawStrokes(g, visible, pen, red);
      // 只计算与视口相交的笔画，四边预绘的笔迹不算进阈值。
      const screen = {
        x: -view.x / scale,
        y: -view.y / scale,
        width: viewport.width / scale,
        height: viewport.height / scale,
      };
      for (const s of visible) {
        if (segments >= PREVIEW_SEGMENTS) break;
        if (strokeVisible(s, screen)) segments += Math.max(1, s.length - 1);
      }
      paintedInk = ink;
      paintedView = view;
    }

    function paint(exact = false) {
      if (!el || !page || !ctx || !cv || !liveCtx || !live || !print || !sel || !viewport.width)
        return;
      const ink = drawing?.ink ?? latest.current.strokes;
      const scale = paperScale(view),
        px = 1 / scale;
      if (shownView !== view) {
        shownView = view;
        page.style.transform = `translate(${view.x}px,${view.y}px) scale(${scale})`;
        let step = 24 * view.zoom;
        while (step < 14) step *= 2;
        el.style.backgroundSize = `${step}px ${step}px`;
        el.style.backgroundPosition = `${view.x - step / 2}px ${view.y - step / 2}px`;
        if (percent) percent.textContent = `${Math.round(view.zoom * 100)}%`;
      }
      paintBase(ctx, cv, ink, exact);
      if (homeButton) {
        const x = view.x + 64 * scale,
          y = view.y + 88 * scale;
        const lost =
          y + printHeight * scale < 100 ||
          y > viewport.height - 60 ||
          x + 872 * scale < 160 ||
          x > viewport.width - 60;
        if (homeButton.hidden !== (!lost && !back)) homeButton.hidden = !lost && !back;
        const label = back && !lost ? "回到刚才" : "看题";
        if (homeButton.textContent !== label) homeButton.textContent = label;
      }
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
      if (sel.hidden !== (!!drawing || !selected.length))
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
      tail = null;
      if (!el || !cv || !live) return;
      const next = { width: el.clientWidth, height: el.clientHeight };
      if (!next.width || !next.height) return;
      cancelAnimationFrame(anim);
      const saved = viewport.width ? { view, viewport, dock } : camera.saved;
      viewport = next;
      view = saved ? resizePaper(saved.view, saved.viewport, next, saved.dock, dock) : home();
      if (back && saved) back = resizePaper(back, saved.viewport, next, saved.dock, dock);
      resetTouches();
      const dpr = devicePixelRatio || 1;
      live.width = Math.round(next.width * dpr);
      live.height = Math.round(next.height * dpr);
      cv.style.transformOrigin = "0 0";
      cv.style.left = cv.style.top = `-${margin}px`;
      cv.style.width = `${next.width + 2 * margin}px`;
      cv.style.height = `${next.height + 2 * margin}px`;
      cv.width = Math.round((next.width + 2 * margin) * dpr);
      cv.height = Math.round((next.height + 2 * margin) * dpr);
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
      tail = null;
      view = next;
      schedulePaint();
    }
    // 动画回调已在帧内，直接绘制，避免笔尖命中尚未显示的下一帧坐标。
    function animateView(next: PaperView) {
      tail = null;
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

    function resetTouches() {
      touches.clear();
      targets.clear();
      pendingText = null;
      selecting = null;
      trail = [];
      onRule = false;
      pinch = null;
      gesture = null;
    }

    function forgetTouch(id: number) {
      targets.delete(id);
      if (pendingText === id) pendingText = null;
      if (selecting === id) selecting = null;
      if (!touches.delete(id)) return;
      pinch = null;
      trail = [];
      if (!touches.size) onRule = false;
    }

    function pruneTouches() {
      for (const [id, target] of targets) if (!el?.contains(target)) forgetTouch(id);
    }

    function checkSelection() {
      if (touches.size !== 1 || onRule) return;
      const id = touches.keys().next().value;
      if (id === undefined) return;
      const field = targets.get(id)?.closest("[data-typo-field]");
      const sel = getSelection();
      if (field && sel && !sel.isCollapsed && field.contains(sel.anchorNode)) {
        touches.delete(id);
        pendingText = null;
        selecting = id;
        trail = [];
      }
    }

    // 入口同时用于真实结束和丢事件恢复。事件内同步交回，下一笔立即读到
    // 最新墨迹、工具和撤销记录。挂起时已在 React 提交阶段，不嵌套 flushSync。
    function endDrawing(reason: EndReason, e?: PointerEvent, inLayout = false) {
      const active = drawing;
      if (!active || ending) return;
      const canResume =
        reason === "lost" ||
        reason === "palm" ||
        reason === "hover" ||
        reason === "replace" ||
        reason === "error";
      ending = true;
      try {
        if (reason === "busy" || reason === "discard") return;
        if (e?.type === "pointerup")
          active.sampleEnd(local(e), e.pointerType === "mouse" ? 0.5 : e.pressure, view, ruler);
        const next = active.finish();
        if (active.live.length) back = null;
        const commit = () => {
          latest.current.onChange(next, active.selection);
          if (active.shape) latest.current.onShape();
        };
        if (inLayout) commit();
        else flushSync(commit);
        const stroke = active.live[0];
        const last = stroke?.at(-1);
        if (
          (reason === "lost" || reason === "palm") &&
          !active.shape &&
          stroke?.[0] &&
          last &&
          active.settings === latest.current.settings
        ) {
          tail = {
            id: active.id,
            settings: active.settings,
            point: [...last.slice(0, 3), ...stroke[0].slice(3)],
          };
        }
      } catch (error) {
        reason = "error";
        console.error("纸面收笔失败", error);
      } finally {
        clearTimeout(lostTimer);
        lostTimer = undefined;
        if (canResume) resumable.add(active.id);
        if (trace.current) {
          const points =
            active.loop?.length ?? active.live.reduce((n, stroke) => n + stroke.length, 0);
          trace.current.end(active.id, reason, points);
        }
        drawing = null;
        ending = false;
        overlay?.removeAttribute("data-pen-active");
        lanReload.changed();
        schedulePaint();
      }
    }

    function waitForContact() {
      clearTimeout(lostTimer);
      lostTimer = setTimeout(() => endDrawing("lost"), 250);
    }

    function suspend(inLayout = false) {
      endDrawing("suspend", undefined, inLayout);
      tail = null;
      resetTouches();
      resumable.clear();
      cancelAnimationFrame(anim);
    }

    function startStroke(e: PointerEvent, p: Point, seed?: number[]) {
      tail = null;
      cancelAnimationFrame(anim);
      resetTouches();
      resumable.delete(e.pointerId);
      try {
        if (paintedView !== view) paint(true);
        latest.current.onInteract();
        const active = new Drawing(e.pointerId, p, view, ruler, latest.current, seed);
        const pressure = e.pointerType === "mouse" ? 0.5 : e.pressure;
        if (!seed) active.sample(p, pressure, view, ruler);
        else if (e.type === "pointerup") {
          active.sampleEnd(p, pressure, view, ruler);
          if (active.live[0]?.length === 1) return;
        }
        lastSample = performance.now();
        drawing = active;
        trace.current?.accept(e.pointerId, e.type !== "pointerdown");
        overlay?.setAttribute("data-pen-active", "");
        if (e.type !== "pointerup") capture(e.pointerId);
        schedulePaint();
      } catch (error) {
        if (drawing) endDrawing("discard");
        else trace.current?.reject(e.pointerId, "error");
        console.error("纸面落笔失败", error);
      }
    }

    function down(e: PointerEvent) {
      // 纸面刚打开时对话框还没排版，尺寸通知可能晚到，不能让头几笔落空。
      if (!viewport.width) resize();
      if (latest.current.busy || latest.current.suspended || !viewport.width) {
        if (e.pointerType !== "touch")
          trace.current?.reject(
            e.pointerId,
            latest.current.busy ? "busy" : latest.current.suspended ? "suspend" : "size",
          );
        return;
      }
      if (e.pointerType !== "touch" && e.button !== 0)
        return trace.current?.reject(e.pointerId, "button");
      const primary = (e.pointerType === "pen" || e.pointerType === "mouse") && e.button === 0;
      if (!primary && e.pointerType !== "touch") return;
      if (drawing) {
        if (!primary) return;
        endDrawing("replace");
      }
      cancelAnimationFrame(anim);
      const p = local(e);
      if (
        readOnly ||
        e.pointerType === "touch" ||
        (e.pointerType === "mouse" && rulerSide(ruler, p, -14))
      ) {
        pruneTouches();
        forgetTouch(e.pointerId);
        if (selecting !== null) forgetTouch(selecting);
        if (touches.size >= 2) return;
        latest.current.onInteract();
        gesture = null;
        const target = e.target as Element;
        const onText = target.closest("[data-typo-field]");
        targets.set(e.pointerId, target);
        touches.set(e.pointerId, p);
        if (touches.size === 1) {
          onRule = !!rulerSide(ruler, p, 0);
          trail = [];
        }
        const pair = touchPair(touches);
        if (pair) pinch = { ...pair, view, angle0: ruler?.a ?? 0 };
        pendingText = onText && !pair && !onRule ? e.pointerId : null;
        if (pendingText === null) capture(e.pointerId);
        return;
      }
      e.preventDefault();
      startStroke(e, p);
    }

    function move(e: PointerEvent) {
      if (latest.current.suspended || latest.current.busy) return;
      if (tail?.id === e.pointerId && !e.buttons) tail = null;
      if (
        !drawing &&
        resumable.has(e.pointerId) &&
        e.buttons & 1 &&
        (e.pointerType === "pen" || e.pointerType === "mouse")
      ) {
        const seed = tail?.id === e.pointerId ? tail.point : undefined;
        startStroke(e, local(e), seed);
        if (!seed) return;
      }
      if (drawing?.id === e.pointerId) {
        if (!e.buttons) return endDrawing("hover");
        try {
          const r = el?.getBoundingClientRect();
          const samples = e.getCoalescedEvents?.();
          for (const ev of samples?.length ? samples : [e])
            drawing.sample(
              { x: ev.clientX - (r?.left ?? 0), y: ev.clientY - (r?.top ?? 0) },
              e.pointerType === "mouse" ? 0.5 : ev.pressure,
              view,
              ruler,
            );
          lastSample = performance.now();
          // 捕获虽丢，后续采样已证实仍在接触。此后停笔思考不应截断这一笔。
          clearTimeout(lostTimer);
          lostTimer = undefined;
          schedulePaint();
        } catch (error) {
          endDrawing("error");
          console.error("纸面采样失败", error);
        }
        return;
      }
      const target = targets.get(e.pointerId);
      if (drawing || !target) return;
      if (!el?.contains(target)) return forgetTouch(e.pointerId);
      checkSelection();
      if (selecting === e.pointerId) {
        if (getSelection()?.isCollapsed !== false) {
          selecting = null;
          touches.set(e.pointerId, local(e));
        }
        return;
      }
      const before = touches.get(e.pointerId);
      if (!before) return;
      const point = local(e);
      if (pendingText === e.pointerId) {
        // 长按选字前的轻微抖动不挪动题面。
        if (Math.hypot(point.x - before.x, point.y - before.y) < 6) return;
        pendingText = null;
      }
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
    function finish(e: PointerEvent) {
      resumable.delete(e.pointerId);
      if (tail?.id === e.pointerId) {
        const seed = tail.point;
        tail = null;
        if (
          !drawing &&
          e.type === "pointerup" &&
          !latest.current.busy &&
          !latest.current.suspended
        ) {
          startStroke(e, local(e), seed);
          return endDrawing("up");
        }
      }
      if (drawing?.id === e.pointerId)
        return endDrawing(e.type === "pointerup" ? "up" : "cancel", e);
      if (targets.has(e.pointerId)) {
        const inertia = !pinch && !onRule && e.type === "pointerup" && trail.length > 2;
        if (inertia) {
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
        forgetTouch(e.pointerId);
      }
    }
    function wheel(e: WheelEvent) {
      e.preventDefault();
      if (latest.current.busy || drawing || touches.size || gesture) return;
      cancelAnimationFrame(anim);
      latest.current.onInteract();
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? viewport.height : 1;
      const pos = local(e);
      if (ruler && rulerSide(ruler, pos, 0)) {
        ruler.a = turn(ruler.a + e.deltaY * unit * 0.003);
        return placeRuler();
      }
      if (e.ctrlKey)
        updateView(zoomPaper(view, viewport, view.zoom * Math.exp(-e.deltaY * unit * 0.01), pos));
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
    const globalOptions = { ...options, capture: true };
    // 活动笔期间按钮不参与命中，手掌也可能落到笔盘容器而非 surface。
    overlay.addEventListener(
      "pointerdown",
      (e) => {
        if (e.pointerType !== "touch" || !drawing) return;
        e.preventDefault();
        e.stopPropagation();
        if (performance.now() - lastSample >= 1500) endDrawing("palm");
      },
      globalOptions,
    );
    // 同一编号被按钮、拖柄等复用后，不再属于上一次书写。
    document.addEventListener(
      "pointerdown",
      (e) => {
        if (e.pointerType !== "touch" || tail?.id === e.pointerId) tail = null;
        resumable.delete(e.pointerId);
      },
      globalOptions,
    );
    document.addEventListener("pointermove", move, globalOptions);
    document.addEventListener("pointerup", finish, globalOptions);
    document.addEventListener("pointercancel", finish, globalOptions);
    document.addEventListener(
      "lostpointercapture",
      (e) => {
        if (e.target !== el && e.target !== document) return;
        if (drawing?.id === e.pointerId) waitForContact();
        else forgetTouch(e.pointerId);
      },
      globalOptions,
    );
    document.addEventListener("selectionchange", checkSelection, options);
    document.addEventListener(
      "visibilitychange",
      () => {
        if (document.hidden) suspend();
      },
      options,
    );
    window.addEventListener(
      "pagehide",
      (e) => {
        suspend();
        // 整页刷新不一定卸载纸面，进入往返缓存则保留监听。
        if (!e.persisted) trace.current?.stop();
      },
      options,
    );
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
    const fields = new MutationObserver(pruneTouches);
    fields.observe(print, { subtree: true, childList: true });
    const themeObserver = new MutationObserver(readColors);
    themeObserver.observe(document.documentElement, {
      attributeFilter: ["data-theme", "data-mode"],
    });
    percent?.addEventListener("click", () => fly(zoomPaper(view, viewport, 1, center())), options);
    homeButton?.addEventListener(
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
        if (!readOnly && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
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
      if (!ending && drawing && (current.busy || !drawing.rebase(current.strokes)))
        endDrawing(current.busy ? "busy" : "discard", undefined, true);
      if (
        current.busy ||
        current.shape ||
        current.settings !== tail?.settings ||
        current.rulerOn !== !!ruler
      )
        tail = null;
      if (current.suspended) suspend(true);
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
      clearTimeout(refine);
      clearTimeout(lostTimer);
      sizeObserver.disconnect();
      printObserver.disconnect();
      fields.disconnect();
      themeObserver.disconnect();
      overlay.removeAttribute("data-pen-active");
      cancelAnimationFrame(frame);
      cancelAnimationFrame(anim);
      releaseReload();
    };
  }, [session, camera, trace, readOnly]);

  useLayoutEffect(() => {
    void shape;
    void settings;
    void rulerOn;
    void selection;
    void strokes;
    void busy;
    void suspended;
    refresh.current();
  }, [shape, settings, rulerOn, selection, strokes, busy, suspended]);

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
      {!readOnly && (
        <div className="paper-zoom paper-cap paper-float">
          <button type="button" ref={look} hidden disabled={busy}>
            看题
          </button>
          <button type="button" ref={zoom} className="n" aria-label="恢复 100%" disabled={busy} />
        </div>
      )}
    </>
  );
}
