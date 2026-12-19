import { useRef, useState } from "react";
import { InlineRich } from "../../rich-text.tsx";
import { RESULT_TEXT, scoreText, type WidgetView } from "../../session-model.ts";
import type { WidgetActions } from "./types.ts";
import "./grading.css";
import { Rejudge } from "./verdict.tsx";

/* ───────── 批改表（讲题阶段判完卷） ───────── */

export function Grading({ w, act }: { w: WidgetView; act: WidgetActions }) {
  const rows = w.payload.rows ?? [];
  const states = w.state?.rows ?? [];
  const [rj, setRj] = useState<string | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
  const resBtns = useRef(new Map<string, HTMLButtonElement>());
  const tone = (i: number) => RESULT_TEXT[states[i]?.result ?? "wrong"].tone;
  const n = (t: "ok" | "half" | "bad") => rows.filter((_, i) => tone(i) === t).length;
  const arranged = !!w.payload.paper?.arranged || act.arrangement?.current.gradingId === w.id;
  const summary = arranged ? w.state?.gradingSummary : undefined;
  const target = act.arrangement?.current.gradingId === w.id ? act.arrangement : undefined;
  // 只有旧表按原口径汇总。新表的得分与未知题数以服务端快照为准。
  const legacyScore =
    !arranged && rows.some((r) => r.maxScore != null)
      ? scoreText(
          states.reduce((a, s) => a + (s?.score ?? 0), 0),
          rows.reduce((a, r) => a + (r.maxScore ?? 0), 0),
        )
      : null;
  const next = rows.find((_, i) => tone(i) !== "ok" && !states[i]?.explained);
  const can =
    act.canAnswer && !asking && (!arranged || (!!target && !target.busy && !target.saving));

  async function explain(no: string, from = false) {
    if (!can) return;
    if (arranged) {
      setRj(null);
      const start = rows.findIndex((r) => r.no === no);
      target?.choose(
        from
          ? rows.flatMap((r, i) =>
              i >= start && tone(i) !== "ok" && !states[i]?.explained ? [r.no] : [],
            )
          : [no],
      );
      return;
    }
    setAsking(no);
    await act.answer(w, { choice: [no] });
    setAsking(null);
  }

  return (
    <>
      <div className="ctl-b">
        <div className="sum">
          {summary ? (
            <div>
              <b className="n">
                {summary.known == null
                  ? "—"
                  : summary.unknown || summary.total == null
                    ? `${summary.known} 分`
                    : scoreText(summary.known, summary.total)}
              </b>
              <span>{summary.unknown ? `已确定得分 + ${summary.unknown} 题未定` : "得分"}</span>
            </div>
          ) : (
            legacyScore && (
              <div>
                <b className="n">{legacyScore}</b>
                <span>得分</span>
              </div>
            )
          )}
          <div>
            <b className="n">{n("ok")}</b>
            <span>对</span>
          </div>
          <div>
            <b className="n">{n("half")}</b>
            <span>部分对</span>
          </div>
          <div>
            <b className="n">{n("bad")}</b>
            <span>错</span>
          </div>
        </div>
        <div className="grade-wrap">
          <table className="grade">
            <thead>
              <tr>
                <th>题</th>
                <th>考点</th>
                <th>你的答案</th>
                <th>结果</th>
                <th>
                  <span className="sr">讲解</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => {
                const s = states[i];
                if (!s) return null;
                const t = RESULT_TEXT[s.result];
                const shortCorrect = r.correct.length <= 16;
                const label =
                  t.tone === "ok"
                    ? `${t.mark} ${t.name}`
                    : t.tone === "bad" && shortCorrect && r.correct
                      ? `${t.mark} 应为 ${r.correct}`
                      : `${t.mark} ${t.name}`;
                const sc = scoreText(s.score, r.maxScore);
                return (
                  <GradingRowView
                    key={r.no}
                    no={r.no}
                    done={!!s.explained}
                    open={rj === r.no}
                    cells={
                      <>
                        <td className="n">{r.no}</td>
                        <td>
                          <InlineRich text={r.point} />
                          {r.note && (
                            <small>
                              <InlineRich text={r.note} />
                            </small>
                          )}
                        </td>
                        <td>
                          {r.answer ? (
                            <InlineRich text={r.answer} />
                          ) : (
                            <span className="faint">空</span>
                          )}
                        </td>
                        <td className="res">
                          <button
                            type="button"
                            className={`res-btn ${t.tone}`}
                            aria-expanded={rj === r.no}
                            ref={(el) => {
                              if (el) resBtns.current.set(r.no, el);
                            }}
                            onClick={() => setRj((v) => (v === r.no ? null : r.no))}
                          >
                            <InlineRich text={label} />
                            {sc && t.tone === "half" && <span className="n"> · {sc}</span>}
                            {summary && s.score == null && <span> · 得分未定</span>}
                            {s.corrected && <span className="faint">（已纠正）</span>}
                            <span className="sr">，点一下纠正</span>
                          </button>
                        </td>
                        <td>
                          {t.tone === "ok" ? null : s.explained ? (
                            <span className="muted">讲过</span>
                          ) : (
                            <button
                              className="btn txt sm"
                              type="button"
                              aria-disabled={!can || undefined}
                              onClick={() => explain(r.no)}
                            >
                              {asking === r.no ? "…" : "讲这道"}
                            </button>
                          )}
                        </td>
                      </>
                    }
                    rejudge={
                      <Rejudge
                        current={s.result}
                        {...(arranged ? { points: { score: s.score, max: r.maxScore } } : {})}
                        onPick={(to, score) =>
                          score === undefined
                            ? act.correct(w, to, r.no)
                            : act.correct(w, to, r.no, score)
                        }
                        onClose={() => {
                          setRj(null);
                          resBtns.current.get(r.no)?.focus();
                        }}
                      />
                    }
                  />
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
      <div className="ctl-f">
        {n("bad") > 0 && <span>错的 {n("bad")} 道已进错题本</span>}
        <span className="sp" />
        {next && (
          <button
            className="btn sec sm"
            type="button"
            aria-disabled={!can || undefined}
            onClick={() => explain(next.no, true)}
          >
            从第 {next.no} 题讲起
          </button>
        )}
      </div>
    </>
  );
}

function GradingRowView({
  done,
  open,
  cells,
  rejudge,
}: {
  no: string;
  done: boolean;
  open: boolean;
  cells: React.ReactNode;
  rejudge: React.ReactNode;
}) {
  return (
    <>
      <tr className={done ? "done" : undefined}>{cells}</tr>
      {open && (
        <tr className="rjrow">
          <td colSpan={5}>{rejudge}</td>
        </tr>
      )}
    </>
  );
}
