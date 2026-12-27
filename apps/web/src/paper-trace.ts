import { type RefObject, useEffect, useRef } from "react";
import { version } from "../../desktop/package.json";
import { authHeaders } from "./api.ts";
import type { Tool } from "./paper-tools.ts";

export type EndReason =
  | "up"
  | "cancel"
  | "lost"
  | "palm"
  | "hover"
  | "suspend"
  | "busy"
  | "replace"
  | "discard"
  | "error";
type Row = [number, string, ...number[]];
const capacity = 400;

type BoardTool = Tool | "red";
/** 只在画板挂载期间计数。小板可能同时有多块，各自只听自己的事件。 */
export function startPaperTrace(kind: "paper" | "board" | "pad" = "paper", scope?: HTMLElement) {
  const target = scope ?? document;
  const start = performance.now();
  const rows: Row[] = [];
  let cursor = 0;
  const counts = { stylus: 0, down: 0, mouse: 0, accepted: 0, ended: 0, resumed: 0 };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastUpload = -Infinity;
  const controller = new AbortController();
  const options = { capture: true, passive: true, signal: controller.signal };
  function record(code: string, ...args: number[]) {
    rows[cursor] = [Math.round(performance.now() - start), code, ...args];
    cursor = (cursor + 1) % capacity;
  }
  async function upload() {
    try {
      const path = document.querySelector<HTMLScriptElement>('script[type="module"][src]')?.src;
      const entry = path ? new URL(path).pathname.split("/").pop() : "";
      const header = {
        kind,
        version,
        entry: entry && /^[\w.-]{1,128}$/.test(entry) ? entry : "",
        ua: navigator.userAgent.slice(0, 512),
        standalone:
          !!(navigator as Navigator & { standalone?: boolean }).standalone ||
          matchMedia("(display-mode: standalone)").matches,
        secure: !!window.isSecureContext,
        coalesced: typeof window.PointerEvent?.prototype.getCoalescedEvents === "function",
        width: innerWidth,
        height: innerHeight,
        dpr: devicePixelRatio,
        tool: trace.tool,
      };
      await fetch("/api/paper/trace", {
        method: "POST",
        keepalive: true,
        referrerPolicy: "no-referrer",
        headers: { ...authHeaders(), "content-type": "application/json" },
        body: JSON.stringify({
          header,
          counts,
          events: rows.slice(cursor).concat(rows.slice(0, cursor)),
        }),
      });
    } catch {}
  }
  function abnormal() {
    if (timer !== undefined) return;
    timer = setTimeout(
      () => {
        timer = undefined;
        lastUpload = performance.now();
        void upload();
      },
      Math.max(2000, lastUpload + 10000 - performance.now()),
    );
  }

  // Safari 两路事件顺序不固定，按时间一一配对，不假定触摸编号等于指针编号。
  const pens: number[] = [];
  const waiting = new Map<ReturnType<typeof setTimeout>, number>();
  function missing() {
    record("missing");
    abnormal();
  }
  function pair(stylus: boolean) {
    const now = performance.now();
    while (pens.length && now - (pens[0] as number) > 120) pens.shift();
    if (stylus) {
      if (pens.shift() !== undefined) return;
      const timer = setTimeout(() => {
        waiting.delete(timer);
        missing();
      }, 120);
      waiting.set(timer, now);
      return;
    }
    // 主线程刚恢复，超时回调可能排在落笔之后。
    for (const [timer, time] of waiting) {
      clearTimeout(timer);
      waiting.delete(timer);
      if (now - time <= 120) return;
      missing();
    }
    pens.push(now);
  }
  function touch(e: TouchEvent) {
    let n = 0,
      direct = 0;
    for (const item of Array.from(e.changedTouches)) {
      const type = (item as Touch & { touchType?: string }).touchType;
      if (type === "stylus") n++;
      if (type === "direct") direct++;
    }
    record(e.type, n, direct);
    if (e.type === "touchstart") {
      counts.stylus += n;
      for (let i = 0; i < n; i++) pair(true);
    }
  }
  let first: number | null = null;
  function pointer(e: PointerEvent) {
    const mouse = e.pointerType === "mouse";
    if (!mouse && e.pointerType !== "pen") return;
    const id = e.pointerId;
    if (e.type === "pointermove") {
      if (first !== id) return;
      first = null;
    }
    if (e.type === "pointerdown") {
      first = id;
      if (mouse) counts.mouse++;
      else {
        counts.down++;
        pair(false);
      }
      record(
        mouse ? "mousedown" : e.type,
        id,
        e.button,
        Number(!!scope || (e.target instanceof Element && !!e.target.closest(".paper-surface"))),
      );
      return;
    }
    if (e.type === "pointercancel") abnormal();
    if (e.type !== "lostpointercapture" && first === id) first = null;
    record(mouse ? e.type.replace(/^pointer/, "mouse") : e.type, id);
  }

  for (const type of [
    "pointerdown",
    "pointermove",
    "pointerup",
    "pointercancel",
    "lostpointercapture",
  ] as const)
    target.addEventListener(type, pointer as EventListener, options);
  for (const type of ["touchstart", "touchend", "touchcancel"] as const)
    target.addEventListener(type, touch as EventListener, options);

  let interval: ReturnType<typeof setInterval> | undefined;
  function watchGap() {
    clearInterval(interval);
    if (document.hidden) return;
    let last = performance.now();
    interval = setInterval(() => {
      const now = performance.now();
      if (now - last > 500) {
        record("gap", Math.round(now - last));
        abnormal();
      }
      last = now;
    }, 200);
  }
  watchGap();
  document.addEventListener(
    "visibilitychange",
    () => {
      watchGap();
      record("visibility", Number(document.hidden));
    },
    options,
  );
  const trace = {
    tool: "pen" as BoardTool,
    accept(id: number, resume: boolean) {
      if (resume) counts.resumed++;
      else counts.accepted++;
      record(resume ? "resume" : "accept", id);
    },
    reject(id: number, reason: "busy" | "suspend" | "size" | "button" | "error") {
      record(`reject-${reason}`, id);
      abnormal();
    },
    end(id: number, reason: EndReason, points: number) {
      counts.ended++;
      record(`end-${reason}`, id, points);
      if (reason !== "up") abnormal();
    },
    stop() {
      if (controller.signal.aborted) return;
      controller.abort();
      clearInterval(interval);
      clearTimeout(timer);
      for (const pending of waiting.keys()) clearTimeout(pending);
      void upload();
    },
  };
  return trace;
}
export type PaperTrace = ReturnType<typeof startPaperTrace>;

export function useInkTrace(
  box: RefObject<HTMLElement | null>,
  kind: "board" | "pad",
  tool: BoardTool,
  drawing: RefObject<number[][] | null>,
) {
  const current = useRef<PaperTrace | null>(null);
  const active = useRef<number | null>(null);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const trace = startPaperTrace(kind, el);
    current.current = trace;
    function finish(e: PointerEvent) {
      if (active.current !== e.pointerId) return;
      const n = drawing.current?.length ?? 0;
      const reason =
        e.type === "pointercancel"
          ? "cancel"
          : e.type === "lostpointercapture"
            ? "lost"
            : n === 1
              ? "discard"
              : "up";
      trace.end(e.pointerId, reason, n);
      active.current = null;
    }
    function leave() {
      if (active.current !== null)
        trace.end(active.current, "suspend", drawing.current?.length ?? 0);
      active.current = null;
      trace.stop();
    }
    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };

    for (const type of ["pointerup", "pointercancel", "lostpointercapture"] as const)
      el.addEventListener(type, finish, options);
    window.addEventListener(
      "pagehide",
      (e) => {
        if (!e.persisted) leave();
      },
      options,
    );
    return () => {
      controller.abort();
      current.current = null;
      leave();
    };
  }, [box, kind, drawing]);
  useEffect(() => {
    if (current.current) current.current.tool = tool;
  }, [tool]);
  return (e: React.PointerEvent<HTMLElement>, disabled = false) => {
    if (e.pointerType === "touch") return false;
    if (disabled) {
      current.current?.reject(e.pointerId, "busy");
      return false;
    }
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch (error) {
      current.current?.reject(e.pointerId, "error");
      throw error;
    }
    if (active.current !== null)
      current.current?.end(active.current, "replace", drawing.current?.length ?? 0);
    active.current = e.pointerId;
    current.current?.accept(e.pointerId, false);
    return true;
  };
}
