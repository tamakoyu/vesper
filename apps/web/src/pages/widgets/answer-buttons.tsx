import { useState } from "react";
import type { Outcome } from "../../motion.tsx";
import type { WidgetView } from "../../session-model.ts";
import type { WidgetActions } from "./types.ts";

/** 题目卡片上的「已经会了，下一个」：不作答，让夕星直接讲下一个 */
export function SkipButton({ w, open, act }: { w: WidgetView; open: boolean; act: WidgetActions }) {
  const [busy, setBusy] = useState(false);
  if (w.payload.step) return null;
  return (
    <button
      className="btn txt sm"
      type="button"
      aria-disabled={!open || busy || undefined}
      onClick={async () => {
        if (!open || busy) return;
        setBusy(true);
        await act.answer(w, { skip: true });
        setBusy(false);
      }}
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
