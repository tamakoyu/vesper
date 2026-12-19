import type { LessonLink, UnfinishedRoute } from "@vesper/agent";
import {
  normalizeStudySetup,
  STUDY_MODES,
  type StudyMode,
  type StudySetup,
  studyTopics,
} from "@vesper/core";
import { type ReactNode, useEffect, useState } from "react";
import { duration } from "../arrangement.ts";
import type { Conversation } from "../conversation.ts";
import { useUnfinishedRoutes } from "../queries.ts";
import { type Opening, takeStart } from "../start-session.ts";
import { FollowLesson, lessonDate } from "./follow-lesson.tsx";
import { SetupOption } from "./study-setup.tsx";
import { type Attachments, Composer, type useStickToBottom } from "./timeline.tsx";
import "./new-study-entry.css";

export function lessonHint(lessons: LessonLink[] | undefined, draft: string) {
  if (!draft.trim() || !lessons?.length) return;
  const subjects = new Set(lessons.map((l) => l.subject));
  const hits = [...subjects].flatMap((subject) => {
    const matches = studyTopics(subject, draft);
    const ids = new Set(matches.flatMap((m) => m.points.map((p) => p.id)));
    const link = lessons.find(
      (l) =>
        l.subject === subject &&
        (l.title === draft.trim() ||
          (l.pointIds.every((id) => ids.has(id)) &&
            matches.every((m) => m.points.some((p) => l.pointIds.includes(p.id))))),
    );
    return link ? [link] : [];
  });
  return hits.length === 1 ? hits[0] : undefined;
}

export function NewStudyEntry({
  conv,
  draft,
  setDraft,
  onSend,
  onContinue,
  attach,
  scroll,
  children,
}: {
  conv: Conversation;
  draft: string;
  setDraft: (text: string) => void;
  onContinue: (c: NonNullable<UnfinishedRoute["continuation"]>) => void;
  onSend: (text: string, setup: StudySetup | null, subject?: string) => void;
  attach: Attachments;
  scroll: Pick<ReturnType<typeof useStickToBottom>, "ref" | "onScroll">;
  children: ReactNode;
}) {
  const unfinished = useUnfinishedRoutes();
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    if (!unfinished.isLoading) return;
    const id = setTimeout(() => setLoading(true), 1500);
    return () => clearTimeout(id);
  }, [unfinished.isLoading]);
  const [route, setRoute] = useState<UnfinishedRoute>();
  const [mode, setMode] = useState<StudyMode>();
  const [opening, setOpening] = useState<Opening>();
  const history =
    !route && !attach.items.length && (!mode || mode === "learn" || mode === "refresh")
      ? lessonHint(unfinished.lessons?.data, draft)
      : undefined;
  const showOptions = !conv.live || !!conv.live.error;
  const { busy, send } = conv;
  useEffect(() => {
    const start = takeStart();
    if (start) setOpening(start);
  }, []);
  useEffect(() => {
    if (
      opening &&
      !busy &&
      send(
        opening.text,
        undefined,
        [],
        [],
        opening.mode ? { version: 2, mode: opening.mode } : { version: 2 },
      )
    )
      setOpening(undefined);
  }, [opening, busy, send]);

  function select(entry?: UnfinishedRoute) {
    if (route?.sessionId === entry?.sessionId) return;
    setOpening(undefined);
    setRoute(entry);
    setMode(
      entry?.continuation?.mode ??
        (entry ? normalizeStudySetup({ kind: entry.kind }).mode : undefined),
    );
    setDraft(entry ? `接着学${entry.topic}` : "");
  }
  function submit() {
    if (attach.uploading || busy || (!draft.trim() && !attach.items.length)) return;
    if (
      route?.continuation &&
      mode === route.continuation.mode &&
      draft.trim() === `接着学${route.topic}` &&
      !attach.items.length
    ) {
      return onContinue(route.continuation);
    }
    const subject =
      route && draft.trim().startsWith(`接着学${route.topic}`) ? route.subject : undefined;
    const legacy =
      route &&
      !route.continuation &&
      subject &&
      mode === normalizeStudySetup({ kind: route.kind }).mode;
    onSend(
      draft,
      legacy
        ? { kind: route.kind, depth: route.depth }
        : mode
          ? { version: 2, mode }
          : { version: 2 },
      subject,
    );
  }

  return (
    <>
      <div className="msgs" ref={scroll.ref} onScroll={scroll.onScroll}>
        <div className="msgs-in">
          {showOptions && (
            <div className="conv-empty new-study-entry">
              <h2>开始一个学习会话</h2>
              {loading && unfinished.isLoading && <span role="status">正在读取上次的专题…</span>}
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
                          {entry.continuation ? (
                            <>
                              已完成 {entry.continuation.completed.length} 项 · 还要约{" "}
                              {duration(entry.continuation.remainingMinutes)}
                            </>
                          ) : (
                            <>
                              已会 {entry.known} / {entry.total} · 还要约{" "}
                              {duration(entry.remainingMinutes)}
                            </>
                          )}
                        </small>
                      </button>
                    ))}
                  </div>
                  {unfinished.isError && (
                    <p role="alert">
                      未能加载上次的专题{" "}
                      <button
                        type="button"
                        className="btn sec sm"
                        onClick={() => void unfinished.refetch()}
                      >
                        重试
                      </button>
                    </p>
                  )}
                </fieldset>
              )}
              {history && (
                <div className="resume-line">
                  <span>
                    学完了 {lessonDate(history)} · {history.title}
                  </span>
                  <FollowLesson link={history} disabled={busy} onStart={() => setDraft("")} />
                </div>
              )}
              <div className="study-setup-optionset">
                <fieldset className="study-setup-row mode-line">
                  <legend className="study-setup-label">学习情况</legend>
                  <div className="study-setup-options">
                    <SetupOption selected={!mode} onClick={() => setMode(undefined)}>
                      智能判断
                    </SetupOption>
                    {(Object.keys(STUDY_MODES) as StudyMode[]).map((m) => (
                      <SetupOption
                        key={m}
                        selected={mode === m}
                        onClick={() => setMode(mode === m ? undefined : m)}
                      >
                        {STUDY_MODES[m]}
                      </SetupOption>
                    ))}
                  </div>
                </fieldset>
              </div>
            </div>
          )}
          {children}
        </div>
      </div>
      <div className="composer study-entry-composer">
        <Composer
          conv={conv}
          draft={draft}
          setDraft={setDraft}
          onSend={submit}
          label="这次想学什么"
          attach={attach}
        />
      </div>
    </>
  );
}
