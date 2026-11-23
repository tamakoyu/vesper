/**
 * 会话里的控件（plan.md 5.2）：选择 / 多选 / 填空 / 解答 / 确认问题。样子照 docs/m3-sample.html，交互照 docs/motion.md。
 * 控件是会话里唯一带框的东西。作答走 WebSocket（widget.answer），判分结果由服务端推回来；AI 判的分可以纠正。
 */

import type { AnswerResult } from "@vesper/core";
import { LEVELS } from "@vesper/core";
import { useEffect, useRef, useState } from "react";
import { type Outcome, SubmitButton } from "../motion.tsx";
import { InlineRich, RichText } from "../rich-text.tsx";
import { CORRECT_TO, RESULT_TEXT, scoreText, type WidgetView } from "../session-model.ts";

export interface WidgetActions {
  /** 能不能作答：只读存档、这一回合还没结束时不能 */
  canAnswer: boolean;
  answer: (w: WidgetView, a: { choice?: string[]; text?: string }) => Promise<Outcome>;
  correct: (w: WidgetView, to: AnswerResult) => void;
  /** 解答题「不会，讲一下」：发一句话给夕星 */
  askHelp: (w: WidgetView) => void;
}

const KIND_NAME: Record<WidgetView["kind"], string> = {
  choice: "选择题",
  multi: "多选题",
  blank: "填空题",
  essay: "解答题",
  confirm: "确认一下",
};

export function Widget({ w, act }: { w: WidgetView; act: WidgetActions }) {
  const level = w.payload.difficulty ? LEVELS[w.payload.difficulty - 1]?.name : undefined;
  const side =
    w.kind === "confirm"
      ? w.status === "answered"
        ? "已回答"
        : ""
      : [w.payload.source, level].filter(Boolean).join(" · ");
  const open = w.status === "open" && act.canAnswer;
  return (
    <section className="ctl" aria-label={KIND_NAME[w.kind]}>
      <div className="ctl-h">
        <b>{KIND_NAME[w.kind]}</b>
        <span>{w.status === "expired" ? "已过期" : side}</span>
      </div>
      {w.kind === "choice" || w.kind === "multi" ? (
        <Choice w={w} open={open} act={act} />
      ) : w.kind === "blank" ? (
        <Blank w={w} open={open} act={act} />
      ) : w.kind === "essay" ? (
        <Essay w={w} open={open} act={act} />
      ) : (
        <Confirm w={w} open={open} act={act} />
      )}
    </section>
  );
}

/* ───────── 选择 / 多选 ───────── */

function Choice({ w, open, act }: { w: WidgetView; open: boolean; act: WidgetActions }) {
  const multi = w.kind === "multi";
  const [picked, setPicked] = useState<string[]>([]);
  const [sending, setSending] = useState(false);
  const st = w.state;
  const answered = w.status === "answered" && !!st;
  const mine = answered ? (st.choice ?? []) : picked;
  const right = st?.correct ?? [];

  async function pickOne(k: string) {
    if (!open || sending) return;
    setPicked([k]);
    setSending(true);
    const res = await act.answer(w, { choice: [k] });
    setSending(false);
    if (res !== "ok") setPicked([]);
  }

  return (
    <>
      <div className="ctl-b">
        <InlineRich className="q" text={w.payload.stem} />
        <fieldset className={`opts${answered || !open ? " answered" : ""}`} aria-label="选项">
          {(w.payload.options ?? []).map((o) => {
            const isMine = mine.includes(o.key);
            const isRight = answered && right.includes(o.key);
            const mark = !answered
              ? ""
              : isMine && isRight
                ? "✓ 对"
                : isMine
                  ? "✗ 你的答案"
                  : isRight
                    ? "✓ 正确答案"
                    : "";
            const cls = [
              "opt",
              isMine && "pick",
              isRight && "right",
              answered && isMine && !isRight && "wrong",
            ]
              .filter(Boolean)
              .join(" ");
            return (
              <button
                key={o.key}
                type="button"
                className={cls}
                aria-pressed={isMine}
                aria-disabled={!open || undefined}
                onClick={() =>
                  multi
                    ? open &&
                      setPicked((p) =>
                        p.includes(o.key) ? p.filter((x) => x !== o.key) : [...p, o.key],
                      )
                    : pickOne(o.key)
                }
              >
                <span className="l">{o.key}</span>
                <InlineRich text={o.text} />
                <span className="r">{mark}</span>
              </button>
            );
          })}
        </fieldset>
      </div>
      <div className="ctl-f">
        {answered ? (
          <>
            {st.result && <Verdict result={st.result} plain />}
            <span>{st.result === "correct" ? "已记一条作答" : "已记一条作答 · 已进错题本"}</span>
          </>
        ) : w.status === "expired" ? (
          <span>这道题没有作答</span>
        ) : sending ? (
          <span>提交中…</span>
        ) : (
          <span>{multi ? "可以选多个，选好了提交" : "选一个，提交后自动记录"}</span>
        )}
        {multi && w.status !== "expired" && (
          <>
            <span className="sp" />
            <SubmitButton
              label="提交答案"
              doneLabel="已提交"
              done={answered}
              ready={open && picked.length > 0}
              run={() => act.answer(w, { choice: picked })}
            />
          </>
        )}
      </div>
    </>
  );
}

/* ───────── 判分结果和纠正 ───────── */

function Verdict({
  result,
  score,
  max,
  corrected,
  plain,
}: {
  result: AnswerResult;
  score?: number | null | undefined;
  max?: number | null | undefined;
  corrected?: boolean | undefined;
  /** 选择题：服务端按标准答案判，说「答对 / 答错」 */
  plain?: boolean;
}) {
  const r = RESULT_TEXT[result];
  const name = plain ? (r.tone === "ok" ? "答对" : "答错") : r.name;
  const s = scoreText(score, max);
  return (
    <span className={`vd ${r.tone}`}>
      {r.mark} {name}
      {s && ` · ${s}`}
      {corrected && "（已纠正）"}
    </span>
  );
}

/** 「纠正为：对 / 部分对 / 错 · 算了」，当前结果是按下状态；Esc 关掉 */
function Rejudge({
  current,
  onPick,
  onClose,
}: {
  current: AnswerResult;
  onPick: (r: AnswerResult) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLFieldSetElement>(null);
  useEffect(() => {
    (ref.current?.querySelector('[aria-pressed="true"]') as HTMLElement | null)?.focus();
  }, []);
  return (
    <fieldset
      className="rj"
      ref={ref}
      aria-label="纠正判分"
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose();
      }}
    >
      <span>纠正为</span>
      {CORRECT_TO.map((r) => (
        <button
          key={r}
          type="button"
          className="chip"
          aria-pressed={current === r}
          onClick={() => {
            onClose();
            if (r !== current) onPick(r);
          }}
        >
          {RESULT_TEXT[r].name}
        </button>
      ))}
      <span className="sp" />
      <button className="btn txt sm" type="button" onClick={onClose}>
        算了
      </button>
    </fieldset>
  );
}

/** 判完分的脚注：结果 + 说明 + 「纠正」 */
function GradedFoot({
  w,
  act,
  note,
}: {
  w: WidgetView;
  act: WidgetActions;
  note?: React.ReactNode;
}) {
  const [rj, setRj] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const st = w.state;
  if (!st?.result) return null;
  // 关掉纠正那一行时焦点回到「纠正」按钮，不丢
  const close = () => {
    setRj(false);
    btn.current?.focus();
  };
  return (
    <>
      <div className="ctl-f">
        <Verdict result={st.result} score={st.score} max={st.maxScore} corrected={st.corrected} />
        {note}
        <span className="sp" />
        {w.eventId && (
          <button
            ref={btn}
            className="btn txt sm"
            type="button"
            aria-expanded={rj}
            onClick={() => setRj((v) => !v)}
          >
            纠正
          </button>
        )}
      </div>
      {rj && <Rejudge current={st.result} onPick={(r) => act.correct(w, r)} onClose={close} />}
    </>
  );
}

/** 「已交上去，夕星在判分」：交了填空 / 解答、模型还没 grade_answer 时 */
function JudgingNote() {
  return (
    <span className="judging" role="status">
      <svg className="spin" viewBox="0 0 16 16" aria-hidden="true">
        <circle
          cx="8"
          cy="8"
          r="6"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeDasharray="2.2 4"
          strokeLinecap="round"
        />
      </svg>
      已交上去，夕星在判分
    </span>
  );
}

function Judging() {
  return (
    <div className="ctl-f">
      <JudgingNote />
    </div>
  );
}

/* ───────── 填空 ───────── */

function Blank({ w, open, act }: { w: WidgetView; open: boolean; act: WidgetActions }) {
  const st = w.state;
  const answered = w.status === "answered";
  const [text, setText] = useState("");
  const btnBox = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const value = answered ? (st?.text ?? "") : text;
  return (
    <>
      <div className="ctl-b">
        <InlineRich className="q" text={w.payload.stem} />
        <div className="fill" ref={btnBox}>
          <input
            ref={inputRef}
            className="input"
            placeholder="填答案，公式直接写，比如 r^2"
            aria-label="填空"
            autoComplete="off"
            spellCheck={false}
            readOnly={!open}
            value={value}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                btnBox.current?.querySelector<HTMLButtonElement>(".mbtn")?.click();
              }
            }}
          />
          {w.status !== "expired" && (
            <SubmitButton
              label="提交答案"
              doneLabel="已提交"
              done={answered}
              ready={open && !!text.trim()}
              onNotReady={() => inputRef.current?.focus()}
              run={() => act.answer(w, { text: text.trim() })}
            />
          )}
        </div>
        <div className="fill-pre" aria-live="off">
          <span className="lb">预览</span>
          {value.trim() && <InlineRich text={`$${value.trim().replace(/\$/g, "")}$`} />}
        </div>
      </div>
      {st?.pending ? (
        <Judging />
      ) : st?.result ? (
        <GradedFoot
          w={w}
          act={act}
          note={st.feedback ? <InlineRich className="fb" text={st.feedback} /> : undefined}
        />
      ) : (
        <div className="ctl-f">
          <span>
            {w.status === "expired" ? "这道题没有作答" : "可以写公式，比如 r^2，下面实时预览"}
          </span>
        </div>
      )}
    </>
  );
}

/* ───────── 解答 ───────── */

function Essay({ w, open, act }: { w: WidgetView; open: boolean; act: WidgetActions }) {
  const st = w.state;
  const answered = w.status === "answered";
  const [text, setText] = useState("");
  const areaRef = useRef<HTMLTextAreaElement>(null);
  return (
    <>
      <div className="ctl-b">
        <InlineRich className="q" text={w.payload.stem} />
        {answered ? (
          <RichText className="ans-done" text={st?.text ?? ""} />
        ) : (
          <textarea
            ref={areaRef}
            className="ans-text"
            placeholder="写下过程，公式用 $…$"
            aria-label="解答"
            readOnly={!open}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        )}
      </div>
      {answered && st?.feedback && (
        <div className="ctl-b judge">
          <RichText text={st.feedback} />
        </div>
      )}
      {st?.result ? (
        <GradedFoot w={w} act={act} />
      ) : w.status === "expired" ? (
        <div className="ctl-f">
          <span>这道题没有作答</span>
        </div>
      ) : (
        // 交了以后提交按钮留着播完对勾、换成「已提交」，左边换成判分中
        <div className="ctl-f">
          {answered ? (
            <JudgingNote />
          ) : (
            <>
              <button
                className="btn txt sm"
                type="button"
                onClick={() => open && setText("")}
                aria-disabled={!open || undefined}
              >
                清空
              </button>
              <span className="sp" />
              <button
                className="btn txt sm"
                type="button"
                onClick={() => open && act.askHelp(w)}
                aria-disabled={!open || undefined}
              >
                不会，讲一下
              </button>
            </>
          )}
          {answered && <span className="sp" />}
          <SubmitButton
            className="btn pri sm"
            label="提交答案"
            doneLabel="已提交"
            done={answered}
            ready={open && !!text.trim()}
            onNotReady={() => areaRef.current?.focus()}
            run={() => act.answer(w, { text: text.trim() })}
          />
        </div>
      )}
    </>
  );
}

/* ───────── 确认问题 ───────── */

function Confirm({ w, open, act }: { w: WidgetView; open: boolean; act: WidgetActions }) {
  const answered = w.status === "answered";
  const chosen = w.state?.choice?.[0];
  const [sending, setSending] = useState<string>();
  const [other, setOther] = useState(false);
  const [text, setText] = useState("");
  const opts = (w.payload.options ?? []).map((o) => o.text);
  const custom = answered && chosen && !opts.includes(chosen) ? chosen : undefined;

  async function pick(t: string) {
    if (!open || sending) return;
    setSending(t);
    await act.answer(w, { choice: [t] });
    setSending(undefined);
  }

  return (
    <div className="ctl-b">
      <InlineRich className="q" text={w.payload.stem} />
      <fieldset className={`chips${answered || !open ? " answered" : ""}`} aria-label="选项">
        {opts.map((t) => (
          <button
            key={t}
            type="button"
            className="chip"
            aria-pressed={(answered ? chosen : sending) === t}
            aria-disabled={!open || undefined}
            onClick={() => pick(t)}
          >
            <InlineRich text={t} />
          </button>
        ))}
        {custom ? (
          <button type="button" className="chip" aria-pressed="true" aria-disabled>
            其他：{custom}
          </button>
        ) : (
          !answered && (
            <button
              type="button"
              className="chip"
              aria-expanded={other}
              aria-disabled={!open || undefined}
              onClick={() => open && setOther((v) => !v)}
            >
              其他…
            </button>
          )
        )}
      </fieldset>
      {other && !answered && (
        <form
          className="other"
          onSubmit={(e) => {
            e.preventDefault();
            if (text.trim()) pick(text.trim());
          }}
        >
          <input
            className="input"
            placeholder="说说你的情况"
            aria-label="其他"
            // biome-ignore lint/a11y/noAutofocus: 点了「其他…」就是要打字
            autoFocus
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          <button className="btn sec sm" type="submit">
            发送
          </button>
        </form>
      )}
    </div>
  );
}
