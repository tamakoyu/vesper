import { useEffect, useRef, useState } from "react";
import { isLanClient } from "../../api.ts";
import { type Outcome, toast } from "../../motion.tsx";
import { clearPaperDraft, useWidgetPaper } from "../../paper-channel.ts";
import type { WidgetView } from "../../session-model.ts";
import { openPaper, PaperDraft, SessionPaperStatus, submitPaper } from "../session-paper.tsx";
import type { WidgetActions } from "./types.ts";

/* ───────── 全屏纸面（选择 / 填空 / 解答共用） ───────── */

type PaperState = ReturnType<typeof usePaper>;

/** 一道题的全屏纸面：只在 iPad 上打开，电脑上看实时笔迹；交的时候带上纸面的笔迹 */
export function usePaper(w: WidgetView, open: boolean, act: WidgetActions) {
  const paper = useWidgetPaper(w.id);
  useEffect(() => {
    if (isLanClient && paper && !paper.active && w.status !== "open") clearPaperDraft(w.id);
  }, [paper, w.id, w.status]);
  const [pending, setPending] = useState(false);
  const viewing = useRef(true);
  useEffect(() => {
    viewing.current = true;
    return () => {
      viewing.current = false;
    };
  }, []);
  const { sessionId } = act;

  async function send(choice?: string[]) {
    if (!open || pending || !sessionId) return;
    setPending(true);
    try {
      await openPaper(sessionId, w.id, choice);
    } catch (error) {
      toast((error as Error).message);
    } finally {
      setPending(false);
    }
  }

  return {
    job: paper?.job,
    active: !!paper?.active,
    pending,
    send: (choice?: string[]) => void send(choice),
    submit: (extra: Parameters<typeof submitPaper>[4] = {}): Promise<Outcome> =>
      sessionId && paper
        ? submitPaper(w.id, sessionId, act.answer, () => viewing.current, extra)
        : act.answer(w, extra),
  };
}

/** iPad 上点「纸上作答」进全屏纸面；电脑上没有这个按钮 */
export function PaperButton({
  paper,
  open,
  primary,
  onSend,
}: {
  paper: PaperState;
  open: boolean;
  primary: boolean;
  onSend: () => void;
}) {
  if (!isLanClient) return null;
  return (
    <button
      className={`btn ${primary ? "pri" : "sec"} sm`}
      type="button"
      disabled={!open || paper.pending}
      onClick={onSend}
    >
      {paper.pending ? "正在打开…" : "纸上作答"}
    </button>
  );
}

/** 电脑上看 iPad 的实时笔迹；iPad 上退出纸面后留着草稿的样子 */
export function PaperPanel({ paper: { job, active } }: { paper: PaperState }) {
  if (!job || (!job.ink.strokes.length && (isLanClient || !active))) return null;
  return isLanClient ? <PaperDraft job={job} /> : <SessionPaperStatus job={job} active={active} />;
}
