import type { PaperJob } from "@vesper/server";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { api, lanReload, socket } from "../api.ts";
import { uploadImage } from "../images.ts";
import { drawStrokes, foldInk, inkBounds, type Stroke, strokesToBlob } from "../ink.ts";
import { toast } from "../motion.tsx";
import {
  getWidgetPaper,
  recoveredPaperDraft,
  refreshPaper,
  rememberPaperInk,
  useCurrentPaper,
  usePaperPresence,
} from "../paper-channel.ts";
import { fromPaperInk, toPaperInk } from "../paper-ink.ts";
import { Paper, PaperNotebook, SuspendPaper } from "./paper.tsx";
import type { WidgetActions } from "./widgets.tsx";

/** 电脑上看 iPad 纸面的实时笔迹（打开、退出都在 iPad 上） */
export function SessionPaperStatus({ job, active }: { job: PaperJob; active: boolean }) {
  const live = usePaperPresence() && active;
  const strokes = useMemo(() => fromPaperInk(job.ink), [job]);
  return (
    <div className="paper-live">
      <div className="paper-live-row" data-active={live}>
        <span role="status">{live ? "iPad 上作答中" : "iPad 上写的"}</span>
      </div>
      <PaperMirror strokes={strokes} label="iPad 上的笔迹" />
    </div>
  );
}

/** 退出全屏纸面后，题目卡片上留着的草稿 */
export function PaperDraft({ job }: { job: PaperJob }) {
  const strokes = useMemo(() => fromPaperInk(job.ink), [job]);
  return (
    <div className="paper-live">
      <PaperMirror strokes={strokes} label="草稿" />
    </div>
  );
}

function PaperMirror({ strokes, label }: { strokes: Stroke[]; label: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const el = canvas.current;
    const g = el?.getContext("2d");
    if (!el || !g) return;
    // 和判分图一样折叠大片空白，写得远也看得清。
    const folded = foldInk(strokes);
    const bounds = inkBounds(folded);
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
      drawStrokes(g, folded, style.color, style.getPropertyValue("--pen-red").trim());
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

  return <canvas ref={canvas} role="img" aria-label={label} />;
}

/** 交上去时带着纸面上的笔迹；extra 是卡片上选的选项、打的字。还没上过纸面就只交 extra */
export async function submitPaper(
  widgetId: string,
  sessionId: string,
  answer: WidgetActions["answer"],
  isViewing: () => boolean,
  extra: Parameters<WidgetActions["answer"]>[1] = {},
) {
  const optional = !!(extra.unknown || extra.choice?.length || extra.text || extra.images?.length);
  try {
    for (let attempt = 0; attempt < 3 && isViewing(); attempt++) {
      const snapshot = getWidgetPaper(widgetId);
      if (!snapshot) return optional ? answer({ id: widgetId }, extra) : "bad";
      const { job, active } = snapshot;
      const blob = await strokesToBlob(fromPaperInk(job.ink));
      if (!blob && !optional) return "bad";
      const image = blob && (await uploadImage(blob, 60000));
      if (!isViewing()) return null;
      if (getWidgetPaper(widgetId) !== snapshot) continue;
      if (!socket.isConnected()) throw new Error("连接已断开，请重试");
      const result = await answer(
        { id: widgetId },
        {
          ...extra,
          ...(image ? { images: [image, ...(extra.images ?? [])], ink: job.ink } : {}),
          ...(active ? { paperJobId: job.id, paperRevision: job.revision } : {}),
        },
        { paper: true },
      );
      if (result !== "bad" || !active) return result;
      await refreshPaper(sessionId, 15000);
      if (getWidgetPaper(widgetId) === snapshot) return result;
    }
    if (!isViewing()) return null;
    throw new Error("笔迹仍在更新，请重新提交");
  } catch (error) {
    toast((error as Error).message);
    return "bad";
  }
}

/** 在 iPad 上把一道题打开到全屏纸面 */
export async function openPaper(sessionId: string, widgetId: string, choice?: string[]) {
  await api<PaperJob>("/api/paper", {
    method: "POST",
    body: { sessionId, widgetId, ...(choice ? { choice } : {}) },
  });
  await refreshPaper(sessionId);
}

export function IpadSessionPaper({ children }: { children: ReactNode }) {
  const job = useCurrentPaper();
  useEffect(() => {
    void refreshPaper().catch(() => {});
  }, []);
  return (
    <>
      <SuspendPaper.Provider value={!!job}>{children}</SuspendPaper.Provider>
      <PaperNotebook>{job && <IpadPaperJob key={job.id} job={job} />}</PaperNotebook>
    </>
  );
}

const SAVE_INTERVAL_MS = 300;

const paperDraft = (job: PaperJob) => ({ strokes: fromPaperInk(job.ink), choice: job.choice });

function IpadPaperJob({ job }: { job: PaperJob }) {
  const [draft, setDraft] = useState(() => {
    const recovered = recoveredPaperDraft(job.widgetId);
    return paperDraft(
      recovered
        ? { ...job, ink: recovered.ink, choice: job.choice.length ? job.choice : recovered.choice }
        : job,
    );
  });
  const { strokes, choice } = draft;
  const choosing = job.kind === "choice" || job.kind === "multi";
  const latest = useRef(draft);
  const saved = useRef(recoveredPaperDraft(job.widgetId) ? paperDraft(job) : draft);
  const revision = useRef(job.revision);
  const lastSend = useRef(-Infinity);
  const inFlight = useRef<Promise<void> | null>(null);
  const alive = useRef(true);
  const submitTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const verifyJob = useRef(false);
  const operation = useRef<"exit" | "submit" | null>(null);
  const [busy, setBusy] = useState(false);
  const [unsure, setUnsure] = useState(false);
  const [error, setError] = useState("");
  const path = `/api/paper/${job.id}`;

  useLayoutEffect(
    () =>
      lanReload.blockWhile(
        () =>
          latest.current.strokes.length > 0 ||
          latest.current.choice.length > 0 ||
          latest.current !== saved.current ||
          operation.current !== null,
      ),
    [],
  );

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
          timeoutMs: 15000,
          action: "保存笔迹",
          body: { ...toPaperInk(snapshot.strokes), choice: snapshot.choice },
        });
        saved.current = snapshot;
        revision.current = result.revision;
      }
    };
    inFlight.current = save().finally(() => {
      inFlight.current = null;
      lanReload.changed();
    });
    return inFlight.current;
  }, [path]);

  const fail = useCallback((message: string) => {
    clearTimeout(submitTimer.current);
    operation.current = null;
    setBusy(false);
    setError(message);
    lanReload.changed();
  }, []);

  useEffect(() => {
    if (job.revision <= revision.current || latest.current !== saved.current) return;
    const next = paperDraft(job);
    revision.current = job.revision;
    latest.current = next;
    saved.current = next;
    setDraft(next);
    lanReload.changed();
  }, [job]);
  useEffect(() => {
    alive.current = true;
    if (latest.current !== saved.current) {
      rememberPaperInk(job.id, latest.current.strokes, latest.current.choice);
      void persist().catch((err: Error) => {
        if (alive.current && !operation.current) setError(err.message);
      });
    }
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

  async function finish(action: "exit" | "submit" | "unknown") {
    if (operation.current) return;
    operation.current = action === "exit" ? "exit" : "submit";
    setBusy(true);
    setError("");
    try {
      // 提交或退出可能已成功而回执丢失。重试前核实任务，绝不向下一题重发。
      if (verifyJob.current) {
        await refreshPaper(job.sessionId, 15000);
        const current = getWidgetPaper(job.widgetId);
        if (!alive.current || !current?.active || current.job.id !== job.id) return;
        verifyJob.current = false;
      }
      await persist();
      if (!alive.current) return;
      if (action === "exit") {
        verifyJob.current = true;
        await api(path, {
          method: "DELETE",
          body: { reason: "left" },
          timeoutMs: 15000,
          action: "退出",
        });
        await refreshPaper(job.sessionId, 15000);
        return;
      }
      const blob = await strokesToBlob(latest.current.strokes);
      const unknown = action === "unknown";
      // 选择题可以不打草稿，只选答案；不会的题也一样
      if (!blob && !choosing && !unknown) throw new Error("还没写答案");
      const image = blob && (await uploadImage(blob, 60000));
      if (!alive.current) return;
      verifyJob.current = true;
      await api(`${path}/submit`, {
        timeoutMs: 15000,
        action: "提交",
        method: "POST",
        body: {
          ...(image ? { image } : {}),
          ...(unknown ? { unknown } : {}),
          revision: revision.current,
        },
      });
      if (alive.current && operation.current === "submit")
        submitTimer.current = setTimeout(() => fail("尚未确认作答，请重试"), 15_000);
    } catch (error) {
      if (alive.current) fail((error as Error).message);
    }
  }

  function change(next: Partial<typeof draft>) {
    setUnsure(false);
    latest.current = { ...latest.current, ...next };
    rememberPaperInk(job.id, latest.current.strokes, latest.current.choice);
    setDraft(latest.current);
    setError("");
    void persist().catch((error: Error) => {
      if (alive.current) setError(error.message);
    });
  }

  return (
    <Paper
      session
      title="纸上作答"
      question={{
        ...job,
        id: job.widgetId,
        ...(choosing ? { type: job.kind === "multi" ? "多选" : "单选" } : {}),
      }}
      strokes={strokes}
      onInk={(strokes) => change({ strokes })}
      choice={
        choosing
          ? { value: choice.join(""), onChange: (value) => change({ choice: [...value] }) }
          : undefined
      }
      onExit={() => void finish("exit")}
      error={error}
      busy={busy}
      actions={
        <>
          <button
            className="paper-chip"
            type="button"
            disabled={busy}
            onBlur={() => setUnsure(false)}
            onClick={() => {
              // 挨着「提交」，点两下才算，免得误触
              if (unsure) void finish("unknown");
              setUnsure(!unsure);
            }}
          >
            {unsure ? "确定不会" : "不会"}
          </button>
          <button
            className="paper-chip"
            type="button"
            disabled={busy || !(choosing ? choice : strokes).length}
            aria-busy={busy}
            onClick={() => {
              setUnsure(false);
              void finish("submit");
            }}
          >
            {busy ? "处理中…" : "提交"}
          </button>
        </>
      }
    />
  );
}
