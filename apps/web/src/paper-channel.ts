import type { PaperJob, ServerMessage, SessionPaper } from "@vesper/server";
import { useSyncExternalStore } from "react";
import { api, isLanClient, socket } from "./api.ts";
import { toast } from "./motion.tsx";

type InkMessage = Extract<ServerMessage, { type: "paper.ink" }>;
type WidgetPaper = { job: PaperJob; active: boolean };

let current: WidgetPaper | undefined;
let connected = false;
let lastInk: InkMessage | undefined;
let lifecycle = 0;
const retained = new Map<string, WidgetPaper>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notify() {
  for (const listener of listeners) listener();
}

function withRecentInk(job: PaperJob): PaperJob {
  if (lastInk?.jobId !== job.id || lastInk.revision <= job.revision) return job;
  const { revision, strokes, redStrokes, choice } = lastInk;
  return { ...job, revision, choice, ink: { ...job.ink, strokes, redStrokes } };
}

function restoreCurrent(job: PaperJob | null) {
  if (job) {
    const recent = withRecentInk(job);
    if (current?.job.id !== recent.id || current.job.revision < recent.revision)
      current = { job: recent, active: true };
    retained.delete(job.widgetId);
  } else {
    current = undefined;
  }
  notify();
}

export async function refreshPaper(sessionId?: string) {
  for (;;) {
    const version = lifecycle;
    if (sessionId) {
      const { job, drafts } = await api<SessionPaper>(
        `/api/paper?sessionId=${encodeURIComponent(sessionId)}`,
      );
      if (version !== lifecycle) continue;
      for (const [widgetId, saved] of retained) {
        if (saved.job.sessionId === sessionId) retained.delete(widgetId);
      }
      for (const draft of drafts) retained.set(draft.widgetId, { job: draft, active: false });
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
      } else if (message.reason !== "submitted") {
        retained.set(current.job.widgetId, { ...current, active: false });
      }
      restoreCurrent(null);
      // iPad 自己不存草稿：退出或被收回后向服务端取，题目卡片上接着显示
      if (isLanClient && message.reason !== "submitted") refreshViewers();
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
