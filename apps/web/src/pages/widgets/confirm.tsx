import { DRAW_LABEL } from "@vesper/core";
import { useState } from "react";
import { ReturnIcon } from "../../icons.tsx";
import { InlineRich } from "../../rich-text.tsx";
import type { WidgetView } from "../../session-model.ts";
import type { WidgetActions } from "./types.ts";

/* ───────── 确认问题 ───────── */

export function Confirm({ w, open, act }: { w: WidgetView; open: boolean; act: WidgetActions }) {
  const answered = w.status === "answered";
  const chosen = w.state?.choice?.[0];
  const [sending, setSending] = useState<{ choice: string; draw: boolean }>();
  const [text, setText] = useState("");
  const opts = (w.payload.options ?? []).map((o) => o.text);
  const usedDrawing = w.state?.draw === true;
  const selectedDraw = usedDrawing || (!answered && sending?.draw === true);
  const withDraw =
    usedDrawing || (w.status === "open" && w.payload.explain && act.canExplainWithFigure);
  const custom = answered && chosen && !usedDrawing && !opts.includes(chosen) ? chosen : undefined;

  async function pick(t: string, draw = false) {
    if (!open || sending || !t.trim()) return;
    setSending({ choice: t, draw });
    await act.answer(w, draw ? { draw: true } : { choice: [t] });
    setSending(undefined);
  }

  const options = (
    <AskRow
      opts={opts}
      chosen={selectedDraw ? undefined : answered ? chosen : sending?.choice}
      answered={answered}
      open={open}
      onPick={pick}
    />
  );
  return (
    <div className="ctl-b">
      <InlineRich className="q" text={w.payload.stem} />
      {withDraw ? (
        <div className="figure-choices">
          {options}
          <button
            type="button"
            className={selectedDraw ? "chip figure-request" : "btn txt sm figure-request"}
            aria-pressed={selectedDraw}
            aria-disabled={!open || !!sending || undefined}
            onClick={() => void pick(DRAW_LABEL, true)}
          >
            {DRAW_LABEL}
          </button>
        </div>
      ) : (
        options
      )}
      {custom ? (
        <div className="cfield done">
          <span className="txt">{custom}</span>
        </div>
      ) : (
        !answered &&
        !w.payload.continueStudy && (
          <AskInput value={text} setValue={setText} open={open} onSend={() => pick(text.trim())} />
        )
      )}
    </div>
  );
}

/** 确认类控件的选项：第一个是推荐的，做成主按钮；其余是小块 */
export function AskRow({
  opts,
  chosen,
  answered,
  open,
  onPick,
}: {
  opts: string[];
  chosen: string | undefined;
  answered: boolean;
  open: boolean;
  onPick: (t: string) => void;
}) {
  return (
    <fieldset className={`ask-row${answered || !open ? " answered" : ""}`} aria-label="选项">
      {opts.map((t, i) => (
        <button
          // biome-ignore lint/suspicious/noArrayIndexKey: 选项文字可能重复（旧数据里还有空的），带上位置
          key={`${i}:${t}`}
          type="button"
          className={i === 0 ? "btn pri sm" : "chip"}
          aria-pressed={chosen === t}
          aria-disabled={!open || undefined}
          onClick={() => onPick(t)}
        >
          <InlineRich text={t} />
        </button>
      ))}
    </fieldset>
  );
}

/** 确认类控件下面的输入框：和选项一样大，回车图标在框里 */
export function AskInput({
  value,
  setValue,
  open,
  onSend,
}: {
  value: string;
  setValue: (s: string) => void;
  open: boolean;
  onSend: () => void;
}) {
  return (
    <label className="cfield ask-in">
      <textarea
        rows={1}
        aria-label="直接问"
        value={value}
        readOnly={!open}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            onSend();
          }
        }}
      />
      <button
        type="button"
        className={`ret${value.trim() ? " on" : ""}`}
        aria-label="发送（回车）"
        title="发送（回车）"
        disabled={!open || !value.trim()}
        onClick={onSend}
      >
        <ReturnIcon />
      </button>
    </label>
  );
}
