import { useState } from "react";
import { InlineRich } from "../../rich-text.tsx";
import type { WidgetView } from "../../session-model.ts";
import { RouteTree } from "../route-tree.tsx";
import { ScopeLegend, ScopeMap, ScopeSummary } from "../scope-map.tsx";
import { AskInput, AskRow } from "./confirm.tsx";
import type { WidgetActions } from "./types.ts";

/* ───────── 测底范围：思维导图 + 确认 ───────── */

export function Scope({ w, open, act }: { w: WidgetView; open: boolean; act: WidgetActions }) {
  const answered = w.status === "answered";
  const chosen = w.state?.choice?.[0];
  const [sending, setSending] = useState<string>();
  const [text, setText] = useState("");
  if (w.payload.purpose === "learning")
    return (
      <div className="ctl-b">
        <RouteTree w={w} />
      </div>
    );
  const OK = "就测这些";

  async function pick(t: string) {
    if (!open || sending || !t.trim()) return;
    setSending(t);
    await act.answer(w, { choice: [t] });
    setSending(undefined);
  }

  return (
    <div className="ctl-b">
      {w.state?.scope?.route?.details ? (
        <RouteTree w={w} />
      ) : (
        <>
          <ScopeSummary w={w} />
          <ScopeMap w={w} />
          <ScopeLegend />
        </>
      )}
      {!answered && <InlineRich className="q scope-q" text={w.payload.stem} />}
      <AskRow
        opts={[OK]}
        chosen={answered ? (chosen === OK ? OK : undefined) : sending}
        answered={answered}
        open={open}
        onPick={pick}
      />
      {answered && chosen && chosen !== OK ? (
        <div className="cfield done">
          <span className="txt">{chosen}</span>
        </div>
      ) : (
        !answered && (
          <AskInput value={text} setValue={setText} open={open} onSend={() => pick(text.trim())} />
        )
      )}
    </div>
  );
}
