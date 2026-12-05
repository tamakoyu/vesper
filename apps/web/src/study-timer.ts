/** 计时器（H8）：服务端走表，这里报动静、显示。电脑和 iPad 看到的是同一个表。 */
import type { TimerKind, TimerState } from "@vesper/agent";
import { useEffect, useRef, useState } from "react";
import { api, socket } from "./api.ts";
import { toast } from "./motion.tsx";
import { durationText } from "./study-timer-text.ts";

export { clockText, durationText, targetText, timerText } from "./study-timer-text.ts";

const REPORT_EVERY = 15_000;

export type TimerAction = (
  | { action: "pause" | "resume" | "show" | "dismiss" | "more" }
  | { action: "reclaim"; awayFrom?: number }
  | { action: "extend"; minutes: number }
) & { due?: Pick<NonNullable<TimerState["due"]>, "kind" | "targetMinutes"> };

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
    const apply = (state: TimerState | null) => {
      if (!state) {
        current.current = null;
        setSnap(null);
        return;
      }
      const previousAway = current.current?.awayFrom;
      const { awayFrom } = state;
      current.current = state;
      setSnap({ state, at: performance.now() });
      if (state.awaySeconds > 0 && awayFrom !== undefined && previousAway !== awayFrom)
        toast(`离开了 ${durationText(state.awaySeconds)}，没算进去`, {
          action: {
            label: "算进去",
            run: () =>
              void timerAction(state.sessionId, { action: "reclaim", awayFrom }).catch((e: Error) =>
                toast(e.message),
              ),
          },
          ms: 12_000,
        });
    };
    const off = socket.on((m) => {
      if (m.type === "timer.state" && m.sessionId === sessionId) apply(m.state);
    });
    const connection = socket.onConnection(() => {
      if (!socket.isConnected()) apply(null);
    });
    return () => {
      off();
      connection();
    };
  }, [sessionId]);

  // 动静：按键、点、滚、写字；看不见和离开立刻报
  useEffect(() => {
    if (!sessionId) return;
    let last = -Infinity;
    const send = (kind: TimerKind) => {
      if (socket.isConnected()) socket.send({ type: "timer.activity", sessionId, kind });
    };
    const onInput = () => {
      if (document.hidden || !socket.isConnected()) return;
      const now = performance.now();
      // 停着的时候有动静马上报，不等节流
      const stopped = current.current?.paused === "idle" || current.current?.paused === "away";
      if (now - last < (stopped ? 1000 : REPORT_EVERY)) return;
      last = now;
      send("input");
    };
    const onVisible = () => send(document.visibilityState === "hidden" ? "hidden" : "view");
    const onLeave = () => send("leave");
    const onShow = onVisible;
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

  if (!snap || snap.state.sessionId !== sessionId) return null;
  const { seconds, targetMinutes } = snap.state;
  const elapsed = running ? Math.floor((performance.now() - snap.at) / 1000) : 0;
  // 两次服务端推送之间只把显示补到目标；旧会话已经记下的超时秒数保留。
  const remaining = targetMinutes === null ? Infinity : Math.max(0, targetMinutes * 60 - seconds);
  return { state: snap.state, seconds: seconds + Math.min(elapsed, remaining) };
}
