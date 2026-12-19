/** 会话顶上的计时按钮，和到时间、提前学完时对话末尾的那张卡（docs/h8-timer-design.md）。 */
import { useEffect, useRef, useState } from "react";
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

const focusDue = (sessionId: string) =>
  document
    .getElementById(`timer-due-${sessionId}`)
    ?.querySelector<HTMLButtonElement>(".ctl-f button")
    ?.focus();

export function TimerButton({
  timer,
  seconds,
  deferCard,
}: {
  timer: Timer["state"];
  seconds: number;
  deferCard: boolean;
}) {
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const running = timer.running;
  const atTarget = timer.paused === "target";
  const blocked = atTarget && deferCard;
  const requestedCard = useRef(false);
  useEffect(() => {
    if (requestedCard.current && timer.due) {
      requestedCard.current = false;
      focusDue(timer.sessionId);
    }
  }, [timer.sessionId, timer.due]);
  async function toggle() {
    if (pending.current || blocked) return;
    if (atTarget && timer.due) {
      focusDue(timer.sessionId);
      return;
    }
    requestedCard.current = atTarget;
    pending.current = true;
    setBusy(true);
    try {
      await timerAction(timer.sessionId, {
        action: atTarget ? "show" : running ? "pause" : "resume",
      });
    } catch (e) {
      requestedCard.current = false;
      toast((e as Error).message);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  const text = timerText(timer, seconds);
  let actionLabel = running ? "暂停计时" : "继续计时";
  if (atTarget) actionLabel = blocked ? "到时间已暂停" : "查看到时间卡";
  else if (timer.paused === "off") actionLabel = "开始计时";
  const status = running ? `正在计时，${text}` : `已学 ${clockText(seconds)}`;
  return (
    <button
      className="study-timer"
      type="button"
      aria-label={`${status}，${actionLabel}`}
      aria-pressed={running}
      aria-busy={busy}
      aria-disabled={blocked || busy || undefined}
      title={actionLabel}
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
  onContinue,
}: {
  timer: Timer["state"];
  disabled: boolean;
  onSend: (text: string) => void;
  onSettle: () => void;
  onContinue?: (() => void) | undefined;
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
    <section
      id={`timer-due-${timer.sessionId}`}
      className="ctl timer-due"
      aria-label="时间"
      aria-busy={busy}
    >
      <div className="ctl-h">
        <b>{title}</b>
        <span>{points}</span>
        <button
          className="icon-btn timer-due-dismiss"
          type="button"
          aria-label="收起"
          aria-disabled={busy || undefined}
          onClick={() => void act({ action: "dismiss" })}
        >
          <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
            <path
              d="m4 10 4-4 4 4"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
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
                onClick={() => {
                  if (off) return;
                  if (onContinue) return onContinue();
                  void act({ action: "more" }, () =>
                    onSend("【时间】这次的点提前学完了，接着学后面的"),
                  );
                }}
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
