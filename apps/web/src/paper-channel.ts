import type { PaperJob, ServerMessage, SessionPaper } from "@vesper/server";
import { useSyncExternalStore } from "react";
import { api, isLanClient, socket } from "./api.ts";
import { toast } from "./motion.tsx";

type Relay = Extract<ServerMessage, { type: "paper.submit" }>;
type InkMessage = Extract<ServerMessage, { type: "paper.ink" }>;
type WidgetPaper = { job: PaperJob; active: boolean };

let current: WidgetPaper | undefined;
let connected = false;
let lastInk: InkMessage | undefined;
let lifecycle = 0;
let watched: string | null = null;
const retained = new Map<string, WidgetPaper>();
const viewers = new Map<symbol, { sessionId: string; relay: (m: Relay) => void }>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notify() {
  for (const listener of listeners) listener();
}

function updateWatch() {
  if (!socket.isConnected() || isLanClient) return;
  const visible = [...viewers.values()];
  const sessionId =
    visible.find((view) => view.sessionId === current?.job.sessionId)?.sessionId ??
    visible[0]?.sessionId ??
    null;
  if (watched === sessionId) return;
  watched = sessionId;
  socket.send({ type: "paper.watch", sessionId });
}

function withRecentInk(job: PaperJob): PaperJob {
  if (lastInk?.jobId !== job.id || lastInk.revision <= job.revision) return job;
  const { revision, strokes, redStrokes } = lastInk;
  return { ...job, revision, ink: { ...job.ink, strokes, redStrokes } };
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
  updateWatch();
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

export function watchPaper(sessionId: string, relay: (m: Relay) => void) {
  const key = Symbol();
  viewers.set(key, { sessionId, relay });
  updateWatch();
  void refreshPaper(sessionId).catch(() => {});
  return () => {
    viewers.delete(key);
    updateWatch();
  };
}

socket.onConnection(() => {
  if (socket.isConnected()) return;
  watched = null;
  connected = false;
  notify();
});

socket.on((message) => {
  switch (message.type) {
    case "hello":
      if (isLanClient) {
        void refreshPaper().catch(() => {});
      } else {
        updateWatch();
        for (const sessionId of new Set([...viewers.values()].map((view) => view.sessionId)))
          void refreshPaper(sessionId).catch(() => {});
      }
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
      break;
    case "paper.submit":
      [...viewers.values()].find((view) => view.sessionId === message.sessionId)?.relay(message);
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
