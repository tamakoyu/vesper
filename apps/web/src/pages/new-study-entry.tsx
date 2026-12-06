import type { UnfinishedRoute } from "@vesper/agent";
import { routeMinutesText, type StudySetup } from "@vesper/core";
import { type ReactNode, useEffect, useId, useState } from "react";
import type { Conversation } from "../conversation.ts";
import { useRecentStudySetup, useUnfinishedRoutes } from "../queries.ts";
import { takeStart } from "../start-session.ts";
import { StudySetupOptions } from "./study-setup.tsx";
import { type Attachments, Composer, type useStickToBottom } from "./timeline.tsx";
import "./new-study-entry.css";

function newSetup(recent: StudySetup | null | undefined): StudySetup | null {
  const { depth, minutes } = recent ?? {};
  if (depth === undefined && minutes === undefined) return null;
  return {
    ...(depth === undefined ? {} : { depth }),
    ...(minutes === undefined ? {} : { minutes }),
  };
}

export function NewStudyEntry({
  conv,
  draft,
  setDraft,
  onSend,
  attach,
  scroll,
  children,
}: {
  conv: Conversation;
  draft: string;
  setDraft: (text: string) => void;
  onSend: (text: string, setup: StudySetup | null, subject?: string) => void;
  attach: Attachments;
  scroll: Pick<ReturnType<typeof useStickToBottom>, "ref" | "onScroll">;
  children: ReactNode;
}) {
  const messageId = useId();
  const recent = useRecentStudySetup();
  const unfinished = useUnfinishedRoutes();
  const [route, setRoute] = useState<UnfinishedRoute>();
  const [setupDraft, setSetupDraft] = useState<StudySetup | null>();
  const [opening, setOpening] = useState<string>();
  const setup = setupDraft === undefined ? newSetup(recent.data?.setup) : setupDraft;
  const showOptions = !conv.live || !!conv.live.error;
  const { busy, send } = conv;

  useEffect(() => {
    const text = takeStart();
    if (text) setOpening(text);
  }, []);

  // 今日任务等入口带的开场白等最近设置读完再发。
  useEffect(() => {
    if (opening && !recent.isFetching && !busy && send(opening, undefined, [], [], setup))
      setOpening(undefined);
  }, [opening, recent.isFetching, busy, send, setup]);

  function select(entry?: UnfinishedRoute) {
    setOpening(undefined);
    setRoute(entry);
    setSetupDraft(entry && { kind: entry.kind, depth: entry.depth });
    setDraft(entry ? `接着学${entry.topic}` : "");
  }

  async function submit() {
    if (attach.uploading || busy || (!draft.trim() && !attach.items.length)) return;
    const firstSetup =
      setupDraft === undefined && recent.isFetching
        ? newSetup((await recent.refetch({ cancelRefetch: false })).data?.setup)
        : setup;
    const subject =
      route && draft.trim().startsWith(`接着学${route.topic}`) ? route.subject : undefined;
    onSend(draft, firstSetup, subject);
  }

  return (
    <>
      <div className="msgs" ref={scroll.ref} onScroll={scroll.onScroll}>
        <div className="msgs-in">
          {showOptions && (
            <div className="conv-empty new-study-entry">
              <h2>开始一个学习会话</h2>
              {/* 没有没学完的专题时只剩「从头开始」，整行不显示 */}
              {(!!unfinished.data?.length || unfinished.isError) && (
                <fieldset className="study-setup-row">
                  <legend className="study-setup-label">学习内容</legend>
                  <div className="study-entry-routes">
                    <button
                      className="study-entry-route"
                      type="button"
                      aria-pressed={!route}
                      onClick={() => select()}
                    >
                      <b>从头开始</b>
                    </button>
                    {unfinished.data?.slice(0, 3).map((entry) => (
                      <button
                        key={entry.sessionId}
                        className="study-entry-route"
                        type="button"
                        aria-pressed={route?.sessionId === entry.sessionId}
                        onClick={() => select(entry)}
                      >
                        <b>{entry.title}</b>
                        <small>
                          已会 {entry.known} / {entry.total} · 还要约{" "}
                          {routeMinutesText(entry.remainingMinutes)}
                        </small>
                      </button>
                    ))}
                  </div>
                  {unfinished.isError && <p role="status">未能加载上次的专题</p>}
                </fieldset>
              )}
              <StudySetupOptions setup={setup} onChange={setSetupDraft} />
            </div>
          )}
          {children}
        </div>
      </div>
      <div className="composer study-entry-composer">
        <label htmlFor={messageId}>这次想学什么</label>
        <Composer
          conv={conv}
          draft={draft}
          setDraft={setDraft}
          onSend={submit}
          label="这次想学什么"
          textareaId={messageId}
          sendLabel={route ? "接着学" : "开始学习"}
          attach={attach}
        />
      </div>
    </>
  );
}
