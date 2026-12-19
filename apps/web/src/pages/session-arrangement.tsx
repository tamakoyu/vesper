import { useQuery } from "@tanstack/react-query";
import type { Arrangement, ArrangementChange, SessionView } from "@vesper/agent";
import { STUDY_MODES } from "@vesper/core";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { api, socket } from "../api.ts";
import {
  type ArrangementView,
  arrangementTitle,
  type Continuation,
  continuationAction,
  currentArrangement,
  duration,
} from "../arrangement.ts";
import type { Conversation } from "../conversation.ts";
import { Dialog } from "../dialog.tsx";
import { toast } from "../motion.tsx";
import { queryClient } from "../queries.ts";
import { clockText } from "../study-timer-text.ts";
import { FollowLesson, lessonDate } from "./follow-lesson.tsx";
import { type ArrangementActions, ArrangementCard } from "./widgets/arrangement.tsx";

const changed = "学习安排已变化，已刷新";
function path(id: string) {
  return `/api/sessions/${encodeURIComponent(id)}/arrangement`;
}

export function observeQuestion(id: string, update: (offscreen: string | undefined) => void) {
  const el = document.getElementById(`widget-${id}`);
  if (!el) return;
  const observer = new IntersectionObserver(
    ([entry]) => update(entry && !entry.isIntersecting ? id : undefined),
    { root: el.closest(".msgs") },
  );
  observer.observe(el);
  return () => observer.disconnect();
}

export function useArrangement(
  id: string | undefined,
  conv: Conversation,
  stick: { current: boolean },
  elapsed?: number,
) {
  const widget = currentArrangement(conv.widgets.values());
  const [edit, setEdit] = useState<string>();
  const [pick, setPick] = useState<ArrangementActions["pick"]>();
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState("");
  const [destination, setDestination] = useState<Continuation>();
  const [locate, setLocate] = useState<string>();
  const submitting = useRef(false);
  const online = useSyncExternalStore(socket.onConnection, socket.isConnected, () => true);
  const query = useQuery({
    queryKey: ["session", id, "arrangement"],
    queryFn: ({ signal }) => api<ArrangementView>(path(id ?? ""), { signal }),
    enabled: !!id && !!widget?.confirmed && !conv.readOnly,
    refetchOnMount: "always",
  });
  const snapshot = query.data;
  const current =
    widget && snapshot?.arrangement && snapshot.arrangement.version >= widget.version
      ? snapshot.arrangement
      : widget;
  const latest =
    snapshot?.arrangement?.id === current?.id && snapshot?.arrangement?.version === current?.version
      ? snapshot
      : undefined;
  const refresh = useCallback(
    (a: Arrangement) => {
      queryClient.setQueryData<ArrangementView>(["session", id, "arrangement"], (old) =>
        old?.arrangement && old.arrangement.version >= a.version
          ? old
          : { arrangement: a, progress: null },
      );
      void queryClient.invalidateQueries({ queryKey: ["session", id] });
      void queryClient.invalidateQueries({ queryKey: ["routes"] });
      toast(changed);
    },
    [id],
  );
  useEffect(() => {
    void id;
    setEdit(undefined);
    setFailure("");
    setPick(undefined);
    setLocate(undefined);
  }, [id]);
  const busy = conv.busy || !online;
  const submit = useCallback(
    async (change: ArrangementChange) => {
      if (!id || submitting.current || busy) return false;
      submitting.current = true;
      setSaving(true);
      setFailure("");
      try {
        const reply = await api<{ applied: boolean; arrangement: Arrangement; requestId?: string }>(
          path(id),
          { method: "POST", body: change },
        );
        if (!reply.applied) {
          refresh(reply.arrangement);
          return false;
        }
        if (change.restore && !reply.requestId) {
          const open = [...conv.widgets.values()].findLast(
            (w) =>
              w.status === "open" &&
              w.questionId &&
              (!w.payload.arrangementId || w.payload.arrangementId === reply.arrangement.id),
          );
          if (open) setLocate(open.id);
        }
        if (reply.requestId) stick.current = true;
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: ["session", id] }),
          queryClient.invalidateQueries({ queryKey: ["routes"] }),
        ]);
        return true;
      } catch (e) {
        const message = (e as Error).message;
        setFailure(message);
        toast(message);
        void queryClient.invalidateQueries({ queryKey: ["session", id] });
        void queryClient.invalidateQueries({ queryKey: ["routes"] });
        return false;
      } finally {
        submitting.current = false;
        setSaving(false);
      }
    },
    [id, busy, refresh, conv.widgets, stick],
  );
  function resume(c: Continuation) {
    const action = continuationAction(c);
    if (action.widgetId) setLocate(action.widgetId);
    else if (action.change) void submit(action.change);
  }
  useEffect(() => {
    if (!destination || destination.sessionId !== id || !conv.view || !online || conv.busy) return;
    setDestination(undefined);
    if (
      !current ||
      current.id !== destination.arrangementId ||
      current.version !== destination.version
    ) {
      if (current) refresh(current);
      else {
        void queryClient.invalidateQueries({ queryKey: ["routes"] });
        toast(changed);
      }
      return;
    }
    resume(destination);
  });
  useEffect(() => {
    if (!locate || !conv.view) return;
    const w = conv.widgets.get(locate);
    const el = document.getElementById(`widget-${locate}`);
    if (w?.status === "open" && el) {
      stick.current = false;
      el.focus({ preventScroll: true });
      el.scrollIntoView({ block: "center" });
    } else if (current) refresh(current);
    setLocate(undefined);
  }, [locate, conv.view, conv.widgets, stick, current, refresh]);
  // 只有编辑弹窗显示已用时间，计时器每秒跳动不必重绘整段历史。
  const actions = useMemo<ArrangementActions | undefined>(
    () =>
      id && current && !conv.readOnly
        ? {
            sessionId: id,
            current,
            progress: latest?.progress ?? null,
            ...(latest?.completed ? { completed: latest.completed } : {}),
            busy,
            saving,
            ...(pick ? { pick } : {}),
            choose(nos) {
              setPick({ version: current.version, nos });
              if (current.confirmed) {
                setEdit(current.id);
                void query.refetch();
              }
            },
            submit,
            refresh,
          }
        : undefined,
    [
      id,
      current,
      conv.readOnly,
      latest?.progress,
      latest?.completed,
      busy,
      saving,
      pick,
      query.refetch,
      submit,
      refresh,
    ],
  );
  const previous = current?.paused
    ? current
    : current?.previousId
      ? conv.widgets.get(current.previousId)?.state?.arrangement
      : undefined;
  const c = latest?.continuation;
  const closing = conv.phase === "settle";
  // 等本轮落库后，再按最新续学位置观察未答题。
  const unanswered =
    c && !c.pendingGrade && (!conv.live || conv.live.error) ? c.widgetId : undefined;
  const [offscreen, setOffscreen] = useState<string>();
  useEffect(() => {
    setOffscreen(undefined);
    if (!unanswered) return;
    return observeQuestion(unanswered, setOffscreen);
  }, [unanswered]);
  const showResume = unanswered
    ? offscreen === unanswered
    : closing || (conv.live?.error && !c?.pendingGrade);
  const controls = actions && current && (
    <>
      {previous?.paused && (
        <div className="resume-line">
          <span>
            {previous.title} · 已暂停 ·{" "}
            {clockText(
              Math.round(
                previous.paused.atSeconds !== undefined
                  ? previous.paused.atSeconds - (previous.offsetSeconds ?? 0)
                  : previous.spent * 60,
              ),
            )}
          </span>
          {closing && (
            <button
              className="btn sec"
              type="button"
              disabled={busy || saving}
              onClick={() => void submit({ version: current.version, restore: true })}
            >
              接回原进度
            </button>
          )}
        </div>
      )}
      {closing && conv.view?.closing && <Closing report={conv.view.closing} />}
      {closing && !previous && latest?.completed && !latest.completed.settleId && (
        <div className="resume-line">
          <span>学完了 {lessonDate(latest.completed.link)}</span>
          <FollowLesson link={latest.completed.link} disabled={busy || saving} />
        </div>
      )}
      {c && !previous && showResume && (
        <div className="resume-line">
          <span>
            {c.units[0]?.goal} · 整个安排还要约 {duration(c.remainingMinutes)}
          </span>
          <button
            className="btn sec"
            type="button"
            disabled={busy || saving}
            onClick={() => resume(c)}
          >
            {c.widgetId && !c.pendingGrade ? "回到未答题" : "接着学"}
          </button>
        </div>
      )}
      {saving && <span role="status">正在更新安排…</span>}
      {query.isLoading && <span role="status">正在读取进度…</span>}
      {failure && (
        <p className="err" role="alert">
          {failure}
        </p>
      )}
      {query.isError && (
        <div className="resume-line" role="alert">
          未能读取进度
          <button type="button" className="btn sec sm" onClick={() => void query.refetch()}>
            重试
          </button>
        </div>
      )}
      {!online && (
        <div className="resume-line" role="alert">
          连接已断开
          <button type="button" className="btn sec sm" onClick={() => socket.reconnect()}>
            重新连接
          </button>
        </div>
      )}
    </>
  );
  const label =
    current &&
    [
      conv.view?.subject,
      STUDY_MODES[current.paused ? "paper-review" : current.mode],
      current.confirmed && !current.paused && arrangementTitle(current),
    ]
      .filter(Boolean)
      .join(" · ");
  // 旧会话也有从历史设置推断的 setupV2，只有新主线的首条消息声明了安排能力。
  const waiting =
    !current &&
    !conv.readOnly &&
    !conv.view?.parentId &&
    (conv.live?.opening ||
      conv.view?.messages[0]?.parts.some(
        (p) => p.type === "command" && p.name === "study-arrangement-v1",
      ));
  const mode = conv.live?.opening?.mode ?? conv.view?.setupV2?.mode;
  const bar = waiting ? (
    <span>{[conv.view?.subject, mode && STUDY_MODES[mode]].filter(Boolean).join(" · ")}</span>
  ) : (
    actions &&
    current &&
    (current.confirmed && !current.paused ? (
      <>
        <button
          className="study-setup-trigger"
          type="button"
          aria-haspopup="dialog"
          disabled={busy || saving}
          onClick={() => {
            setEdit(current.id);
            setPick(undefined);
            void query.refetch();
          }}
        >
          {label}
        </button>
        {edit === current.id && (
          <Dialog
            className="arrangement-dialog study-setup-dialog"
            title="学习安排"
            onClose={() => setEdit(undefined)}
          >
            {(close) => (
              <ArrangementCard
                key={current.version}
                actions={elapsed === undefined ? actions : { ...actions, elapsed }}
                close={close}
              />
            )}
          </Dialog>
        )}
      </>
    ) : (
      <span>{label}</span>
    ))
  );
  return {
    actions,
    bar,
    controls,
    setDestination,
    progressCard: previous?.paused
      ? conv.widgets.get(previous.id)?.state
      : widget && conv.widgets.get(widget.id)?.state,
    snapshot: latest,
    waiting: !!waiting,
    continueStudy: c ? () => resume(c) : undefined,
  };
}

export function Closing({ report }: { report: NonNullable<SessionView["closing"]> }) {
  const { stats: s, kind, next } = report;
  const text = [
    kind === "probe" && !!s.gaps?.length && `主要缺口 ${s.gaps.length} 项`,
    kind === "probe" && !!s.untested?.length && `未测 ${s.untested.length} 项`,
    s.answered > 0 && `已答 ${s.answered} / ${s.issued} 道`,
    s.skipped > 0 && `跳过 ${s.skipped} 道`,
    s.accuracy != null &&
      `正确 ${s.correct} / ${s.denominator} · 正确率 ${Math.round(s.accuracy * 100)}%`,
    s.grading?.known != null && `已确定得分 ${s.grading.known} 分`,
    s.scoreUnknownNos.length > 0 && `得分未知 · 第 ${s.scoreUnknownNos.join("、")} 题`,
    s.unjudgedNos.length > 0 && `未确定 · 第 ${s.unjudgedNos.join("、")} 题`,
    s.retests > 0 && `复验 ${s.retests} 道`,
    s.pendingNos.length > 0 && `待复验 · 第 ${s.pendingNos.join("、")} 题`,
    s.frequent.length > 0 && `高频错误 · ${s.frequent.join("、")}`,
    s.seconds > 0 && `已学 ${clockText(s.seconds)}`,
    next && `下次接着${next.goal}`,
  ].filter(Boolean);
  return text.length ? (
    <div className="progress-note" role="status">
      {text.join(" · ")}
    </div>
  ) : null;
}
