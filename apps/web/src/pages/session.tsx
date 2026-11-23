/**
 * 学习会话页（plan.md 5、6.2）：阶段条、消息流（AI 回复、工具调用、阶段切换、控件）、计划图侧栏。
 * 样子照 docs/m3-sample.html，交互照 docs/motion.md。
 *
 * 数据：打开会话读 GET /api/sessions/:id；发消息走 WebSocket chat.send，控件作答走 widget.answer，
 * 这一回合的文字（chat.event）和控件 / 阶段 / 计划图 / 工具调用（session.event）流式推回来，接在读出来的内容后面；
 * 回合结束再读一次，换成库里的版本。纠正判分调 POST /api/widgets/:id/correct。
 */

import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import type { AnswerResult } from "@vesper/core";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, socket } from "../api.ts";
import { type Outcome, prefersReduced, toast } from "../motion.tsx";
import { queryClient, useModels, useSessions } from "../queries.ts";
import { RichText } from "../rich-text.tsx";
import {
  applyEvent,
  buildTimeline,
  type Item,
  type Live,
  lastSeq,
  MAIN_PHASES,
  PHASE_NAMES,
  type Phase,
  RESULT_TEXT,
  type SessionView,
  startLive,
  visitedPhases,
  type WidgetView,
} from "../session-model.ts";
import { PlanGraph } from "./plan-graph.tsx";
import { Widget, type WidgetActions } from "./widgets.tsx";

const useSessionView = (id: string | undefined) =>
  useQuery({
    queryKey: ["session", id],
    queryFn: () => api<SessionView>(`/api/sessions/${id}`),
    enabled: !!id,
  });

/** 改缓存里的一个控件（纠正之后） */
function patchWidget(id: string | undefined, w: WidgetView) {
  queryClient.setQueryData<SessionView>(["session", id], (v) =>
    v ? { ...v, widgets: v.widgets.map((x) => (x.id === w.id ? w : x)) } : v,
  );
}

export function SessionPage({ id }: { id?: string | undefined }) {
  const navigate = useNavigate();
  const { data: view, isLoading, error: loadError } = useSessionView(id);
  const { data: sessions = [] } = useSessions();
  const { data: models } = useModels();
  const [live, setLive] = useState<Live | undefined>();
  const [draft, setDraft] = useState("");
  const [sideOpen, setSideOpen] = useState(false);
  const sideBtn = useRef<HTMLButtonElement>(null);
  const sideClose = useRef<HTMLButtonElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const liveRef = useRef(live);
  liveRef.current = live;
  const viewRef = useRef(view);
  viewRef.current = view;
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

  const title = view?.title ?? sessions.find((s) => s.id === id)?.title ?? (id ? "" : "新会话");
  const main = models?.slots.main;
  const mainName = main
    ? (models?.providers
        .find((p) => p.id === main.provider)
        ?.models.find((m) => m.id === main.model)?.name ?? main.model)
    : undefined;

  // 切换会话：清掉别的会话还在显示的流式回复（服务端会自己写完），回到底部
  useEffect(() => {
    setLive((l) => (l && l.sessionId === id ? l : undefined));
    setSideOpen(false);
    stick.current = true;
  }, [id]);

  /* ───────── 流式事件 ───────── */
  useEffect(() => {
    // 回合结束：重新读一次会话，读到之后再收起流式显示，避免闪一下
    async function finish(cur: Live) {
      if (cur.sessionId)
        await queryClient.invalidateQueries({ queryKey: ["session", cur.sessionId] });
      setLive((l) => (l?.requestId === cur.requestId && !l.error ? undefined : l));
    }
    return socket.on((m) => {
      const cur = liveRef.current;
      if (!cur || !("requestId" in m) || m.requestId !== cur.requestId) return;
      if (m.type === "chat.session") {
        const next = { ...cur, sessionId: m.sessionId };
        liveRef.current = next;
        setLive(next);
        navigate({ to: "/session/{-$id}", params: { id: m.sessionId }, replace: true });
        return;
      }
      if (m.type !== "chat.event" && m.type !== "session.event") return;
      const ev = m.event;
      const pa = pendingAnswer.current;
      if (pa?.requestId === m.requestId) {
        if (ev.type === "widget" && ev.widget.id === pa.widgetId) {
          pa.resolve("ok");
          pendingAnswer.current = null;
        } else if (ev.type === "error") {
          pa.resolve("bad");
          pendingAnswer.current = null;
        }
      }
      const next = applyEvent(cur, ev, viewRef.current?.phase ?? null);
      liveRef.current = next;
      setLive(next);
      if (ev.type === "done") finish(next);
      // 出错了：已经写进库的部分（比如作答记录）也读回来，下一回合从对的位置接上
      if (ev.type === "error" && next.sessionId)
        queryClient.invalidateQueries({ queryKey: ["session", next.sessionId] });
    });
  }, [navigate]);

  /* ───────── 时间线 ───────── */
  const history = useMemo(
    () => (view ? buildTimeline(view, ownLive ? ownLive.baseSeq : Number.POSITIVE_INFINITY) : []),
    [view, ownLive],
  );
  const items: Item[] = useMemo(() => [...history, ...(ownLive?.items ?? [])], [history, ownLive]);
  const widgets = useMemo(() => {
    const map = new Map<string, WidgetView>();
    for (const w of view?.widgets ?? []) map.set(w.id, w);
    for (const w of Object.values(ownLive?.widgets ?? {})) map.set(w.id, w);
    return map;
  }, [view, ownLive]);
  const visited = useMemo(() => visitedPhases(items), [items]);

  /* ───────── 滚动：在底部时跟着新内容走；往上翻了就不拽回来 ───────── */
  const lastText = ownLive?.items.at(-1);
  const growth = `${items.length}:${lastText?.k === "ai" ? lastText.text.length : 0}:${ownLive?.error ?? ""}:${ownLive?.thinking}`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: growth / widgets 是滚动的触发条件
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [growth, widgets]);

  /* ───────── 动作 ───────── */
  function send(textIn?: string) {
    const text = (textIn ?? draft).trim();
    if (!text || busy || readOnly) return;
    const requestId = `${id ?? "new"}:${Date.now()}`;
    const l = startLive(requestId, id, lastSeq(view), text);
    liveRef.current = l;
    setLive(l);
    if (textIn === undefined) setDraft("");
    stick.current = true;
    socket.send({ type: "chat.send", requestId, ...(id ? { sessionId: id } : {}), text });
  }

  function stop() {
    if (ownLive) socket.send({ type: "chat.stop", requestId: ownLive.requestId });
  }

  const answer = useCallback<WidgetActions["answer"]>(
    (w, a) => {
      const cur = liveRef.current;
      if (!id || readOnly || (cur && !cur.done && !cur.error && cur.sessionId === id))
        return Promise.resolve(null);
      const requestId = `${id}:${w.id}:${Date.now()}`;
      const l = startLive(requestId, id, lastSeq(viewRef.current));
      liveRef.current = l;
      setLive(l);
      stick.current = true;
      return new Promise<Outcome>((resolve) => {
        pendingAnswer.current = { requestId, widgetId: w.id, resolve };
        socket.send({ type: "widget.answer", requestId, widgetId: w.id, ...a });
      });
    },
    [id, readOnly],
  );

  const correct = useCallback<WidgetActions["correct"]>(
    async (w, to) => {
      const from = w.state?.result;
      const apply = async (r: AnswerResult) => {
        const next = await api<WidgetView>(`/api/widgets/${w.id}/correct`, {
          method: "POST",
          body: { result: r },
        });
        patchWidget(id, next);
        setLive((l) =>
          l?.widgets[next.id] ? { ...l, widgets: { ...l.widgets, [next.id]: next } } : l,
        );
        return next;
      };
      try {
        await apply(to);
        toast(`已纠正为「${RESULT_TEXT[to].name}」· 拾星已重算`, {
          ...(from
            ? {
                undo: () => apply(from).catch((e: Error) => toast(`没撤销成功：${e.message}`)),
              }
            : {}),
        });
      } catch (e) {
        toast(`没纠正成功：${(e as Error).message}`);
      }
    },
    [id],
  );

  const act: WidgetActions = {
    canAnswer: !readOnly && !busy,
    answer,
    correct,
    askHelp: () => send("这道题我不会，讲一下吧。"),
  };

  // 窄窗口的计划图抽屉：打开时焦点移进去，关上时回到「计划图」按钮
  function openSide() {
    setSideOpen(true);
    requestAnimationFrame(() => sideClose.current?.focus());
  }
  function closeSide() {
    const inside = document.activeElement?.closest("#rside");
    setSideOpen(false);
    if (inside) sideBtn.current?.focus();
  }

  function jumpTo(messageId: string) {
    const el = scroller.current?.querySelector<HTMLElement>(
      `[data-mid="${CSS.escape(messageId)}"]`,
    );
    if (!el) return;
    stick.current = false;
    el.scrollIntoView({ behavior: prefersReduced() ? "auto" : "smooth", block: "start" });
    if (sideOpen) closeSide();
  }

  const empty = !id && !ownLive;
  const notFound = !!id && !!loadError;
  const showPhases = !!id || !!ownLive;
  const curMain = phase ? MAIN_PHASES.indexOf(phase) : -1;
  const waiting = busy && (ownLive?.items.at(-1)?.k !== "ai" || ownLive.thinking);

  return (
    <div className={`sess${id ? "" : " no-side"}`}>
      <div className="conv">
        <header className="chead">
          <div className="r1">
            <h1>{notFound ? "会话不存在" : title}</h1>
            <span className="sp" />
            {id && (
              <button
                className="btn txt sm only-narrow"
                type="button"
                aria-expanded={sideOpen}
                aria-controls="rside"
                ref={sideBtn}
                onClick={openSide}
              >
                计划图
              </button>
            )}
          </div>
          <div className="meta">
            {[view?.subject, readOnly ? "LearnHarness 存档 · 只读" : null]
              .filter(Boolean)
              .join(" · ")}
            {(view?.subject || readOnly) && " · "}
            {mainName ? (
              <>主模型 {mainName}</>
            ) : (
              <>
                还没选主模型 ·{" "}
                <Link to="/settings" className="link">
                  去设置
                </Link>
              </>
            )}
          </div>
          {showPhases && !readOnly && (
            <ol className="phases" aria-label="会话阶段">
              {MAIN_PHASES.map((p, i) => {
                const cur = p === phase;
                const done = !cur && (visited.has(p) || (curMain >= 0 && i < curMain));
                return (
                  <li
                    key={p}
                    className={cur ? "cur" : done ? "done" : undefined}
                    aria-current={cur ? "step" : undefined}
                  >
                    {PHASE_NAMES[p]}
                  </li>
                );
              })}
              <li
                className={`alt${phase === "review" ? " cur" : ""}`}
                aria-current={phase === "review" ? "step" : undefined}
              >
                讲题{phase === "review" ? " · 进行中" : ""}
              </li>
            </ol>
          )}
        </header>

        <div
          className="msgs"
          ref={scroller}
          onScroll={(e) => {
            const el = e.currentTarget;
            stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
          }}
        >
          <div className="msgs-in">
            {empty && (
              <div className="conv-empty">
                <h2>开始一个学习会话</h2>
                <p>
                  说说想学什么，比如「二重积分的极坐标换元」。夕星会先摸一下底，再排计划、讲解、出题，做的题自动记进拾星和错题本。
                </p>
              </div>
            )}
            {notFound && <p className="err">{(loadError as Error).message}</p>}
            {isLoading && id && !ownLive && <div className="faint">加载中…</div>}

            {history.map((it) => (
              <ItemBody
                key={it.key}
                it={it}
                streaming={false}
                widget={it.k === "widget" ? widgets.get(it.widgetId) : undefined}
                act={act}
              />
            ))}
            {ownLive?.user && (
              <div className="m me">
                <div>{ownLive.user}</div>
              </div>
            )}
            {ownLive?.items.map((it, i, all) => (
              <ItemBody
                key={it.key}
                it={it}
                streaming={busy && i === all.length - 1}
                widget={it.k === "widget" ? widgets.get(it.widgetId) : undefined}
                act={act}
              />
            ))}

            {waiting && (
              <div className="m ai">
                <div className="who">夕星{phase ? ` · ${PHASE_NAMES[phase]}` : ""}</div>
                <span className="caret" role="status" aria-label="正在回复" />
              </div>
            )}
            {ownLive?.error && (
              <p className="err" role="alert">
                {ownLive.error}
                {/主模型|Key|登录|auth|401|unauthor/i.test(ownLive.error) && (
                  <>
                    {" "}
                    <Link to="/settings" className="link">
                      打开设置
                    </Link>
                  </>
                )}
              </p>
            )}
          </div>
        </div>

        {readOnly ? (
          <div className="composer ro">
            <div className="note">这是从 LearnHarness 导入的存档，只能看，不能接着聊。</div>
          </div>
        ) : (
          <div className="composer">
            <div className="box">
              <textarea
                rows={1}
                placeholder="问点什么"
                aria-label="消息"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  // 中文输入法选词时按回车不发送
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    send();
                  }
                }}
              />
              {busy ? (
                <button className="btn sec sm" type="button" onClick={stop}>
                  停止
                </button>
              ) : (
                <button
                  className="btn sec sm"
                  type="button"
                  onClick={() => send()}
                  disabled={!draft.trim()}
                >
                  发送
                </button>
              )}
            </div>
            <div className="note">
              <span>回车发送，Shift + 回车换行</span>
            </div>
          </div>
        )}
      </div>

      {id && (
        <aside
          id="rside"
          className={`rside${sideOpen ? " open" : ""}`}
          aria-label="计划图"
          onKeyDown={(e) => {
            if (e.key === "Escape" && sideOpen) closeSide();
          }}
        >
          <div className="rside-h">
            <span>计划图</span>
            <button
              className="btn txt sm only-narrow"
              type="button"
              aria-label="收起计划图"
              ref={sideClose}
              onClick={closeSide}
            >
              收起
            </button>
          </div>
          <div className="body">
            {plan?.nodes.length ? (
              <PlanGraph plan={plan} onPick={jumpTo} />
            ) : (
              <p className="side-empty">
                还没有计划图。摸完底之后，夕星会按你的情况排一张，学到哪里在这里看，点节点跳到讲它的地方。
              </p>
            )}
          </div>
        </aside>
      )}
    </div>
  );
}

function ItemBody({
  it,
  streaming,
  widget,
  act,
}: {
  it: Item;
  streaming: boolean;
  widget: WidgetView | undefined;
  act: WidgetActions;
}) {
  switch (it.k) {
    case "user":
      return (
        <div className="m me" data-mid={it.mid}>
          <div>{it.text}</div>
        </div>
      );
    case "ai":
      return (
        <div className="m ai" data-mid={it.mid || undefined}>
          <div className="who">夕星{it.phase ? ` · ${PHASE_NAMES[it.phase]}` : ""}</div>
          <RichText text={it.text} streaming={streaming} />
        </div>
      );
    case "phase":
      return (
        <div className="phase-sw" data-mid={it.mid || undefined}>
          <span>
            进入 <b>{PHASE_NAMES[it.phase] ?? it.phase}</b>
            {it.reason && ` · ${it.reason}`}
          </span>
        </div>
      );
    case "tool":
      return <ToolLine it={it} />;
    case "widget":
      return widget ? (
        <div data-mid={it.mid || undefined}>
          <Widget w={widget} act={act} />
        </div>
      ) : null;
  }
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** 工具调用：默认收起成一行，点开看参数和结果（流式时还没有参数，只显示一行） */
function ToolLine({ it }: { it: Extract<Item, { k: "tool" }> }) {
  const state = it.status === "running" ? " …" : it.status === "error" ? " · 出错了" : "";
  if (it.input === undefined && it.output === undefined)
    return (
      <div
        className="tool"
        data-mid={it.mid || undefined}
        role={it.status === "running" ? "status" : undefined}
      >
        {it.summary}
        {state}
      </div>
    );
  const args = it.input && typeof it.input === "object" ? JSON.stringify(it.input, null, 1) : "";
  return (
    <details className="tool" data-mid={it.mid || undefined}>
      <summary>
        {it.summary}
        {state}
      </summary>
      <pre>
        {`${it.name}(${clip(args.replace(/\n\s*/g, " "), 400)})`}
        {it.output !== undefined && `\n→ ${clip(it.output, 800)}`}
      </pre>
    </details>
  );
}
