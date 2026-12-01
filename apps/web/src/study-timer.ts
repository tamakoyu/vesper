/** 计时器（H8）：服务端走表，这里报动静、显示。电脑和 iPad 看到的是同一个表。 */
import type { TimerKind, TimerState } from "@vesper/agent";
import { useEffect, useRef, useState } from "react";
import { api, socket } from "./api.ts";
import { toast } from "./motion.tsx";

const REPORT_EVERY = 15_000;

/** 1:02:05 / 42:10 */
export function clockText(seconds: number) {
  const s = Math.max(0, Math.floor(seconds));
  const pad = (n: number) => String(n).padStart(2, "0");
  const h = Math.floor(s / 3600);
  const m = Math.floor(s / 60) % 60;
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

/** 1 小时 20 分 / 48 分 */
export function durationText(seconds: number) {
  const m = Math.max(1, Math.round(seconds / 60));
  if (m < 60) return `${m} 分`;
  return m % 60 ? `${Math.floor(m / 60)} 小时 ${m % 60} 分` : `${m / 60} 小时`;
}

/** 目标：30 分 / 2 小时 / 2 小时 15 分 */
export const targetText = (minutes: number) => durationText(minutes * 60);

export function timerText(state: TimerState, seconds: number) {
  if (state.targetMinutes === null) return clockText(seconds);
  const left = state.targetMinutes * 60 - seconds;
  if (left > 0 && left <= 600) return `还有 ${Math.ceil(left / 60)} 分`;
  return `${clockText(seconds)} / ${targetText(state.targetMinutes)}`;
}

export type TimerAction =
  | { action: "pause" | "resume" | "reclaim" | "dismiss" | "more" }
  | { action: "extend"; minutes: number };

export const timerAction = (sessionId: string, body: TimerAction) =>
  api<TimerState | null>(`/api/sessions/${encodeURIComponent(sessionId)}/timer`, {
    method: "POST",
    body,
  });

export function useStudyTimer(sessionId: string | undefined) {
  const [snap, setSnap] = useState<{ state: TimerState; at: number } | null>(null);
  const [, tick] = useState(0);
  const current = useRef<TimerState | null>(null);

  useEffect(() => {
    setSnap(null);
    current.current = null;
    if (!sessionId) return;
    const apply = (state: TimerState) => {
      const away = current.current?.awaySeconds ?? 0;
      current.current = state;
      setSnap({ state, at: performance.now() });
      if (state.awaySeconds > 0 && away === 0)
        toast(`离开了 ${durationText(state.awaySeconds)}，没算进去`, {
          action: {
            label: "算进去",
            run: () =>
              void timerAction(state.sessionId, { action: "reclaim" }).catch((e: Error) =>
                toast(e.message),
              ),
          },
          ms: 12_000,
        });
    };
    const off = socket.on((m) => {
      if (m.type === "timer.state" && m.state.sessionId === sessionId) apply(m.state);
    });
    return () => {
      off();
    };
  }, [sessionId]);

  // 动静：按键、点、滚、写字；看不见和离开立刻报
  useEffect(() => {
    if (!sessionId) return;
    let last = 0;
    const send = (kind: TimerKind) => {
      if (socket.isConnected()) socket.send({ type: "timer.activity", sessionId, kind });
    };
    const onInput = () => {
      const now = performance.now();
      // 停着的时候有动静马上报，不等节流
      const stopped = current.current?.paused === "idle" || current.current?.paused === "away";
      if (now - last < (stopped ? 1000 : REPORT_EVERY)) return;
      last = now;
      send("input");
    };
    const onVisible = () => send(document.visibilityState === "hidden" ? "hidden" : "view");
    const onLeave = () => send("leave");
    const onShow = () => send("view");
    const events = ["pointerdown", "keydown", "wheel", "touchmove", "scroll"] as const;
    for (const e of events) document.addEventListener(e, onInput, { capture: true, passive: true });
    document.addEventListener("visibilitychange", onVisible);
    addEventListener("pagehide", onLeave);
    addEventListener("pageshow", onShow);
    return () => {
      for (const e of events) document.removeEventListener(e, onInput, { capture: true });
      document.removeEventListener("visibilitychange", onVisible);
      removeEventListener("pagehide", onLeave);
      removeEventListener("pageshow", onShow);
    };
  }, [sessionId]);

  const running = !!snap?.state.running;
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [running]);

  if (!snap) return null;
  const seconds =
    snap.state.seconds + (running ? Math.floor((performance.now() - snap.at) / 1000) : 0);
  return { state: snap.state, seconds };
}
