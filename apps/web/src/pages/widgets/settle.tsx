import { useEffect, useRef, useState } from "react";
import { Roller, SubmitButton, toast } from "../../motion.tsx";
import { InlineRich } from "../../rich-text.tsx";
import type { SettleLevel, SettlePreview, WidgetView } from "../../session-model.ts";
import { durationText } from "../../study-timer.ts";
import { FollowLesson } from "../follow-lesson.tsx";
import { hhmm } from "./time.ts";
import type { WidgetActions } from "./types.ts";

/* ───────── 结算 ───────── */

const SETTLE_ALL: SettleLevel[] = ["没懂", "勉强", "基本会", "熟练"];

export function settleSide(w: WidgetView) {
  const st = w.state?.settle;
  const n = w.payload.settle?.items.length ?? 0;
  const spent = w.payload.settle?.studySeconds ?? 0;
  const time = spent >= 60 ? `用时 ${durationText(spent)} · ` : "";
  if (st?.settledAt) return `${time}已结算 · ${hhmm(st.settledAt)}`;
  const at = w.payload.settle?.coversUpTo;
  return `${time}${at ? `覆盖到 ${hhmm(at)} · ` : ""}${n} 个考点`;
}

/** 拾星变化：一位小数；不到 0.1 的写两位，免得看着像没变 */
/** 拾星的变化：很小的也写出来（总分按分值折算，讲一个考点常常只动千分位），完全没变写「不变」 */
const fmtDelta = (d: number) => {
  const a = Math.abs(d);
  if (a < 0.0005) return "不变";
  const t = a >= 0.095 ? a.toFixed(1) : a >= 0.005 ? a.toFixed(2) : a.toFixed(3);
  return `${d > 0 ? "+" : "−"}${t}`;
};

export function Settle({ w, act }: { w: WidgetView; act: WidgetActions }) {
  const completed =
    act.arrangement?.completed?.settleId === w.id ? act.arrangement.completed : undefined;
  const items = w.payload.settle?.items ?? [];
  const st = w.state?.settle;
  const settled = !!st?.settledAt;
  const [results, setResults] = useState<SettleLevel[]>(st?.results ?? []);
  const [preview, setPreview] = useState<SettlePreview | undefined>(st?.preview);
  const [busy, setBusy] = useState(false);
  // 确认之后数字才滚到新值（整个应用唯一的「主时刻」）；之前一直显示现在的总分
  const [rolled, setRolled] = useState(settled);
  const [includeNotes, setIncludeNotes] = useState(false);
  const seq = useRef(0);
  const open = w.status === "open" && act.canAnswer;
  const hasNote = act.hasSettleNote?.(w.id) ?? false;
  const canOrganize = !hasNote && (w.status !== "open" || open);

  // 服务端推来的状态（确认、刷新）比本地新
  useEffect(() => {
    if (st?.results) setResults(st.results);
    if (st?.preview) setPreview(st.preview);
  }, [st?.results, st?.preview]);

  async function change(i: number, r: SettleLevel) {
    const next = results.map((x, k) => (k === i ? r : x));
    setResults(next);
    const my = ++seq.current;
    setBusy(true);
    try {
      const p = await act.settlePreview(w, next);
      if (my === seq.current) setPreview(p);
    } catch (e) {
      toast(`没算出来：${(e as Error).message}`);
    } finally {
      if (my === seq.current) setBusy(false);
    }
  }

  const total = preview ? (rolled ? preview.after : preview.before) : null;
  const delta = preview ? preview.after - preview.before : 0;
  return (
    <>
      <div className="ctl-b">
        {w.payload.stem && <InlineRich className="settle-sum" text={w.payload.stem} />}
        <div className="sky-sum">
          <span>拾星</span>
          {total != null && <Roller value={total.toFixed(1)} animate={rolled} />}
          <span>分</span>
          <span className="pend n" aria-busy={busy || undefined}>
            {preview &&
              (settled || rolled
                ? `${fmtDelta(delta)} · 已计入`
                : fmtDelta(delta) === "不变"
                  ? "确认后不变"
                  : `确认后 ${fmtDelta(delta)} → ${preview.after.toFixed(1)}`)}
          </span>
        </div>
        {items.map((it, i) => {
          const r = results[i] ?? "勉强";
          const d = preview?.deltas[i] ?? 0;
          const levels = it.kind === "taught" ? SETTLE_ALL.slice(0, 3) : SETTLE_ALL;
          return (
            <div className="settle-row" key={it.leaf}>
              <div className="k">
                {it.name}
                <small>
                  {it.chapter}
                  {it.note && ` · ${it.note}`}
                </small>
              </div>
              {/* biome-ignore lint/a11y/noLabelWithoutControl: 下拉框就在 label 里面 */}
              <label className="r">
                {it.kind === "taught" ? "讲解" : `练习 ${it.n} 题`} ·{" "}
                {settled || !open ? (
                  <span>{r}</span>
                ) : (
                  <select
                    className="eval"
                    value={r}
                    aria-label={`${it.name} 的评估`}
                    onChange={(e) => change(i, e.target.value as SettleLevel)}
                  >
                    {levels.map((l) => (
                      <option key={l}>{l}</option>
                    ))}
                  </select>
                )}
              </label>
              <span className={`d n ${d > 0.004 ? "up" : d < -0.004 ? "down" : "zero"}`}>
                {fmtDelta(d)}
              </span>
            </div>
          );
        })}
        {completed && (
          <>
            <div className="settle-row">
              <div className="k">
                能独立做的
                <small>
                  {completed.independent.length ? (
                    <InlineRich text={completed.independent.join(" ")} />
                  ) : (
                    "还没有单独做对的题"
                  )}
                </small>
              </div>
            </div>
            <div className="settle-row">
              <div className="k">
                只讲过，还没单独做对题
                <small>
                  {completed.taught.length ? (
                    <InlineRich text={completed.taught.join(" ")} />
                  ) : (
                    "没有待验证的内容"
                  )}
                </small>
              </div>
            </div>
          </>
        )}
      </div>
      <div className="ctl-f">
        <span className="sp" />
        {act.organize && !settled && w.status === "open" && (
          <label className="settle-include-notes">
            <input
              className="chk"
              type="checkbox"
              checked={includeNotes}
              disabled={!open || busy || hasNote}
              onChange={(e) => setIncludeNotes(e.target.checked)}
            />
            计入笔记
          </label>
        )}
        {act.organize && (
          <button
            className="btn txt sm"
            type="button"
            aria-disabled={!canOrganize || undefined}
            onClick={() => canOrganize && act.organize?.(w)}
          >
            整理到笔记
          </button>
        )}
        {w.status !== "expired" && (
          <SubmitButton
            className="btn pri sm"
            label="确认结算"
            doneLabel="已结算"
            done={settled}
            ready={open && !busy}
            run={async () => {
              const res = await act.settleConfirm(w, results);
              if (res === "ok") {
                setRolled(true);
                if (includeNotes && !hasNote) act.organize?.(w);
              }
              return res;
            }}
          />
        )}
      </div>
      {completed && (
        <div className="ctl-f lesson-next">
          <span>
            {completed.hint ? (
              <>
                下一档学 <InlineRich text={completed.hint} />
              </>
            ) : (
              "把学过的方法放在一起练。"
            )}
          </span>
          <span className="sp" />
          <FollowLesson
            link={completed.link}
            disabled={busy || !!act.arrangement?.busy || !!act.arrangement?.saving}
            primary={settled}
          />
        </div>
      )}
    </>
  );
}
