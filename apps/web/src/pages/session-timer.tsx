/** 会话顶上的计时按钮，和到时间、提前学完时对话末尾的那张卡（docs/h8-timer-design.md）。 */
import { useRef, useState } from "react";
import { toast } from "../motion.tsx";
import {
  clockText,
  type TimerAction,
  targetText,
  timerAction,
  timerText,
  type useStudyTimer,
} from "../study-timer.ts";

type Timer = NonNullable<ReturnType<typeof useStudyTimer>>;

export function TimerButton({ timer, seconds }: { timer: Timer["state"]; seconds: number }) {
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const running = timer.running;
  async function toggle() {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    try {
      await timerAction(timer.sessionId, { action: running ? "pause" : "resume" });
    } catch (e) {
      toast((e as Error).message);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  const text = timerText(timer, seconds);
  const label = running
    ? `正在计时，${text}，点一下暂停`
    : timer.paused === "off"
      ? `还没开始计时，已学 ${clockText(seconds)}，点一下开始`
      : `已暂停，已学 ${clockText(seconds)}，点一下继续`;
  return (
    <button
      className="study-timer"
      type="button"
      aria-label={label}
      aria-pressed={running}
      aria-busy={busy}
      aria-disabled={busy || undefined}
      title={running ? "暂停计时" : timer.paused === "off" ? "开始计时" : "继续计时"}
      onClick={() => void toggle()}
    >
      <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
        {running ? (
          <path
            d="M5.5 3.5v9M10.5 3.5v9"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        ) : (
          <path
            d="M5 3.2v9.6l7.6-4.8z"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinejoin="round"
          />
        )}
      </svg>
      <span>{running || timer.paused === "off" ? text : `已暂停 · ${clockText(seconds)}`}</span>
    </button>
  );
}

const extendText = (minutes: number) => (minutes < 60 ? `${minutes} 分钟` : targetText(minutes));

export function TimerDueCard({
  timer,
  disabled,
  onSend,
  onSettle,
}: {
  timer: Timer["state"];
  disabled: boolean;
  onSend: (text: string) => void;
  onSettle: () => void;
}) {
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const { due } = timer;
  if (!due) return null;
  const off = disabled || busy;
  async function act(body: TimerAction, then?: () => void) {
    if (!due || pending.current || (disabled && (body.action !== "dismiss" || then))) return;
    pending.current = true;
    setBusy(true);
    try {
      await timerAction(timer.sessionId, {
        ...body,
        due: { kind: due.kind, targetMinutes: due.targetMinutes },
      });
      then?.();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  const points = due.total ? `这次 ${due.done} / ${due.total} 个点` : "";
  const title =
    due.kind === "time"
      ? `${targetText(due.targetMinutes)}到了`
      : `比预计早 ${due.spareMinutes} 分钟`;
  const extend = (minutes: number) => (
    <button
      key={minutes}
      className="btn sec sm"
      type="button"
      aria-disabled={off || undefined}
      onClick={() =>
        void act({ action: "extend", minutes }, () => onSend(`【时间】再学 ${extendText(minutes)}`))
      }
    >
      再学 {extendText(minutes)}
    </button>
  );
  return (
    <section className="ctl timer-due" aria-label="时间" aria-busy={busy}>
      <div className="ctl-h">
        <b>{title}</b>
        <span>{points}</span>
      </div>
      <div className="ctl-f">
        {due.kind === "time" ? (
          [15, 30, 60].map(extend)
        ) : (
          <>
            {due.hasLater && (
              <button
                className="btn sec sm"
                type="button"
                aria-disabled={off || undefined}
                onClick={() =>
                  void act({ action: "more" }, () =>
                    onSend("【时间】这次的点提前学完了，接着学后面的"),
                  )
                }
              >
                接着学后面的
              </button>
            )}
            <button
              className="btn sec sm"
              type="button"
              aria-disabled={off || undefined}
              onClick={() =>
                void act({ action: "dismiss" }, () =>
                  onSend("【时间】这次的点提前学完了，做几道综合题"),
                )
              }
            >
              做几道综合题
            </button>
          </>
        )}
        <span className="sp" />
        <button
          className="btn txt sm"
          type="button"
          aria-disabled={busy || undefined}
          onClick={() => void act({ action: "dismiss" })}
        >
          先不管
        </button>
        <button
          className="btn pri sm"
          type="button"
          aria-disabled={off || undefined}
          onClick={() => void act({ action: "dismiss" }, onSettle)}
        >
          结算
        </button>
      </div>
    </section>
  );
}
