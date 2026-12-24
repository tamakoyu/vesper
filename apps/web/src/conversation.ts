/**
 * 一个会话的数据和动作（主线和支线共用）：读会话、发消息、控件作答、纠正判分、流式事件。
 *
 * 读：GET /api/sessions/:id。发消息走 WebSocket chat.send（开支线时带 branch），控件作答走 widget.answer；
 * 这一回合的文字（chat.event）和控件 / 阶段 / 计划图 / 工具调用（session.event）流式推回来，接在读出来的内容后面；
 * 回合结束再读一次，换成库里的版本。纠正判分调 POST /api/widgets/:id/correct。
 */
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  type AnswerResult,
  allowsFigureRequest,
  DRAW_REQUEST,
  type StudySetup,
  studySetupMessage,
} from "@vesper/core";
import type { VaultInfo } from "@vesper/server";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, isLanClient, socket, watchSession } from "./api.ts";
import { type Outcome, toast } from "./motion.tsx";
import type { WidgetActions } from "./pages/widgets.tsx";
import { watchPaper } from "./paper-channel.ts";
import { queryClient } from "./queries.ts";
import {
  applyEvent,
  arrangementFlags,
  buildTimeline,
  type FileRef,
  type ImageRef,
  type Item,
  type Live,
  lastSeq,
  type Phase,
  RESULT_TEXT,
  recoveredAfterDisconnect,
  type SessionView,
  type SettlePreview,
  startLive,
  startNote,
  type WidgetView,
} from "./session-model.ts";

export const useSessionView = (id: string | undefined) =>
  useQuery({
    queryKey: ["session", id],
    queryFn: () => api<SessionView>(`/api/sessions/${id}?supportsArrangement=true`),
    enabled: !!id,
    refetchOnMount: "always",
  });

/** 改缓存里的一个控件（纠正之后） */
function patchWidget(id: string | undefined, w: WidgetView) {
  queryClient.setQueryData<SessionView>(["session", id], (v) =>
    v ? { ...v, widgets: v.widgets.map((x) => (x.id === w.id ? w : x)) } : v,
  );
}

// 局域网 HTTP 下没有 crypto.randomUUID，getRandomValues 仍可用。
const newRequestId = () =>
  Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) => n.toString(16)).join("-");

export interface BranchStart {
  parentId: string;
  quote: string;
  fromMessageId?: string;
}

export function useConversation(
  id: string | undefined,
  opts: {
    /** 新会话（或新支线）在服务端建好了 */
    onCreated?: (sessionId: string) => void;
    /** 学生发了话或交了答案：滚动区回到底部跟着走 */
    onActivity?: () => void;
  } = {},
) {
  const { data: view, isLoading, error: loadError } = useSessionView(id);
  const navigate = useNavigate();
  const { data: vault } = useQuery({
    queryKey: ["notes-settings"],
    queryFn: () => api<VaultInfo>("/api/notes/settings"),
    enabled: !isLanClient,
  });
  const notesInApp = !!vault && !vault.opensInObsidian;
  const [live, setLive] = useState<Live | undefined>();
  const liveRef = useRef(live);
  liveRef.current = live;
  const localRequest = useRef<string | undefined>(undefined);
  const viewRef = useRef(view);
  viewRef.current = view;
  const idRef = useRef(id);
  idRef.current = id;
  const optsRef = useRef(opts);
  optsRef.current = opts;
  /** 正在等结果的控件作答：服务端推回这个控件（已记录）就算交上去了，先报错就算失败 */
  const pendingAnswer = useRef<{
    requestId: string;
    widgetId: string;
    resolve: (o: Outcome) => void;
  } | null>(null);

  const ownLive = live && (live.sessionId === id || (!live.sessionId && !id)) ? live : undefined;
  const readOnly = !!view?.readOnly;
  const busy = !!ownLive && !ownLive.done && !ownLive.error;
  const phase: Phase | null = ownLive?.phase ?? view?.phase ?? null;
  const plan = ownLive?.plan ?? view?.plan ?? null;

  // 换了会话：清掉别的会话还在显示的流式回复（服务端会自己写完）
  useEffect(() => {
    const current = liveRef.current;
    if (current && current.sessionId !== id) {
      liveRef.current = undefined;
      setLive(undefined);
    }
    if (id) return watchSession(id);
  }, [id]);

  useEffect(() => {
    // 回合结束：重新读一次会话，读到之后再收起流式显示，避免闪一下
    async function finish(cur: Live) {
      if (cur.sessionId)
        await queryClient.invalidateQueries(
          { queryKey: ["session", cur.sessionId] },
          { cancelRefetch: false },
        );
      setLive((l) => (l?.requestId === cur.requestId && !l.error ? undefined : l));
    }
    return socket.on((m) => {
      if (m.type === "hello" && idRef.current) {
        const live = liveRef.current;
        if (live?.done) void finish(live);
        else {
          const key = ["session", idRef.current];
          void queryClient.invalidateQueries({ queryKey: key }).then(() => {
            if (
              live &&
              liveRef.current === live &&
              recoveredAfterDisconnect(live, queryClient.getQueryData<SessionView>(key))
            ) {
              liveRef.current = undefined;
              setLive(undefined);
            }
          });
        }
      }
      if (m.type === "session.started") {
        if (m.sessionId !== idRef.current) return;
        const next =
          m.command === "note"
            ? startNote(m.requestId, m.sessionId, m.baseSeq, m.settleWidgetId)
            : startLive(m.requestId, m.sessionId, m.baseSeq, m.text, m.images, m.files);
        liveRef.current = next;
        setLive(next);
        return;
      }
      const cur = liveRef.current;
      if (m.type === "session.changed" && m.sessionId === (idRef.current ?? cur?.sessionId)) {
        if (cur?.sessionId === m.sessionId && cur.done) void finish(cur);
        else {
          const key = ["session", m.sessionId];
          void queryClient.invalidateQueries({ queryKey: key }).then(() => {
            const turn = liveRef.current;
            if (!turn || turn.sessionId !== m.sessionId) return;
            const fresh = queryClient
              .getQueryData<SessionView>(key)
              ?.widgets.filter(
                (w) => ["scope", "grading", "arrangement"].includes(w.kind) && turn.widgets[w.id],
              );
            if (!fresh?.length) return;
            const widgets = { ...turn.widgets };
            for (const w of fresh) widgets[w.id] = w;
            const next = { ...turn, widgets };
            liveRef.current = next;
            setLive(next);
          });
        }
        return;
      }
      if (!("requestId" in m)) return;
      if (
        m.type === "chat.event" &&
        localRequest.current === m.requestId &&
        (m.event.type === "done" || m.event.type === "error")
      ) {
        localRequest.current = undefined;
        if (cur?.requestId !== m.requestId && m.event.type === "error") toast(m.event.message);
      }
      if (
        m.type === "chat.event" &&
        m.event.type === "error" &&
        pendingAnswer.current?.requestId === m.requestId
      ) {
        pendingAnswer.current.resolve("bad");
        pendingAnswer.current = null;
      }
      if (!cur || m.requestId !== cur.requestId) return;
      if (m.type === "chat.session") {
        const next = { ...cur, sessionId: m.sessionId };
        liveRef.current = next;
        setLive(next);
        optsRef.current.onCreated?.(m.sessionId);
        return;
      }
      if (m.type !== "chat.event" && m.type !== "session.event") return;
      const ev = m.event;
      const pa = pendingAnswer.current;
      if (pa?.requestId === m.requestId) {
        if (ev.type === "widget" && ev.widget.id === pa.widgetId) {
          pa.resolve("ok");
          pendingAnswer.current = null;
        }
      }
      const next = applyEvent(cur, ev, viewRef.current?.phase ?? null);
      liveRef.current = next;
      setLive(next);
      // 出错了：已经写进库的部分（比如作答记录）也读回来，下一回合从对的位置接上
      if (ev.type === "error" && next.sessionId)
        queryClient.invalidateQueries({ queryKey: ["session", next.sessionId] });
    });
  }, []);

  useEffect(
    () =>
      socket.onConnection(() => {
        const pending = pendingAnswer.current;
        const cur = liveRef.current;
        if (socket.isConnected()) return;
        pendingAnswer.current = null;
        pending?.resolve("bad");
        if (!cur || cur.done || cur.error) return;
        const next = applyEvent(
          cur,
          { type: "error", message: "电脑连接已断开，请重试" },
          viewRef.current?.phase ?? null,
        );
        liveRef.current = next;
        setLive(next);
        void queryClient.invalidateQueries({ queryKey: ["session", cur.sessionId] });
      }),
    [],
  );

  /* ───────── 时间线 ───────── */
  const baseSeq = ownLive?.baseSeq;
  const liveWidgets = ownLive?.widgets;
  const history = useMemo(() => (view ? buildTimeline(view, baseSeq) : []), [view, baseSeq]);
  const items: Item[] = useMemo(() => [...history, ...(ownLive?.items ?? [])], [history, ownLive]);
  const widgets = useMemo(() => {
    const map = new Map<string, WidgetView>();
    for (const w of view?.widgets ?? []) map.set(w.id, w);
    for (const w of Object.values(liveWidgets ?? {})) map.set(w.id, w);
    return map;
  }, [view?.widgets, liveWidgets]);

  // 判分断了的题卡上已经有「重新判分」，不再重复提示
  const lastWidget = view?.widgets.at(-1);
  const interrupted =
    ownLive || readOnly || (lastWidget?.status === "answered" && lastWidget.state?.pending)
      ? undefined
      : view?.interrupted;

  /* ───────── 动作 ───────── */
  /** 这一回合还在进行（不能再发） */
  const isBusy = useCallback(
    function isBusy() {
      const cur = liveRef.current;
      return !!cur && !cur.done && !cur.error && (cur.sessionId === id || !cur.sessionId);
    },
    [id],
  );

  /**
   * 发一句话（可以带已经上传的图片）。新支线（id 为空）时带上 branch，服务端建好后 onCreated 交回支线 id。
   * 返回是否发出去了。
   */
  const send = useCallback(
    function send(
      text: string,
      branch?: BranchStart,
      images: ImageRef[] = [],
      files: FileRef[] = [],
      setup?: StudySetup | null,
      subject?: string,
    ): boolean {
      const t = id && setup !== undefined ? studySetupMessage(setup) : text.trim();
      if ((!t && !images.length && !files.length) || isBusy() || readOnly) return false;
      const requestId = newRequestId();
      localRequest.current = requestId;
      const l = startLive(requestId, id, lastSeq(viewRef.current), t, images, files);
      if (!id && !branch) l.opening = setup?.version === 2 ? setup : {};
      liveRef.current = l;
      setLive(l);
      optsRef.current.onActivity?.();
      socket.send({
        type: "chat.send",
        requestId,
        ...(id ? { sessionId: id } : {}),
        text: t,
        ...arrangementFlags(id, !!branch, t, setup),
        ...(!id && branch ? { branch } : {}),
        ...(!id && subject ? { subject } : {}),
        ...(setup === undefined ? {} : { setup }),
        ...(images.length ? { images } : {}),
        ...(files.length ? { files } : {}),
      });
      return true;
    },
    [id, readOnly, isBusy],
  );

  function changeStudySetup(setup: StudySetup | null): boolean {
    return !!id && send("", undefined, [], [], setup);
  }

  /**
   * 点了会话页上的按钮（「结算」「整理到笔记」）：和发消息一样走一回合，但不显示学生气泡。
   * 存档会话不能结算，但可以整理到笔记（整理的是对话，不改会话）。
   */
  const command = useCallback(
    function command(name: "settle" | "note", settleWidgetId?: string): boolean {
      if (!id || isBusy() || (readOnly && name !== "note") || (isLanClient && name === "note"))
        return false;
      const requestId = newRequestId();
      localRequest.current = requestId;
      const baseSeq = lastSeq(viewRef.current);
      const l =
        name === "note"
          ? startNote(requestId, id, baseSeq, settleWidgetId)
          : startLive(requestId, id, baseSeq);
      if (name === "note" && !socket.isConnected()) l.error = "电脑连接已断开，请重试";
      liveRef.current = l;
      setLive(l);
      optsRef.current.onActivity?.();
      if (l.error) return true;
      socket.send({
        type: "session.command",
        requestId,
        sessionId: id,
        command: name,
        ...(settleWidgetId ? { settleWidgetId } : {}),
      });
      return true;
    },
    [id, readOnly, isBusy],
  );

  /**
   * 上一回合中途出错后点「重试」：让模型从断开的地方接着回（学生的话、做完的步骤都已经在库里，不重发）。
   * 连接还没恢复时消息先排队，连上就发。
   */
  const retry = useCallback((): boolean => {
    if (!id || isBusy() || readOnly) return false;
    const requestId = newRequestId();
    localRequest.current = requestId;
    const l = startLive(requestId, id, lastSeq(viewRef.current));
    liveRef.current = l;
    setLive(l);
    optsRef.current.onActivity?.();
    socket.send({ type: "session.resume", requestId, sessionId: id });
    return true;
  }, [id, readOnly, isBusy]);

  function stop() {
    if (ownLive)
      socket.send({
        type: "chat.stop",
        requestId: ownLive.requestId,
        ...(ownLive.sessionId ? { sessionId: ownLive.sessionId } : {}),
      });
  }

  const answer = useCallback<WidgetActions["answer"]>(
    (w, a, options) => {
      const cur = liveRef.current;
      if (!id || readOnly || (cur && !cur.done && !cur.error && cur.sessionId === id))
        return Promise.resolve(null);
      const paper = !!(a.paperJobId || options?.paper);
      if (paper && !socket.isConnected()) return Promise.resolve("bad");
      const requestId = newRequestId();
      localRequest.current = requestId;
      const l = startLive(requestId, id, lastSeq(viewRef.current));
      liveRef.current = l;
      setLive(l);
      optsRef.current.onActivity?.();
      return new Promise<Outcome>((resolve) => {
        pendingAnswer.current = {
          requestId,
          widgetId: w.id,
          resolve,
        };
        socket.send({ type: "widget.answer", requestId, widgetId: w.id, ...a });
      });
    },
    [id, readOnly],
  );

  useEffect(() => {
    if (id && !readOnly) return watchPaper(id);
  }, [id, readOnly]);

  const correct = useCallback<WidgetActions["correct"]>(
    async (w, to, row, score) => {
      const from =
        row === undefined
          ? w.state?.result
          : w.state?.rows?.[(w.payload.rows ?? []).findIndex((r) => r.no === row)]?.result;
      const before = w.state?.rows?.[(w.payload.rows ?? []).findIndex((r) => r.no === row)]?.score;
      const apply = async (r: AnswerResult, points?: number | null) => {
        const next = await api<WidgetView>(`/api/widgets/${w.id}/correct`, {
          method: "POST",
          body: {
            result: r,
            ...(points !== undefined ? { score: points } : {}),
            ...(row !== undefined ? { row } : {}),
          },
        });
        patchWidget(id, next);
        setLive((l) =>
          l?.widgets[next.id] ? { ...l, widgets: { ...l.widgets, [next.id]: next } } : l,
        );
        return next;
      };
      try {
        await apply(to, score);
        toast(
          `${row !== undefined ? `第 ${row} 题` : ""}已纠正为「${RESULT_TEXT[to].name}」${w.payload.step ? "" : "· 拾星已重算"}`,
          {
            ...(from
              ? {
                  undo: () =>
                    apply(
                      from,
                      row && w.payload.paper?.arranged ? (before ?? null) : undefined,
                    ).catch((e: Error) => toast(`没撤销成功：${e.message}`)),
                }
              : {}),
          },
        );
      } catch (e) {
        toast(`没纠正成功：${(e as Error).message}`);
      }
    },
    [id],
  );

  const act = useMemo<WidgetActions>(
    () => ({
      sessionId: id,
      canAnswer: !readOnly && !busy,
      busy,
      ...(readOnly
        ? {}
        : {
            regrade: (w: WidgetView) => {
              // 后面已经出了新题时，上一回合算回完了，不能接着回，要发一句话补判
              const list = viewRef.current?.widgets ?? [];
              const at = list.findIndex((x) => x.id === w.id);
              if (list.slice(at + 1).some((x) => x.status === "open"))
                send(`这道题还没判分，请先判（控件 ${w.id}）：${w.payload.stem}`);
              else retry();
            },
          }),
      canExplainWithFigure: !!view && !readOnly && allowsFigureRequest(view.subject),
      ...(!readOnly && (view?.subject === "数学" || view?.subject === "408")
        ? {
            drawQuestion: (w: WidgetView) =>
              send(`${DRAW_REQUEST}请画图讲一下这道题（控件 ${w.id}）：${w.payload.stem}`),
          }
        : {}),
      answer,
      correct,
      askHelp: () => send("这道题我卡住了，给点提示。"),
      settlePreview: (w, results) =>
        api<SettlePreview>(`/api/widgets/${w.id}/settle-preview`, {
          method: "POST",
          body: { results },
        }),
      noteAction: async (w, a) => {
        try {
          const next = await api<WidgetView>(`/api/widgets/${w.id}/note`, {
            method: "POST",
            body: a,
          });
          patchWidget(id, next);
          setLive((l) =>
            l?.widgets[next.id] ? { ...l, widgets: { ...l.widgets, [next.id]: next } } : l,
          );
          return next;
        } catch (e) {
          return (e as Error).message;
        }
      },
      notesInApp,
      openNote: (path) => {
        if (notesInApp) return void navigate({ to: "/notes", search: { path } });
        api<{ url: string; opened: boolean }>("/api/notes/open", { method: "POST", body: { path } })
          .then((r) => {
            // 浏览器里打开时服务端开不了外部程序：交给浏览器
            if (!r.opened) window.open(r.url, "_self");
          })
          .catch((e: Error) => toast(`打不开：${e.message}`));
      },
      ...(!isLanClient && !view?.parentId
        ? {
            hasSettleNote: (widgetId: string) =>
              [...widgets.values()].some(
                (w) => w.kind === "note" && w.payload.settleWidgetId === widgetId,
              ),
            organize: (w: WidgetView) => {
              const current = liveRef.current;
              if (current?.noteSettleId === w.id && !current.error) return;
              if (id === idRef.current && !command("note", w.id))
                toast("当前会话正在处理消息，请稍后再整理");
            },
          }
        : {}),
      settleConfirm: async (w, results) => {
        try {
          const next = await api<WidgetView>(`/api/widgets/${w.id}/settle`, {
            method: "POST",
            body: { results },
          });
          patchWidget(id, next);
          setLive((l) =>
            l?.widgets[next.id] ? { ...l, widgets: { ...l.widgets, [next.id]: next } } : l,
          );
          // 结算时间、消息列表跟着变（顶栏的「结算 / 再结算」看它）
          queryClient.invalidateQueries({ queryKey: ["session", id] });
          return "ok";
        } catch (e) {
          toast(`没结算成功：${(e as Error).message}`);
          return "bad";
        }
      },
    }),
    [
      id,
      readOnly,
      busy,
      view,
      send,
      retry,
      answer,
      correct,
      widgets,
      command,
      notesInApp,
      navigate,
    ],
  );

  const updateScope = useCallback(
    async (
      w: WidgetView,
      path: "retest" | "route",
      body: { pointId: string; on: boolean } | { pointId: string; to: "now" | "later" | null },
    ) => {
      if (!id || readOnly) return false;
      const key = ["session", id];
      try {
        const updated = await api<WidgetView>(`/api/widgets/${encodeURIComponent(w.id)}/${path}`, {
          method: "POST",
          body,
        });
        patchWidget(id, updated);
        const turn = liveRef.current;
        if (turn?.sessionId === id && turn.widgets[w.id]) {
          const next = applyEvent(
            turn,
            { type: "widget", widget: updated, update: true },
            view?.phase ?? null,
          );
          liveRef.current = next;
          setLive(next);
        }
        void queryClient.invalidateQueries({ queryKey: key });
        return true;
      } catch (err) {
        toast(`${path === "retest" ? "设置重测失败" : "调整路线失败"}，${(err as Error).message}`);
        return false;
      }
    },
    [id, readOnly, view?.phase],
  );

  const retestScope = useCallback(
    (w: WidgetView, pointId: string, on: boolean) => updateScope(w, "retest", { pointId, on }),
    [updateScope],
  );

  const pinRoute = useCallback(
    (w: WidgetView, pointId: string, to: "now" | "later" | null) =>
      updateScope(w, "route", { pointId, to }),
    [updateScope],
  );

  return {
    view,
    isLoading,
    loadError: loadError as Error | null,
    live: ownLive,
    busy,
    readOnly,
    phase,
    plan,
    history,
    items,
    widgets,
    send,
    changeStudySetup,
    retestScope,
    pinRoute,
    command,
    retry,
    dismissNoteError: () => {
      if (ownLive?.noteProgress && ownLive.error) {
        liveRef.current = undefined;
        setLive(undefined);
      }
    },
    isBusy,
    stop,
    act,
    interrupted,
  };
}

export type Conversation = ReturnType<typeof useConversation>;
