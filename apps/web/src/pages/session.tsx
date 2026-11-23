import { Link, useNavigate } from "@tanstack/react-router";
import type { ChatEvent } from "@vesper/models";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { socket } from "../api.ts";
import { MathText } from "../math.tsx";
import { queryClient, useMessages, useModels, useSessions } from "../queries.ts";

interface Live {
  requestId: string;
  /** 新会话在服务端建好之前是 undefined */
  sessionId: string | undefined;
  user: string;
  reply: string;
  error?: string;
}

export function SessionPage({ id }: { id?: string | undefined }) {
  const navigate = useNavigate();
  const { data: history = [], isLoading } = useMessages(id);
  const { data: sessions = [] } = useSessions();
  const { data: models } = useModels();
  const [live, setLive] = useState<Live | undefined>();
  const [draft, setDraft] = useState("");
  const scroller = useRef<HTMLDivElement>(null);
  const liveRef = useRef(live);
  liveRef.current = live;

  const title = sessions.find((s) => s.id === id)?.title ?? (id ? "" : "新会话");
  const main = models?.slots.main;
  const mainName = main
    ? (models?.providers
        .find((p) => p.id === main.provider)
        ?.models.find((m) => m.id === main.model)?.name ?? main.model)
    : undefined;

  // 切换会话时清掉还在显示的流式回复（不影响服务端，它会自己写完）
  useEffect(() => {
    setLive((l) => (l && l.sessionId === id ? l : undefined));
  }, [id]);

  useEffect(() => {
    // 回复写完：重新拉一次这个会话的消息，拉到之后再收起流式显示，避免闪一下
    async function finish() {
      const cur = liveRef.current;
      const sid = cur?.sessionId;
      if (sid) await queryClient.invalidateQueries({ queryKey: ["messages", sid] });
      if (liveRef.current === cur) setLive(undefined);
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
      if (m.type !== "chat.event") return;
      const ev: ChatEvent = m.event;
      if (ev.type === "text") setLive((l) => (l ? { ...l, reply: l.reply + ev.delta } : l));
      else if (ev.type === "error") setLive((l) => (l ? { ...l, error: ev.message } : l));
      else if (ev.type === "done") finish();
    });
  }, [navigate]);

  // 有新消息或流式内容变长时滚到底；依赖项就是触发条件，函数体里不用它们
  // biome-ignore lint/correctness/useExhaustiveDependencies: 依赖项是滚动的触发条件
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [history.length, live?.reply, live?.error]);

  function send() {
    const text = draft.trim();
    if (!text || (live && !live.error)) return;
    const requestId = `${id ?? "new"}:${Date.now()}`;
    setLive({ requestId, sessionId: id, user: text, reply: "" });
    setDraft("");
    socket.send({ type: "chat.send", requestId, ...(id ? { sessionId: id } : {}), text });
  }

  function stop() {
    if (live) socket.send({ type: "chat.stop", requestId: live.requestId });
  }

  const busy = !!live && !live.error;
  const empty = !id && !live;

  return (
    <div className="conv">
      <header className="chead">
        <h1>{title}</h1>
        <div className="meta">
          {mainName ? (
            <>主模型 · {mainName}</>
          ) : (
            <>
              还没选主模型 ·{" "}
              <Link to="/settings" className="link">
                去设置
              </Link>
            </>
          )}
        </div>
      </header>

      <div className="msgs" ref={scroller}>
        <div className="msgs-in">
          {empty && (
            <div className="conv-empty">
              <h2>开始一个学习会话</h2>
              <p>
                直接问问题就行。会话里的测底、讲解、出题、结算这些在 M3
                加进来，现在先确认模型能正常回复。
              </p>
            </div>
          )}
          {isLoading && id && <div className="faint">加载中…</div>}
          {history.map((m) =>
            m.role === "user" ? (
              <div key={m.id} className="m me">
                <div>{m.text}</div>
              </div>
            ) : (
              <div key={m.id} className="m ai">
                <div className="who">夕星{m.model ? ` · ${m.model.split("/")[1]}` : ""}</div>
                <MathText text={m.text} />
              </div>
            ),
          )}
          {live && (
            <>
              <div className="m me">
                <div>{live.user}</div>
              </div>
              <div className="m ai">
                <div className="who">夕星</div>
                {live.reply && <MathText text={live.reply} />}
                {!live.reply && !live.error && (
                  <span className="caret" role="status" aria-label="正在回复" />
                )}
                {live.reply && !live.error && <span className="caret" aria-hidden="true" />}
                {live.error && (
                  <p className="err">
                    {live.error}
                    {/主模型|Key|登录|auth|401|unauthor/i.test(live.error) && (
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
            </>
          )}
        </div>
      </div>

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
            <button className="btn sec sm" type="button" onClick={send} disabled={!draft.trim()}>
              发送
            </button>
          )}
        </div>
        <div className="note">
          <span>回车发送，Shift + 回车换行</span>
        </div>
      </div>
    </div>
  );
}
