import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import type { weeklyReview, weeklyWords } from "@vesper/agent";
import { type CSSProperties, useRef, useState } from "react";
import { api, isLanClient } from "../api.ts";
import { toast } from "../motion.tsx";
import { queryClient } from "../queries.ts";

type Review = ReturnType<typeof weeklyReview>;
type Quiz = ReturnType<typeof weeklyWords>;
type Word = Quiz["words"][number];
const refresh = () =>
  Promise.all(["today", "plan"].map((key) => queryClient.invalidateQueries({ queryKey: [key] })));
const pathFor = (week: string) => `/api/weekly/${encodeURIComponent(week)}`;
const wordsKey = (week: string) => ["today", "words", week];

export function ReviewPage() {
  const { week } = useParams({ from: "/review/$week" });
  return (
    <div className="page">
      <div className="wrap weekly" key={week}>
        <ReviewFlow week={week} />
      </div>
    </div>
  );
}

function Problem({ error, retry }: { error: Error; retry: () => void }) {
  if (error.message === "找不到已交卷的周测")
    return (
      <div className="empty">
        这周的小测还没交卷{" "}
        <Link className="btn txt" to="/">
          回到今日
        </Link>
      </div>
    );
  return (
    <div role="alert">
      {error.message}{" "}
      <button type="button" className="btn txt" onClick={retry}>
        重试
      </button>
    </div>
  );
}

function ReviewFlow({ week }: { week: string }) {
  const [open, setOpen] = useState(false);
  const q = useQuery({
    queryKey: wordsKey(week),
    queryFn: ({ signal }) => api<Quiz>(`${pathFor(week)}/words`, { signal }),
    staleTime: 0,
    retry: false,
    refetchOnWindowFocus: true,
  });
  if (!q.data)
    return q.error ? (
      <Problem error={q.error} retry={() => void q.refetch()} />
    ) : (
      <p role="status">正在读取小测…</p>
    );
  if (q.data.words.length && (open || !q.data.graded))
    return (
      <Words week={week} quiz={q.data} show={() => setOpen(true)} done={() => setOpen(false)} />
    );
  return <Report week={week} words={() => setOpen(true)} />;
}

export function Words({
  week,
  quiz,
  show,
  done,
}: {
  week: string;
  quiz: Quiz;
  show: () => void;
  done: () => void;
}) {
  const [draft, setDraft] = useState(quiz.words);
  const [manual, setManual] = useState(
    () => !quiz.graded && quiz.words.some((w) => w.meaning || w.correct !== undefined),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const inputs = useRef<(HTMLInputElement | null)[]>([]);
  const list = quiz.graded ? quiz.words : draft;
  const marking = manual || quiz.graded;
  async function save(answers: Word[]) {
    if (busy) return;
    setBusy(true);
    setError("");
    show();
    try {
      const result = await api<Quiz>(`${pathFor(week)}/words`, { method: "POST", body: answers });
      await queryClient.cancelQueries({ queryKey: wordsKey(week) });
      queryClient.setQueryData(wordsKey(week), result);
      setDraft(result.words);
      setManual(!result.graded);
      void queryClient.invalidateQueries({ queryKey: ["today", "review", week] });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  function patch(i: number, changes: Partial<Word>) {
    setDraft((prev) => prev.map((w, j) => (i === j ? { ...w, ...changes } : w)));
  }
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!quiz.graded) void save(draft);
      }}
      aria-busy={busy}
    >
      <div className="ph">
        <h1>单词自测</h1>
        {quiz.graded && (
          <span className="prog">
            <b className="n">{list.filter((w) => w.correct).length}</b> / {list.length}
          </span>
        )}
        <span className="sp" />
        {quiz.graded ? (
          <button type="button" className="btn pri" disabled={busy} onClick={done}>
            {busy ? "正在保存…" : "看本周回顾"}
          </button>
        ) : (
          <button
            type="submit"
            className="btn pri"
            disabled={busy || (manual && draft.some((w) => w.correct === undefined))}
          >
            {busy ? "正在提交…" : manual ? "保存" : "提交"}
          </button>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
      {manual && <p role="status">没能自动批改，请自己对一下</p>}
      <div className="word-list" style={{ "--rows": Math.ceil(list.length / 2) } as CSSProperties}>
        {list.map(({ word, meaning, definition, correct }, i) => (
          <div key={word} className="word-line">
            {marking ? <span>{word}</span> : <label htmlFor={`word-${i}`}>{word}</label>}
            {marking ? (
              <div id={`word-${i}`}>
                {meaning}
                {definition && <div className="muted">{definition}</div>}
              </div>
            ) : (
              <input
                id={`word-${i}`}
                className="input"
                ref={(el) => {
                  inputs.current[i] = el;
                }}
                value={meaning}
                maxLength={500}
                disabled={busy}
                enterKeyHint={i === list.length - 1 ? "done" : "next"}
                onChange={(e) => patch(i, { meaning: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key !== "Enter" || e.nativeEvent.isComposing || e.keyCode === 229) return;
                  e.preventDefault();
                  const next = inputs.current[i + 1];
                  if (next) next.focus();
                  else void save(draft);
                }}
              />
            )}
            {marking &&
              (meaning ? (
                <span className="fix">
                  {[true, false].map((value) => (
                    <button
                      key={String(value)}
                      type="button"
                      aria-label={word + (value ? " 对" : " 错")}
                      aria-pressed={correct === value}
                      disabled={busy}
                      onClick={() => {
                        if (quiz.graded) {
                          if (value !== correct) void save([{ word, meaning, correct: value }]);
                        } else patch(i, { correct: value });
                      }}
                    >
                      {correct === value ? (value ? "✓ 对" : "✗ 错") : value ? "对" : "错"}
                    </button>
                  ))}
                </span>
              ) : (
                <span className="verdict bad">✗ 错</span>
              ))}
          </div>
        ))}
      </div>
    </form>
  );
}

function Report({ week, words }: { week: string; words: () => void }) {
  const q = useQuery({
    queryKey: ["today", "review", week],
    queryFn: ({ signal }) => api<Review>(`${pathFor(week)}/review`, { signal }),
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: true,
  });
  if (q.error) return <Problem error={q.error} retry={() => void q.refetch()} />;
  if (!q.data) return <p role="status">正在读取复盘…</p>;
  return <ReportBody review={q.data} words={words} />;
}

const weekRange = (start: string) => {
  const from = new Date(`${start}T12:00:00`);
  const to = new Date(from.getFullYear(), from.getMonth(), from.getDate() + 6, 12);
  const md = (d: Date) => `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
  return `${md(from)} – ${from.getMonth() === to.getMonth() ? `${to.getDate()} 日` : md(to)}`;
};
const levels = [
  ["untested", "还没练"],
  ["weak", "还不会"],
  ["shaky", "不太稳"],
  ["solid", "掌握了"],
] as const;
export function ReportBody({ review: r, words }: { review: Review; words: () => void }) {
  const order = ["数学", "408", "英语", "政治", "其他"];
  const times = Object.entries(r.effort)
    .filter(([, v]) => v.verified || v.unverified)
    .sort(([a], [b]) => order.indexOf(a) - order.indexOf(b));
  return (
    <>
      <header className="ph">
        <h1>本周回顾</h1>
        <span className="muted">{weekRange(r.weekStart)}</span>
        <span className="sp" />
        {!!r.words.total && (
          <button className="btn txt" type="button" onClick={words}>
            单词 {r.words.correct} / {r.words.total}
          </button>
        )}
      </header>
      {Object.values(r.quiz.subjects).some((s) => s.total) && (
        <div className="result-h weekly-scores">
          {["数学", "408", "英语"].map((s) => {
            const score = r.quiz.subjects[s];
            return score?.total ? (
              <div key={s}>
                <div className="t1">{s}</div>
                <div className="big n">
                  {score.correct}
                  <small>/ {score.total}</small>
                </div>
              </div>
            ) : null;
          })}
        </div>
      )}
      {r.quiz.overconfident.length > 0 && (
        <section className="blk">
          <div className="h2">
            <h2>以为会，其实错了</h2>
          </div>
          {r.quiz.overconfident.map((q) => (
            <div className="weekly-line" key={q.id}>
              <b>
                {q.subject} 第 {q.number} 题
              </b>
              {q.name}
            </div>
          ))}
        </section>
      )}
      {!!r.points.length && (
        <section className="blk" aria-label="考点">
          {levels.map(([status, label]) => {
            const names = r.points.filter((p) => p.status === status).map((p) => p.name);
            return names.length ? (
              <div className="weekly-line" key={status}>
                <b>{label}</b>
                {names.join("、")}
              </div>
            ) : null;
          })}
        </section>
      )}
      {!!times.length && (
        <div className="blk weekly-times">
          {times.map(([s, t]) => (
            <span key={s}>
              {s} {t.verified} / {t.target} 分钟{t.unverified > 0 && ` · 待确认 ${t.unverified}`}
            </span>
          ))}
        </div>
      )}
      {(r.adjustments.length > 0 || (!isLanClient && r.appliedAt != null)) && (
        <Adjustments review={r} />
      )}
    </>
  );
}

function Adjustments({ review: r }: { review: Review }) {
  const applied = r.appliedAt != null;
  const Row = isLanClient ? "div" : "label";
  // 默认全选，不想要的去掉
  const [selected, setSelected] = useState(() => r.adjustments.map((a) => a.id));
  const [busy, setBusy] = useState(false);
  const ids = r.adjustments.filter((a) => selected.includes(a.id)).map((a) => a.id);
  async function write() {
    if (busy || applied || !ids.length) return;
    setBusy(true);
    try {
      const { undo } = await api<{ undo: string | null }>(`${pathFor(r.weekStart)}/apply`, {
        method: "POST",
        body: { ids },
      });
      if (undo)
        toast("写进下周计划了", {
          undoKey: undo,
          undo: async () => {
            try {
              await api("/api/plan/undo", { method: "POST", body: { undo } });
            } catch (e) {
              toast((e as Error).message);
            } finally {
              await refresh();
            }
          },
        });
    } catch (e) {
      toast((e as Error).message);
    } finally {
      await refresh();
      setBusy(false);
    }
  }
  return (
    <section className="blk">
      <div className="h2">
        <h2>下周调整</h2>
      </div>
      {r.adjustments.map((a) => (
        <Row key={a.id} className="weekly-adjust">
          {!isLanClient && (
            <input
              className="chk"
              type="checkbox"
              checked={(applied ? r.applied : ids).includes(a.id)}
              disabled={busy || applied}
              onChange={(e) =>
                setSelected(e.target.checked ? [...ids, a.id] : ids.filter((id) => id !== a.id))
              }
            />
          )}
          <span>{a.text}</span>
          <span className="muted">{a.reason}</span>
        </Row>
      ))}
      {!isLanClient && (
        <div className="after">
          <button
            type="button"
            className="btn pri"
            disabled={applied || busy || !ids.length}
            onClick={() => void write()}
          >
            {applied ? "已写进下周计划" : busy ? "正在写入…" : "写进下周计划"}
          </button>
        </div>
      )}
    </section>
  );
}
