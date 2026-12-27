import type { PaperJob, ServerMessage, SessionPaper } from "@vesper/server";
import { useSyncExternalStore } from "react";
import { api, isLanClient, lanReload, socket } from "./api.ts";
import type { Stroke } from "./ink.ts";
import { toast } from "./motion.tsx";
import { toPaperInk } from "./paper-ink.ts";

type InkMessage = Extract<ServerMessage, { type: "paper.ink" }>;
type WidgetPaper = { job: PaperJob; active: boolean; local?: boolean };

let current: WidgetPaper | undefined;
let connected = false;
let lastInk: InkMessage | undefined;
let localInk: { id: string; strokes: Stroke[]; choice: string[] } | undefined;
let readActiveStroke: (() => Stroke[] | undefined) | undefined;
let lifecycle = 0;
const retained = new Map<string, WidgetPaper>();
const listeners = new Set<() => void>();
const hasDraft = (job: PaperJob) => job.ink.strokes.length > 0 || job.choice.length > 0;
if (isLanClient)
  lanReload.blockWhile(
    () =>
      !!(current && hasDraft(current.job)) ||
      [...retained.values()].some(
        ({ job }) => current?.job.widgetId !== job.widgetId && hasDraft(job),
      ),
  );

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notify() {
  for (const listener of listeners) listener();
  if (isLanClient) lanReload.changed();
}

function withRecentInk(job: PaperJob): PaperJob {
  if (lastInk?.jobId !== job.id || lastInk.revision <= job.revision) return job;
  const { revision, strokes, redStrokes, choice } = lastInk;
  return { ...job, revision, choice, ink: { ...job.ink, strokes, redStrokes } };
}

/** 服务重连时纸面任务可能已被清空，把 iPad 已有的笔迹留在题卡上。 */
function retainCurrent(local = false) {
  if (!current) return;
  const job = current.job;
  const edited = local && localInk?.id === job.id ? localInk : undefined;
  const strokes = local ? readActiveStroke?.() : undefined;
  const ink = strokes ? toPaperInk(strokes) : edited ? toPaperInk(edited.strokes) : undefined;
  const draft = ink
    ? { ...job, choice: edited?.choice ?? job.choice, ink: { ...job.ink, ...ink } }
    : job;
  if (!isLanClient || hasDraft(draft))
    retained.set(job.widgetId, { job: draft, active: false, local });
  else retained.delete(job.widgetId);
  localInk = undefined;
}

function restoreCurrent(job: PaperJob | null) {
  if (current && current.job.id !== job?.id && isLanClient) retainCurrent(true);
  if (job) {
    const recent = withRecentInk(job);
    if (current?.job.id !== recent.id || current.job.revision < recent.revision)
      current = { job: recent, active: true };
    if (!retained.get(job.widgetId)?.local) retained.delete(job.widgetId);
  } else {
    current = undefined;
  }
  notify();
}

export function rememberPaperInk(id: string, strokes: Stroke[], choice: string[]) {
  localInk = { id, strokes, choice };
}

export function watchActiveStroke(read: () => Stroke[] | undefined) {
  readActiveStroke = read;
  const release = lanReload.blockWhile(() => !!read());
  return () => {
    if (readActiveStroke === read) readActiveStroke = undefined;
    release();
  };
}

export function recoveredPaperDraft(widgetId: string) {
  const draft = retained.get(widgetId);
  return draft?.local ? draft.job : undefined;
}

export function clearPaperDraft(widgetId: string) {
  if (retained.delete(widgetId)) notify();
}

export async function refreshPaper(sessionId?: string, timeoutMs?: number) {
  for (;;) {
    const version = lifecycle;
    if (sessionId) {
      const { job, drafts } = await api<SessionPaper>(
        `/api/paper?sessionId=${encodeURIComponent(sessionId)}`,
        timeoutMs ? { timeoutMs, action: "读取纸面" } : {},
      );
      if (version !== lifecycle) continue;
      for (const [widgetId, saved] of retained) {
        if (saved.job.sessionId !== sessionId || saved.local) continue;
        if (
          isLanClient &&
          hasDraft(saved.job) &&
          job?.widgetId !== widgetId &&
          !drafts.some((draft) => draft.widgetId === widgetId)
        )
          retained.set(widgetId, { ...saved, local: true });
        else retained.delete(widgetId);
      }
      for (const draft of drafts)
        if (!retained.get(draft.widgetId)?.local)
          retained.set(draft.widgetId, { job: draft, active: false });
      restoreCurrent(job);
      return;
    }
    const job = await api<PaperJob | null>("/api/paper");
    if (version !== lifecycle) continue;
    restoreCurrent(job);
    return;
  }
}

const paperViewers = new Map<string, number>();

export function watchPaper(sessionId: string) {
  paperViewers.set(sessionId, (paperViewers.get(sessionId) ?? 0) + 1);
  void refreshPaper(sessionId).catch(() => {});
  return () => {
    const count = (paperViewers.get(sessionId) ?? 1) - 1;
    if (count) paperViewers.set(sessionId, count);
    else paperViewers.delete(sessionId);
  };
}

function refreshViewers() {
  for (const sessionId of paperViewers.keys()) void refreshPaper(sessionId).catch(() => {});
}

socket.onConnection(() => {
  if (socket.isConnected()) return;
  connected = false;
  notify();
});

socket.on((message) => {
  switch (message.type) {
    case "hello":
      if (isLanClient) void refreshPaper().catch(() => {});
      refreshViewers();
      break;
    case "paper.presence":
      connected = message.connected;
      notify();
      break;
    case "paper.open":
      lifecycle++;
      restoreCurrent(message.job);
      break;
    case "paper.ink":
      if (lastInk?.jobId === message.jobId && lastInk.revision >= message.revision) break;
      lastInk = message;
      if (current?.job.id === message.jobId) restoreCurrent(current.job);
      break;
    case "paper.closed":
      lifecycle++;
      if (lastInk?.jobId === message.jobId) lastInk = undefined;
      if (current?.job.id !== message.jobId) break;
      if (isLanClient) {
        if (message.reason === "recalled") toast("电脑收回了这道题");
        if (message.reason === "submitted") toast("答案已提交");
      }
      if (message.reason === "submitted") {
        retained.delete(current.job.widgetId);
        localInk = undefined;
      } else retainCurrent();
      current = undefined;
      restoreCurrent(null);
      // 退出或被收回后向服务端取，题目卡片上接着显示
      if (isLanClient && message.reason !== "submitted") refreshViewers();
      break;
    case "session.event":
      if (isLanClient && message.event.type === "widget" && message.event.widget.status !== "open")
        clearPaperDraft(message.event.widget.id);
      break;
  }
});

export function getWidgetPaper(widgetId: string) {
  return current?.job.widgetId === widgetId ? current : retained.get(widgetId);
}

export const useWidgetPaper = (widgetId: string) =>
  useSyncExternalStore(subscribe, () => getWidgetPaper(widgetId));

export const usePaperPresence = () => useSyncExternalStore(subscribe, () => connected);

export const useCurrentPaper = () => useSyncExternalStore(subscribe, () => current?.job);
