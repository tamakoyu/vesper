import type { TimerState } from "@vesper/agent";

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
  const m = seconds > 0 ? Math.max(1, Math.round(seconds / 60)) : 0;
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

export const timerVisible = (timer: TimerState | null | undefined) =>
  !!timer && timer.paused !== "waiting";
