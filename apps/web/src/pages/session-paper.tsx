import { Link } from "@tanstack/react-router";
import type { PaperJob } from "@vesper/server";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, socket } from "../api.ts";
import { uploadImage } from "../images.ts";
import { drawStrokes, inkBounds, type Stroke, strokesToBlob } from "../ink.ts";
import { toast } from "../motion.tsx";
import {
  getWidgetPaper,
  refreshPaper,
  useCurrentPaper,
  usePaperPresence,
} from "../paper-channel.ts";
import { fromPaperInk, toPaperInk } from "../paper-ink.ts";
import { openSettings } from "../settings-dialog.tsx";
import { Paper, SuspendPaper } from "./paper.tsx";
import type { WidgetActions } from "./widgets.tsx";

export function SessionPaperStatus({
  job,
  active,
  onSend,
  onRecall,
  disabled,
}: {
  job: PaperJob | undefined;
  active: boolean;
  onSend: () => void;
  onRecall: () => void;
  disabled: boolean;
}) {
  const connected = usePaperPresence();
  const strokes = useMemo(() => (job ? fromPaperInk(job.ink) : []), [job]);
  return (
    <div className="paper-live">
      <div className="paper-live-row" data-active={active && connected}>
        <span role="status">
          {!connected ? "iPad 没连上" : active ? "iPad 上作答中" : "iPad 上退出了"}
        </span>
        {!connected ? (
          <button type="button" className="link" onClick={() => openSettings("ipad")}>
            设置
          </button>
        ) : (
          <button
            className="btn txt sm"
            type="button"
            onClick={active ? onRecall : onSend}
            disabled={disabled}
          >
            {active ? "收回" : "再发到 iPad"}
          </button>
        )}
      </div>
      {(connected || !!strokes.length) && <PaperMirror strokes={strokes} />}
    </div>
  );
}

function PaperMirror({ strokes }: { strokes: Stroke[] }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const el = canvas.current;
    const g = el?.getContext("2d");
    if (!el || !g) return;
    const bounds = inkBounds(strokes);
    const paint = () => {
      const width = el.clientWidth;
      const height = el.clientHeight;
      const dpr = devicePixelRatio || 1;
      el.width = Math.round(width * dpr);
      el.height = Math.round(height * dpr);
      if (!bounds || !width || !height) return;
      const scale = Math.min(1, width / bounds.width, height / bounds.height) * dpr;
      g.setTransform(scale, 0, 0, scale, -bounds.x * scale, -bounds.y * scale);
      const style = getComputedStyle(el);
      drawStrokes(g, strokes, style.color, style.getPropertyValue("--pen-red").trim());
    };
    paint();
    const resize = new ResizeObserver(paint);
    resize.observe(el);
    const theme = new MutationObserver(paint);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => {
      resize.disconnect();
      theme.disconnect();
    };
  }, [strokes]);

  return <canvas ref={canvas} role="img" aria-label="iPad 上的笔迹" />;
}

export async function submitDesktopPaper(
  widgetId: string,
  sessionId: string,
  answer: WidgetActions["answer"],
  isViewing: () => boolean,
) {
  try {
    for (let attempt = 0; attempt < 3 && isViewing(); attempt++) {
      const snapshot = getWidgetPaper(widgetId);
      if (!snapshot) return "bad";
      const { job, active } = snapshot;
      const blob = await strokesToBlob(fromPaperInk(job.ink));
      if (!blob) return "bad";
      const image = await uploadImage(blob);
      if (!isViewing()) return null;
      if (getWidgetPaper(widgetId) !== snapshot) continue;
      if (!socket.isConnected()) throw new Error("电脑连接已断开，请重试");
      const result = await answer(
        { id: widgetId },
        {
          images: [image],
          ink: job.ink,
          ...(active ? { paperJobId: job.id, paperRevision: job.revision } : {}),
        },
        { paper: true },
      );
      if (result !== "bad" || !active) return result;
      await refreshPaper(sessionId);
      if (getWidgetPaper(widgetId) === snapshot) return result;
    }
    if (!isViewing()) return null;
    throw new Error("笔迹仍在更新，请重新提交");
  } catch (error) {
    toast((error as Error).message);
    return "bad";
  }
}

export async function openIpadPaper(sessionId: string, widgetId: string) {
  await api<PaperJob>("/api/paper", { method: "POST", body: { sessionId, widgetId } });
  await refreshPaper();
}

export function IpadSessionPaper({ children }: { children: ReactNode }) {
  const job = useCurrentPaper();
  useEffect(() => {
    void refreshPaper().catch(() => {});
  }, []);
  return (
    <>
      <SuspendPaper.Provider value={!!job}>{children}</SuspendPaper.Provider>
      {job && <IpadPaperJob key={job.id} job={job} />}
    </>
  );
}

const SAVE_INTERVAL_MS = 300;

function IpadPaperJob({ job }: { job: PaperJob }) {
  const [strokes, setStrokes] = useState(() => fromPaperInk(job.ink));
  const latest = useRef(strokes);
  const saved = useRef(strokes);
  const revision = useRef(job.revision);
  const lastSend = useRef(-Infinity);
  const inFlight = useRef<Promise<void> | null>(null);
  const alive = useRef(true);
  const submitTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const operation = useRef<"exit" | "submit" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const path = `/api/paper/${job.id}`;

  const persist = useCallback((): Promise<void> => {
    if (inFlight.current) return inFlight.current;
    const save = async () => {
      while (alive.current && latest.current !== saved.current) {
        const wait = SAVE_INTERVAL_MS - (performance.now() - lastSend.current);
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
        if (!alive.current) return;
        const snapshot = latest.current;
        lastSend.current = performance.now();
        const result = await api<{ revision: number }>(`${path}/ink`, {
          method: "PUT",
          body: toPaperInk(snapshot),
        });
        saved.current = snapshot;
        revision.current = result.revision;
      }
    };
    inFlight.current = save().finally(() => {
      inFlight.current = null;
    });
    return inFlight.current;
  }, [path]);

  const fail = useCallback((message: string) => {
    clearTimeout(submitTimer.current);
    operation.current = null;
    setBusy(false);
    setError(message);
  }, []);

  useEffect(() => {
    if (job.revision <= revision.current || latest.current !== saved.current) return;
    const next = fromPaperInk(job.ink);
    revision.current = job.revision;
    latest.current = next;
    saved.current = next;
    setStrokes(next);
  }, [job]);
  useEffect(() => {
    alive.current = true;
    const unsubscribe = socket.on((message) => {
      if (
        message.type === "paper.submit.failed" &&
        message.jobId === job.id &&
        operation.current === "submit"
      )
        fail(message.error);
      if (message.type === "hello" && !operation.current && latest.current !== saved.current)
        void persist().then(
          () => {
            if (alive.current && !operation.current) setError("");
          },
          (err: Error) => {
            if (alive.current && !operation.current) setError(err.message);
          },
        );
    });
    return () => {
      alive.current = false;
      clearTimeout(submitTimer.current);
      unsubscribe();
    };
  }, [fail, job.id, persist]);

  async function finish(action: "exit" | "submit") {
    if (operation.current) return;
    operation.current = action;
    setBusy(true);
    setError("");
    try {
      await persist();
      if (!alive.current) return;
      if (action === "exit") {
        await api(path, { method: "DELETE", body: { reason: "left" } });
        await refreshPaper();
        return;
      }
      const blob = await strokesToBlob(latest.current);
      if (!blob) throw new Error("还没写答案");
      const image = await uploadImage(blob);
      if (!alive.current) return;
      await api(`${path}/submit`, { method: "POST", body: { image, revision: revision.current } });
      if (alive.current && operation.current === "submit")
        submitTimer.current = setTimeout(() => fail("尚未确认作答，请重试"), 15_000);
    } catch (error) {
      if (alive.current) fail((error as Error).message);
    }
  }

  return (
    <Paper
      session
      title="纸上作答"
      question={job}
      strokes={strokes}
      onInk={(next) => {
        latest.current = next;
        setStrokes(next);
        setError("");
        void persist().catch((error: Error) => {
          if (alive.current) setError(error.message);
        });
      }}
      onExit={() => void finish("exit")}
      error={error}
      busy={busy}
      actions={
        <button
          className="paper-chip"
          type="button"
          disabled={busy || !strokes.length}
          aria-busy={busy}
          onClick={() => void finish("submit")}
        >
          {busy ? "处理中…" : "提交"}
        </button>
      }
    />
  );
}
