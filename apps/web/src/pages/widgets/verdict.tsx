import { type AnswerResult, DRAW_LABEL } from "@vesper/core";
import { useEffect, useRef, useState } from "react";
import { CORRECT_TO, RESULT_TEXT, scoreText, type WidgetView } from "../../session-model.ts";
import { ViewAnswerButton } from "../question-card.tsx";
import type { WidgetActions } from "./types.ts";

/* ───────── 判分结果和纠正 ───────── */

export function Verdict({
  result,
  score,
  max,
  corrected,
  plain,
  unknown,
}: {
  result: AnswerResult;
  score?: number | null | undefined;
  max?: number | null | undefined;
  corrected?: boolean | undefined;
  /** 选择题：服务端按标准答案判，说「答对 / 答错」 */
  plain?: boolean;
  /** 选了「不会」，没作答 */
  unknown?: boolean | undefined;
}) {
  const r = RESULT_TEXT[result];
  const name =
    unknown && !corrected ? "不会" : plain ? (r.tone === "ok" ? "答对" : "答错") : r.name;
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
export function Rejudge({
  current,
  points,
  onPick,
  onClose,
}: {
  current: AnswerResult;
  points?: { score: number | null; max: number | null };
  onPick: (r: AnswerResult, score?: number | null) => void;
  onClose: () => void;
}) {
  const partial = current === "partial";
  const input = useRef<HTMLInputElement>(null);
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
            if (points && r === "partial" && partial) {
              input.current?.focus();
              return;
            }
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
      {points && partial && (
        <form
          className="score-edit"
          onSubmit={(e) => {
            e.preventDefault();
            const score = input.current?.valueAsNumber;
            if (score == null || !Number.isFinite(score)) return;
            onClose();
            onPick("partial", score);
          }}
        >
          <label>
            得分
            <input
              className="input"
              ref={input}
              type="number"
              step="0.5"
              min={0}
              max={points.max ?? undefined}
              required
              defaultValue={points.score ?? ""}
            />
            {points.max != null && ` / ${points.max}`}
          </label>
          <button type="submit" className="btn sec sm">
            补分
          </button>
        </form>
      )}
    </fieldset>
  );
}

/** 判完分的脚注：结果 + 说明 + 「纠正」 */
export function GradedFoot({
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
        <Verdict
          result={st.result}
          score={st.score}
          max={st.maxScore}
          corrected={st.corrected}
          unknown={st.unknown}
        />
        {note}
        <span className="sp" />
        {act.drawQuestion && w.status === "answered" && (
          <button
            type="button"
            className="btn txt sm figure-request"
            aria-disabled={!act.canAnswer || undefined}
            onClick={() => {
              if (act.canAnswer) act.drawQuestion?.(w);
            }}
          >
            {DRAW_LABEL}
          </button>
        )}
        {(w.eventId || w.payload.step) && (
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
        <ViewAnswerButton />
      </div>
      {rj && <Rejudge current={st.result} onPick={(r) => act.correct(w, r)} onClose={close} />}
    </>
  );
}

/**
 * 交了填空 / 解答、模型还没 grade_answer 时：回合在跑才显示判分中。
 * 断网、报错或重开应用后回合已经没了，说明断了并给重新判分。
 */
export function JudgingNote({ w, act }: { w: WidgetView; act: WidgetActions }) {
  const { regrade } = act;
  if (!act.busy)
    return regrade ? (
      <>
        <span role="status">判分中断了，你的答案还在</span>
        <span className="sp" />
        <button type="button" className="btn sec sm" onClick={() => regrade(w)}>
          重新判分
        </button>
      </>
    ) : (
      <span>这道题没有判分</span>
    );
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

export function Judging(props: { w: WidgetView; act: WidgetActions }) {
  return (
    <div className="ctl-f">
      <JudgingNote {...props} />
    </div>
  );
}
