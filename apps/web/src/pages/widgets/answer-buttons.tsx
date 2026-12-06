import { DRAW_LABEL } from "@vesper/core";
import { useState } from "react";
import type { Outcome } from "../../motion.tsx";
import type { WidgetView } from "../../session-model.ts";
import type { WidgetActions } from "./types.ts";

const STEP_EXPLAIN_LABEL = "这一步没懂";

export function StepActionResult({ w }: { w: WidgetView }) {
  const action = w.state?.stepAction;
  return action ? <span>{action === "draw" ? DRAW_LABEL : STEP_EXPLAIN_LABEL}</span> : null;
}

export function QuestionActions({
  w,
  open,
  act,
}: {
  w: WidgetView;
  open: boolean;
  act: WidgetActions;
}) {
  const [busy, setBusy] = useState(false);
  async function answer(a: Parameters<WidgetActions["answer"]>[1]) {
    if (!open || busy) return;
    setBusy(true);
    try {
      await act.answer(w, a);
    } finally {
      setBusy(false);
    }
  }
  if (w.payload.step) {
    if (!open || w.status !== "open" || w.state?.result || w.state?.skipped || w.state?.pending)
      return null;
    return (
      <>
        <button
          className="btn sec sm"
          type="button"
          aria-disabled={busy || undefined}
          onClick={() => void answer({ stepAction: "explain" })}
        >
          {STEP_EXPLAIN_LABEL}
        </button>
        {act.canExplainWithFigure && (
          <button
            className="btn sec sm"
            type="button"
            aria-disabled={busy || undefined}
            onClick={() => void answer({ stepAction: "draw" })}
          >
            {DRAW_LABEL}
          </button>
        )}
      </>
    );
  }
  return (
    <button
      className="btn txt sm"
      type="button"
      aria-disabled={!open || busy || undefined}
      onClick={() => void answer({ skip: true })}
    >
      已经会了，下一个
    </button>
  );
}

/** 填空、解答题的「不会」：没作答，记成没做出来，夕星来讲（写了一半的一起带上） */
export function UnknownButton({ open, run }: { open: boolean; run: () => Promise<Outcome> }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      className="btn txt sm"
      type="button"
      aria-disabled={!open || busy || undefined}
      onClick={async () => {
        if (!open || busy) return;
        setBusy(true);
        await run();
        setBusy(false);
      }}
    >
      不会
    </button>
  );
}
