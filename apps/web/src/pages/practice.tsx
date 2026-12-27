/**
 * 练习页（docs/m4-sample.html）：快练 / 模考的选题、做题（整套共用手写板，每题一页）、交卷判分、成绩单和纠正。
 * 做到一半关掉，作答和手写都存着，回来接着做。
 */

import { Navigate, useNavigate } from "@tanstack/react-router";
import type { Answer, Draft, ExamQuestion, PracticeSetView, QuickRule } from "@vesper/agent";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { inkInput, usePasteImages } from "../answer-input.ts";
import { ApiError, api, isLanClient, socket } from "../api.ts";
import {
  abandonPractice,
  correctPractice,
  createPractice,
  dayLabel,
  getPracticeSet,
  type LivePracticeSet,
  planPractice,
  resumePractice,
  SUBJECTS,
  submitPractice,
  useBank,
  usePapers,
  usePracticeList,
  usePracticeSet,
} from "../data.ts";
import { fileUrl, type ImageRef, uploadImage } from "../images.ts";
import { fitInkScale, scaleInk, strokesToBlob } from "../ink.ts";
import { openImages } from "../lightbox.tsx";
import { Tabs, toast } from "../motion.tsx";
import { takePractice } from "../practice-store.ts";
import { queryClient } from "../queries.ts";
import { InlineRich, RichText } from "../rich-text.tsx";
import { useStartSession } from "../start-session.ts";
import { Suggest } from "../suggest.tsx";
import { usePracticeDraft } from "../use-practice-draft.ts";
import { InkBoard, InkView } from "./ink-board.tsx";
import { Paper, PaperStatus, paperSize } from "./paper.tsx";
import { openQuestion } from "./question-sheet.tsx";

const CHOICE = ["单选", "多选", "完形", "阅读", "新题型"];
const TYPES: Record<string, string[]> = {
  数学: ["单选", "填空", "解答"],
  408: ["单选", "解答"],
  英语: ["完形", "阅读", "新题型", "翻译", "小作文", "大作文"],
};
const isChoice = (q: ExamQuestion) => CHOICE.includes(q.type) && !!q.options?.length;

export function PracticePage({ id }: { id?: string | undefined }) {
  return id ? <SetView key={id} id={id} /> : <Setup />;
}

/* ═════════════ 选题 ═════════════ */

function Setup() {
  const navigate = useNavigate();
  const [mode, setMode] = useState<"quick" | "exam">("quick");
  const [subject, setSubject] = useState("数学");
  const [types, setTypes] = useState<string[]>(TYPES.数学 ?? []);
  const [count, setCount] = useState(10);
  const [point, setPoint] = useState<{ id: string; name: string } | null>(null);
  const [pattern, setPattern] = useState<{ id: string; name: string } | null>(null);
  const [years, setYears] = useState<"all" | "recent10" | "before2015">("all");
  const [pick, setPick] = useState<QuickRule["pick"]>("prefer");
  const [minutes, setMinutes] = useState(0);
  const [paper, setPaper] = useState<string | null>(null);
  const [plan, setPlan] = useState<Awaited<ReturnType<typeof planPractice>> | null>(null);
  const [starting, setStarting] = useState(false);
  const { data: bank } = useBank(subject);
  const { data: papers } = usePapers(subject, mode === "exam");
  const { data: recent = [] } = usePracticeList();

  // 从题库 / 今日 / 题目详情带过来的
  // biome-ignore lint/correctness/useExhaustiveDependencies: 只在进来时取一次
  useEffect(() => {
    const p = takePractice();
    if (!p) return;
    if (p.ids?.length) {
      createPractice({
        mode: "quick",
        ids: p.ids,
        title: p.title ?? "题库选题",
        ...(p.subject ? { subject: p.subject } : {}),
      })
        .then((r) => navigate({ to: "/practice/$id", params: { id: r.id } }))
        .catch((e) => toast((e as Error).message));
      return;
    }
    if (p.subject) {
      setSubject(p.subject);
      setTypes(p.types?.length ? p.types : (TYPES[p.subject] ?? []));
    }
    if (p.point) setPoint(p.point);
    if (p.count) setCount(p.count);
  }, []);

  const rule: Partial<QuickRule> = {
    subject,
    types,
    count,
    ...(point ? { point: point.id } : {}),
    ...(pattern ? { pattern: pattern.id } : {}),
    years,
    pick,
  };
  const ruleKey = JSON.stringify(rule);
  // biome-ignore lint/correctness/useExhaustiveDependencies: ruleKey 就是规则本身
  useEffect(() => {
    if (mode !== "quick") return;
    const t = setTimeout(() => {
      planPractice(rule)
        .then(setPlan)
        .catch(() => setPlan(null));
    }, 200);
    return () => clearTimeout(t);
  }, [ruleKey, mode]);

  const pointItems = useMemo(() => {
    if (!bank) return [];
    const n = new Map<number, number>();
    for (const q of bank.questions) for (const i of q.tested) n.set(i, (n.get(i) ?? 0) + 1);
    return [...n.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([i, c]) => ({
        value: `p:${bank.points[i]?.id}`,
        label: bank.points[i]?.name ?? "",
        hint: `${c} 题`,
        keys: [bank.points[i]?.leaf ?? ""],
      }))
      .concat(
        bank.patterns.map((p) => ({ value: `m:${p.id}`, label: p.name, hint: "考法", keys: [] })),
      );
  }, [bank]);

  async function start() {
    if (starting) return;
    setStarting(true);
    try {
      const r =
        mode === "exam"
          ? await createPractice({ mode: "exam", paper: paper ?? "", minutes: minutes || 180 })
          : await createPractice({ mode: "quick", rule, minutes, subject });
      navigate({ to: "/practice/$id", params: { id: r.id } });
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setStarting(false);
    }
  }
  const doing = recent.filter((r) => r.status === "doing");
  const done = recent.filter((r) => r.status === "submitted");
  const selPaper = papers?.find((p) => p.paper === paper);
  return (
    <div className="page">
      <div className="wrap">
        <div className="ph">
          <h1>练习</h1>
          <span className="seg">
            <button type="button" aria-pressed={mode === "quick"} onClick={() => setMode("quick")}>
              快练
            </button>
            <button
              type="button"
              aria-pressed={mode === "exam"}
              onClick={() => {
                setMode("exam");
                setMinutes(180);
              }}
            >
              模考
            </button>
          </span>
        </div>
        {doing.length > 0 && (
          <div className="resume">
            {doing.map((r) => (
              <button
                key={r.id}
                type="button"
                className="btn sec"
                onClick={() => navigate({ to: "/practice/$id", params: { id: r.id } })}
              >
                继续：{r.title}
                <span className="faint">
                  {r.count} 题 · {dayLabel(r.startedAt)}
                </span>
              </button>
            ))}
          </div>
        )}
        <div className="setup">
          <div className="form">
            <div className="fr">
              <span>科目</span>
              <div className="chips">
                {SUBJECTS.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    className="chip"
                    aria-pressed={subject === s.id}
                    onClick={() => {
                      setSubject(s.id);
                      setTypes(TYPES[s.id] ?? []);
                      setPoint(null);
                      setPattern(null);
                      setPaper(null);
                    }}
                  >
                    {s.label}
                  </button>
                ))}
              </div>
            </div>
            {mode === "quick" ? (
              <>
                <div className="fr">
                  <span>题型</span>
                  <div className="chips">
                    {(TYPES[subject] ?? []).map((t) => (
                      <button
                        key={t}
                        type="button"
                        className="chip"
                        aria-pressed={types.includes(t)}
                        onClick={() =>
                          setTypes(types.includes(t) ? types.filter((x) => x !== t) : [...types, t])
                        }
                      >
                        {t}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="fr">
                  <span>题数</span>
                  <div className="step">
                    <button
                      type="button"
                      aria-label="少一题"
                      onClick={() => setCount(Math.max(1, count - 1))}
                    >
                      −
                    </button>
                    <b className="n">{count}</b>
                    <button
                      type="button"
                      aria-label="多一题"
                      onClick={() => setCount(Math.min(60, count + 1))}
                    >
                      +
                    </button>
                  </div>
                </div>
                <div className="fr">
                  <span>考点 / 考法</span>
                  <div className="row-wrap">
                    {point || pattern ? (
                      <span className="chip-f">
                        {point?.name ?? pattern?.name}
                        <button
                          type="button"
                          aria-label="去掉"
                          onClick={() => {
                            setPoint(null);
                            setPattern(null);
                          }}
                        >
                          ✕
                        </button>
                      </span>
                    ) : (
                      <Suggest
                        items={pointItems}
                        placeholder="全部"
                        label="考点或考法"
                        width={320}
                        onPick={(v) => {
                          const it = pointItems.find((x) => x.value === v);
                          if (v.startsWith("p:"))
                            setPoint({ id: v.slice(2), name: it?.label ?? "" });
                          else setPattern({ id: v.slice(2), name: it?.label ?? "" });
                        }}
                      />
                    )}
                  </div>
                </div>
                <div className="fr">
                  <span>年份</span>
                  <div className="chips">
                    {(
                      [
                        ["all", "不限"],
                        ["recent10", "近 10 年"],
                        ["before2015", "2015 年以前"],
                      ] as const
                    ).map(([v, l]) => (
                      <button
                        key={v}
                        type="button"
                        className="chip"
                        aria-pressed={years === v}
                        onClick={() => setYears(v)}
                      >
                        {l}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="fr top">
                  <span>先出</span>
                  <div className="order">
                    {(
                      [
                        ["prefer", "没做过的优先", "然后上次做错 → 上次做对 → 三天内刚做过"],
                        ["only", "只出没做过的", ""],
                        ["wrong", "只出上次做错的", ""],
                        ["random", "完全随机", ""],
                      ] as const
                    ).map(([v, l, d]) => (
                      <label key={v}>
                        <input
                          type="radio"
                          name="pick"
                          checked={pick === v}
                          onChange={() => setPick(v)}
                        />
                        {l}
                        {d && <small>{d}</small>}
                      </label>
                    ))}
                  </div>
                </div>
                <div className="fr">
                  <span>限时</span>
                  <div className="chips">
                    {[0, 20, 40, 60].map((m) => (
                      <button
                        key={m}
                        type="button"
                        className="chip"
                        aria-pressed={minutes === m}
                        onClick={() => setMinutes(m)}
                      >
                        {m ? `${m} 分钟` : "不限"}
                      </button>
                    ))}
                  </div>
                </div>
              </>
            ) : (
              <>
                <div className="fr">
                  <span>限时</span>
                  <div className="chips">
                    {[180, 120, 0].map((m) => (
                      <button
                        key={m}
                        type="button"
                        className="chip"
                        aria-pressed={minutes === m}
                        onClick={() => setMinutes(m)}
                      >
                        {m ? `${m} 分钟` : "不限"}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="papers">
                  {(papers ?? []).map((p) => (
                    <button
                      key={p.paper}
                      type="button"
                      className="p"
                      aria-pressed={paper === p.paper}
                      onClick={() => setPaper(p.paper)}
                    >
                      <b>{p.paper}</b>
                      <span>
                        {p.last
                          ? `上次 ${p.last.got} / ${p.last.total} 分`
                          : p.done
                            ? `做过 ${p.done} / ${p.count} 题`
                            : "没做过"}
                      </span>
                      <span>{p.last ? dayLabel(p.last.at) : ""}</span>
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
          <aside className="plan-box" aria-label="这一套">
            <div className="k">这一套</div>
            {mode === "quick" ? (
              <>
                <div className="big n">
                  {plan?.count ?? count}
                  <small>题</small>
                </div>
                <div className="mix">
                  {point || pattern ? (
                    <div>
                      <span>范围</span>
                      <b className="t">{point?.name ?? pattern?.name}</b>
                    </div>
                  ) : null}
                  {plan && (
                    <>
                      <div>
                        <span>没做过</span>
                        <b>{plan.fresh}</b>
                      </div>
                      {plan.wrong > 0 && (
                        <div>
                          <span>上次做错</span>
                          <b>{plan.wrong}</b>
                        </div>
                      )}
                      {plan.right + plan.recent > 0 && (
                        <div>
                          <span>做过的</span>
                          <b>{plan.right + plan.recent}</b>
                        </div>
                      )}
                      {plan.count < count && (
                        <div className="warn">
                          <span>范围里只有 {plan.count} 题</span>
                        </div>
                      )}
                    </>
                  )}
                </div>
              </>
            ) : (
              <>
                <div className="big n">
                  {selPaper?.count ?? "—"}
                  <small>题</small>
                </div>
                <div className="mix">
                  <div>
                    <span>{selPaper?.paper ?? "选一套试卷"}</span>
                    <b>{minutes ? `${minutes} 分钟` : "不限时"}</b>
                  </div>
                </div>
              </>
            )}
            <button
              className="btn pri"
              type="button"
              onClick={start}
              disabled={mode === "exam" ? !paper : plan?.count === 0}
            >
              {starting ? "正在组卷…" : mode === "exam" ? "开始模考" : "开始"}
            </button>
          </aside>
        </div>
        {done.length > 0 && (
          <section className="blk">
            <div className="h2">
              <h2>做过的</h2>
            </div>
            <div className="hist sets">
              {done.slice(0, 10).map((r) => (
                <button
                  key={r.id}
                  type="button"
                  className="r"
                  onClick={() => navigate({ to: "/practice/$id", params: { id: r.id } })}
                >
                  <span>{dayLabel(r.submittedAt ?? r.startedAt)}</span>
                  <span>{r.title}</span>
                  <span className="n">
                    {r.got ?? 0} / {r.total ?? 0}
                  </span>
                </button>
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}

/* ═════════════ 做题 / 判分 / 成绩单 ═════════════ */

function SetView({ id }: { id: string }) {
  const { data: set, error, isFetchedAfterMount, refetch } = usePracticeSet(id);
  const navigate = useNavigate();
  const exit = useCallback(() => void navigate({ to: "/practice" }), [navigate]);
  const [progress, setProgress] = useState<{ done: number; total: number; label: string } | null>(
    null,
  );
  const [gradeError, setGradeError] = useState("");
  const waitingForGrading = !!set?.grading && set.status === "doing";
  const refresh = useCallback(
    () => queryClient.invalidateQueries({ queryKey: ["practice", "set", id] }),
    [id],
  );

  useEffect(
    () =>
      socket.on((m) => {
        if (m.type === "hello") {
          void refresh();
          return;
        }
        if (!("setId" in m) || m.setId !== id) return;
        if (m.type === "practice.draft") {
          if (!m.by || m.by !== socket.clientId) void refresh();
          return;
        }
        if (m.type === "practice.progress") {
          setProgress({ done: m.done, total: m.total, label: m.label });
          return;
        }
        if (m.type === "practice.state" && m.status === "abandoned") {
          exit();
          return;
        }
        if (m.type !== "practice.state" && m.type !== "practice.done") return;
        const grading = m.type === "practice.state" && m.status === "grading";
        const message = m.type === "practice.done" && m.error ? `判分出错：${m.error}` : "";
        setGradeError(message);
        if (!isLanClient && message) toast(message);
        if (m.type === "practice.state") setProgress(null);
        const queryKey = ["practice", "set", id];
        // 丢弃状态通知之前发出的详情请求，再同步服务端的状态。
        void queryClient.cancelQueries({ queryKey });
        if (m.type === "practice.state")
          queryClient.setQueryData<LivePracticeSet>(queryKey, (cached) =>
            cached ? { ...cached, grading } : cached,
          );
        void refresh();
      }),
    [id, exit, refresh],
  );

  useEffect(() => {
    if (set?.status === "abandoned" && isFetchedAfterMount) exit();
  }, [set?.status, isFetchedAfterMount, exit]);

  useEffect(() => {
    if (!waitingForGrading) return;
    const timer = setInterval(() => void refetch(), 3000);
    return () => clearInterval(timer);
  }, [waitingForGrading, refetch]);

  if (set?.mode === "weekly" && set.status === "submitted" && set.weekStart && isFetchedAfterMount)
    return <Navigate to="/review/$week" params={{ week: set.weekStart }} replace />;
  const grading = progress ?? { done: 0, total: set?.questions.length ?? 0, label: "开始判分" };
  if (isLanClient) {
    if (error && !set) {
      return (
        <PaperStatus
          title="练习"
          onExit={exit}
          error={error.message}
          onRetry={() => void refetch()}
        />
      );
    }
    if (!set || !isFetchedAfterMount || set.status === "abandoned")
      return <PaperStatus title="练习" onExit={exit} />;
    if (set.status === "submitted") return <Result set={set} />;
    if (waitingForGrading)
      return (
        <PaperStatus title={set.title} onExit={exit}>
          <Grading g={grading} />
        </PaperStatus>
      );
    if (!set.questions.length)
      return <PaperStatus title={set.title} onExit={exit} error="这套练习没有题目" />;
    return <PaperExam set={set} error={gradeError} onExit={exit} onSubmitted={refresh} />;
  }
  if (!set && error)
    return (
      <div className="stub">
        <p>{error.message}</p>
      </div>
    );
  if (!set || !isFetchedAfterMount || set.status === "abandoned")
    return (
      <div className="page" role="status">
        正在读取练习…
      </div>
    );
  if (set.status === "submitted") return <Result set={set} />;
  if (waitingForGrading) return <Grading g={grading} />;
  if (!set.questions.length) return <div className="empty">这套练习没有题目</div>;
  return <Exam set={set} onSubmitted={refresh} />;
}

function Grading({ g }: { g: { done: number; total: number; label: string } }) {
  return (
    <div className="page">
      <div className="grading" role="status">
        <div className="k">判分</div>
        <div className="big n">
          {g.done} / {g.total}
        </div>
        <div className="meter">
          <i style={{ width: `${g.total ? (g.done / g.total) * 100 : 0}%` }} />
        </div>
        <div className="faint">{g.label}</div>
      </div>
    </div>
  );
}

const pad = (n: number) => String(Math.max(0, Math.floor(n))).padStart(2, "0");
const clock = (s: number) => `${pad(s / 60)}:${pad(s % 60)}`;

async function answersWithInk(qs: ExamQuestion[], { answers, ink }: Draft) {
  const next: Record<string, Answer> = {};
  for (const x of qs) {
    const strokes = ink[x.id];
    if (isChoice(x) || !strokes?.length) continue;
    const blob = await strokesToBlob(strokes);
    if (!blob) continue;
    const ref = await uploadImage(blob, 60000);
    next[x.id] = { ...answers[x.id], images: [...(answers[x.id]?.images ?? []), ref] };
  }
  return next;
}

async function handInPractice(id: string, flush: () => Promise<void>) {
  try {
    await flush();
  } catch (error) {
    // 对端可能已经交卷。由详情判断是否继续，而不是重复提交。
    const set = await getPracticeSet(id);
    if (set.grading || set.status === "submitted") return;
    throw error;
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const set = await getPracticeSet(id);
    if (set.grading || set.status === "submitted") return;
    if (set.status === "abandoned") throw new Error("这套题已放弃");
    const answers = set.draft ? await answersWithInk(set.questions, set.draft) : {};
    try {
      await submitPractice(id, { answers }, set.draft?.revision ?? 0);
      return;
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 409 || attempt > 0) throw error;
    }
  }
}

export function Confidence({
  value,
  onChange,
}: {
  value: boolean | undefined;
  onChange: (value: boolean) => void;
}) {
  return (
    <fieldset className="quiz-confidence" aria-label="把握">
      {[true, false].map((v) => (
        <label key={String(v)}>
          <input
            type="radio"
            name="confidence"
            checked={v === value}
            onChange={() => onChange(v)}
          />
          {v ? "有把握" : "不确定"}
        </label>
      ))}
    </fieldset>
  );
}

function PaperExam({
  set,
  error,
  onExit,
  onSubmitted,
}: {
  set: LivePracticeSet;
  error: string;
  onExit: () => void;
  onSubmitted: () => Promise<void>;
}) {
  const qs = set.questions;
  const cursorKey = `vesper-paper-position-${set.id}`;
  const [cur, setCur] = useState(() => {
    try {
      const at = qs.findIndex((q) => q.id === sessionStorage.getItem(cursorKey));
      return Math.max(0, at);
    } catch {
      return 0;
    }
  });
  const q = qs[cur] as ExamQuestion;
  const [busy, setBusy] = useState<"submit" | "exit" | null>(null);
  const active = useRef(false);
  const confirmTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [confirm, setConfirm] = useState(false);
  const [problem, setProblem] = useState("");
  const { draft, flush, setAnswer, setInk, saveError } = usePracticeDraft(set, !!busy);
  const inkScale = fitInkScale(draft.inkSize ?? paperSize, paperSize);
  const currentInk = draft.ink[q.id];
  const paperInk = useMemo(
    () => currentInk && scaleInk(currentInk, inkScale),
    [currentInk, inkScale],
  );
  const answered = qs.map((x) => {
    const a = draft.answers[x.id];
    if (isChoice(x)) return !!a?.choice;
    return !!(a?.text?.trim() || a?.images?.length || draft.ink[x.id]?.length);
  });
  const missing = answered.filter((done) => !done).length;
  const left = set.minutes ? set.minutes * 60 - draft.elapsedSec : null;

  function resetConfirm() {
    clearTimeout(confirmTimer.current);
    setConfirm(false);
  }

  useEffect(() => () => clearTimeout(confirmTimer.current), []);

  function go(index: number) {
    const next = qs[index];
    if (!next) return;
    if (index !== cur) void flush().catch(() => {});
    setCur(index);
    try {
      sessionStorage.setItem(cursorKey, next.id);
    } catch {}
  }

  async function exit() {
    if (active.current) return;
    active.current = true;
    setBusy("exit");
    setProblem("");
    resetConfirm();
    try {
      await flush();
      void queryClient.invalidateQueries({ queryKey: ["practice", "list"] });
      onExit();
    } catch (e) {
      setProblem(`草稿没存上：${(e as Error).message}`);
      active.current = false;
      setBusy(null);
    }
  }

  async function handIn(force = false) {
    if (active.current) return;
    if (missing && !force && !confirm) {
      setConfirm(true);
      confirmTimer.current = setTimeout(() => setConfirm(false), 3200);
      return;
    }
    active.current = true;
    setBusy("submit");
    setProblem("");
    resetConfirm();
    try {
      await handInPractice(set.id, flush);
      await onSubmitted();
    } catch (e) {
      setProblem(`没交上去：${(e as Error).message}`);
    } finally {
      active.current = false;
      setBusy(null);
    }
  }

  const expired = left !== null && left <= 0;
  // biome-ignore lint/correctness/useExhaustiveDependencies: 限时到了只触发一次，失败后可手动重试
  useEffect(() => {
    if (expired && !error) void handIn(true);
  }, [expired]);

  return (
    <Paper
      title={set.title}
      question={{
        ...q,
        questionId: set.mode === "weekly" ? null : q.id,
        material: q.material?.body,
        source: set.mode === "exam" ? null : q.paper,
      }}
      strokes={paperInk}
      onInk={(strokes) => {
        resetConfirm();
        setInk(q.id, scaleInk(strokes, 1 / inkScale));
      }}
      navigation={{ current: cur, answered, select: go }}
      choice={
        isChoice(q)
          ? {
              value: draft.answers[q.id]?.choice ?? "",
              onChange: (choice) => {
                resetConfirm();
                setAnswer(q.id, { choice });
              },
            }
          : undefined
      }
      confidence={
        set.mode === "weekly" && (
          <Confidence
            value={draft.answers[q.id]?.confident}
            onChange={(confident) => setAnswer(q.id, { confident })}
          />
        )
      }
      busy={!!busy}
      error={problem || error || saveError}
      onExit={() => void exit()}
      actions={
        <>
          <span
            className={`paper-clock n${left !== null && left <= 300 ? " sig" : ""}`}
            role="timer"
            title={left !== null ? "剩余时间" : "已用时间"}
          >
            {clock(left ?? draft.elapsedSec)}
          </span>
          <button
            className="paper-chip"
            type="button"
            disabled={!!busy}
            aria-busy={!!busy}
            onClick={() => void handIn()}
          >
            {busy === "submit"
              ? "正在交卷…"
              : busy === "exit"
                ? "保存中…"
                : confirm
                  ? `还有 ${missing} 题没写，交卷`
                  : "交卷"}
          </button>
        </>
      }
    />
  );
}

function Exam({ set, onSubmitted }: { set: LivePracticeSet; onSubmitted: () => Promise<void> }) {
  const navigate = useNavigate();
  const [cur, setCur] = useState(0);
  const [confirm, setConfirm] = useState(false);
  const [sending, setSending] = useState(false);
  const active = useRef(false);
  const [boardOpen, setBoardOpen] = useState(false);
  const { draft, flush, setAnswer, setInk } = usePracticeDraft(set, sending);
  const { answers, ink, elapsedSec: elapsed } = draft;
  const qs = set.questions;
  const q = qs[cur] as ExamQuestion;

  const left = set.minutes ? set.minutes * 60 - elapsed : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: 只在时间到的那一刻触发
  useEffect(() => {
    if (left !== null && left <= 0 && !sending) {
      toast("时间到，自动交卷");
      void handIn(true);
    }
  }, [left !== null && left <= 0]);

  const answered = (x: ExamQuestion) => {
    const a = answers[x.id];
    return !!(a?.choice || a?.text?.trim() || a?.images?.length || ink[x.id]?.length);
  };
  const nDone = qs.filter(answered).length;

  function go(index: number) {
    if (index !== cur) void flush().catch(() => {});
    setCur(index);
  }

  async function handIn(force = false) {
    if (active.current) return;
    const missing = qs.length - nDone;
    if (missing && !force && !confirm) {
      setConfirm(true);
      setTimeout(() => setConfirm(false), 3200);
      return;
    }
    active.current = true;
    setSending(true);
    try {
      await handInPractice(set.id, flush);
      await onSubmitted();
    } catch (e) {
      toast(`没交上去：${(e as Error).message}`);
    } finally {
      active.current = false;
      setSending(false);
    }
  }

  // 英语的原文每题都显示（要对照着做）；408 综合题的公共题干只在第一题展开，后面折起来
  const firstOfMaterial = q.material
    ? q.subject === "英语" || qs.findIndex((x) => x.material?.id === q.material?.id) === cur
    : false;
  return (
    <div className="exam">
      <div className="ebar">
        <b>{set.title}</b>
        <span className="faint n">
          {nDone} / {qs.length} 已作答
        </span>
        <span className="sp" />
        <span
          className={`clock n${left !== null && left < 300 ? " sig" : ""}`}
          title={left !== null ? "剩余时间" : "已用时间"}
        >
          {left !== null ? clock(left) : clock(elapsed)}
        </span>
        {inkInput && (
          <button
            className="btn txt sm only-narrow"
            type="button"
            onClick={() => setBoardOpen((v) => !v)}
          >
            手写板
          </button>
        )}
        <button
          className="btn txt"
          type="button"
          onClick={async () => {
            if (active.current) return;
            active.current = true;
            try {
              await flush();
              await abandonPractice(set.id);
            } catch (error) {
              toast(`没能放弃练习：${(error as Error).message}`);
              active.current = false;
              return;
            }
            navigate({ to: "/practice" });
            toast("已放弃这一套", {
              undo: () =>
                resumePractice(set.id).then(() =>
                  navigate({ to: "/practice/$id", params: { id: set.id } }),
                ),
            });
          }}
        >
          放弃
        </button>
        <button className="btn pri" type="button" onClick={() => void handIn()}>
          {sending ? "正在交卷…" : confirm ? `还有 ${qs.length - nDone} 题没做，交卷` : "交卷"}
        </button>
      </div>
      <div className={`ebody${inkInput ? "" : " no-board"}`}>
        <nav className="qnav" aria-label="题号">
          {qs.map((x, i) => (
            <button
              key={x.id}
              type="button"
              className={answered(x) ? "done" : ""}
              aria-current={i === cur}
              aria-label={`第 ${i + 1} 题${answered(x) ? "，已作答" : ""}`}
              onClick={() => go(i)}
            >
              {i + 1}
            </button>
          ))}
        </nav>
        <div className="qmain">
          {q.material &&
            (firstOfMaterial ? (
              <div className="material-body">
                <RichText text={q.material.body} />
              </div>
            ) : (
              <details className="ans material">
                <summary>{q.material.kind === "综合题" ? "公共题干" : "原文"}</summary>
                <div className="body">
                  <RichText text={q.material.body} />
                </div>
              </details>
            ))}
          <div className="qh">
            <b className="n">{cur + 1}</b>
            <span>
              {q.type}
              {q.score ? ` · ${q.score} 分` : ""}
            </span>
            {set.mode !== "exam" && q.paper && (
              <span className="faint">
                {q.paper}
                {q.number ? ` 第 ${q.number} 题` : ""}
              </span>
            )}
          </div>
          <div className="stem">
            <RichText questionId={set.mode === "weekly" ? null : q.id} field="stem" text={q.stem} />
          </div>
          {q.figures.length > 0 && (
            <div className="figs">
              {q.figures.map((f, i) => (
                <button
                  key={f}
                  type="button"
                  className="fig"
                  onClick={() =>
                    openImages(
                      q.figures.map((p) => ({ path: p, mime: "image/jpeg" })),
                      i,
                    )
                  }
                >
                  <img src={fileUrl(f)} alt={`插图 ${i + 1}`} />
                </button>
              ))}
            </div>
          )}
          <AnswerInput
            weekly={set.mode === "weekly"}
            q={q}
            a={answers[q.id]}
            set={(p) => setAnswer(q.id, p)}
            hasInk={!!ink[q.id]?.length}
          />
          {!inkInput && !isChoice(q) && !!ink[q.id]?.length && (
            <InkView strokes={ink[q.id] ?? []} />
          )}
          {set.mode === "weekly" && (
            <Confidence
              value={answers[q.id]?.confident}
              onChange={(confident) => setAnswer(q.id, { confident })}
            />
          )}
          <div className="qfoot">
            <button
              className="btn txt"
              type="button"
              disabled={cur === 0}
              onClick={() => go(cur - 1)}
            >
              ← 上一题
            </button>
            <span className="sp" />
            {cur < qs.length - 1 && (
              <button className="btn sec" type="button" onClick={() => go(cur + 1)}>
                下一题 →
              </button>
            )}
          </div>
        </div>
        {inkInput && (
          <div className={`board-wrap${boardOpen ? " peek" : ""}`}>
            <InkBoard
              key={q.id}
              strokes={ink[q.id] ?? []}
              onChange={(s) => setInk(q.id, s)}
              inkSize={draft.inkSize ?? paperSize}
              page={`第 ${cur + 1} 题`}
            />
          </div>
        )}
      </div>
    </div>
  );
}

function AnswerInput({
  weekly,
  q,
  a,
  set,
  hasInk,
}: {
  weekly: boolean;
  q: ExamQuestion;
  a: Answer | undefined;
  set: (p: Partial<Answer>) => void;
  hasInk: boolean;
}) {
  const [tab, setTab] = useState<"ink" | "text" | "photo">(a?.text || !inkInput ? "text" : "ink");
  const [uploading, setUploading] = useState(false);
  const area = useRef<HTMLDivElement>(null);
  // 最新的作答：连着粘贴几张时，第二张要加在第一张后面
  const cur = useRef(a);
  cur.current = a;
  async function addFiles(files: File[]) {
    if (!files.length) return;
    setUploading(true);
    try {
      const refs: ImageRef[] = [];
      for (const f of files) refs.push(await uploadImage(f));
      set({ images: [...(cur.current?.images ?? []), ...refs] });
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setUploading(false);
    }
  }
  usePasteImages(
    !isChoice(q) && q.type !== "填空",
    (files) => {
      setTab("photo");
      void addFiles(files);
    },
    area,
  );
  if (isChoice(q)) {
    const multi = q.type === "多选";
    const picked = a?.choice ?? "";
    return (
      <div className="opts">
        {(q.options ?? []).map((o) => {
          const on = picked.includes(o.key);
          return (
            <button
              key={o.key}
              type="button"
              className="opt"
              aria-pressed={on}
              onClick={() =>
                set({
                  choice: multi
                    ? [...(on ? picked.replace(o.key, "") : picked + o.key)].sort().join("")
                    : on
                      ? ""
                      : o.key,
                })
              }
            >
              <span className="l">{o.key}</span>
              <InlineRich
                questionId={weekly ? null : q.id}
                field={`options.${o.key}`}
                text={o.text}
              />
              <span className="r" />
            </button>
          );
        })}
      </div>
    );
  }
  if (q.type === "填空")
    return (
      <div className="fillin">
        <input
          className="input"
          aria-label="填空作答"
          value={a?.text ?? ""}
          onChange={(e) => set({ text: e.target.value })}
        />
        {a?.text && /[\\^_$]/.test(a.text) && (
          <div className="pv-s">
            <InlineRich text={a.text.includes("$") ? a.text : `$${a.text}$`} />
          </div>
        )}
      </div>
    );
  return (
    <div className="mode" ref={area}>
      <Tabs
        label="作答方式"
        value={tab}
        onChange={setTab}
        tabs={[
          ...(inkInput ? [{ id: "ink" as const, label: hasInk ? "手写 ·" : "手写" }] : []),
          { id: "text", label: a?.text ? "打字 ·" : "打字" },
          {
            id: "photo",
            label: `${inkInput ? "拍照" : "照片"}${a?.images?.length ? ` · ${a.images.length}` : ""}`,
          },
        ]}
      />
      {tab === "text" && (
        <textarea
          className="ans-text"
          aria-label="打字作答"
          value={a?.text ?? ""}
          onChange={(e) => set({ text: e.target.value })}
        />
      )}
      {tab === "photo" && (
        <div className="photos">
          {(a?.images ?? []).map((img, i) => (
            <span className="shot" key={img.path}>
              <button type="button" onClick={() => openImages(a?.images ?? [], i)}>
                <img src={fileUrl(img.path)} alt={`作答照片 ${i + 1}`} />
              </button>
              <button
                type="button"
                className="x"
                aria-label="去掉这张"
                onClick={() => set({ images: (a?.images ?? []).filter((x) => x !== img) })}
              >
                ✕
              </button>
            </span>
          ))}
          {/* iPad 上多一个「拍照」：直接打开后置相机，拍完上传 */}
          {inkInput && (
            <label className="photo">
              {uploading ? "正在上传…" : "拍照"}
              <input
                type="file"
                accept="image/*"
                capture="environment"
                hidden
                onChange={(e) => {
                  const files = [...(e.target.files ?? [])];
                  e.target.value = "";
                  void addFiles(files);
                }}
              />
            </label>
          )}
          <label className="photo">
            {uploading ? "正在上传…" : "选图片"}
            <input
              type="file"
              accept="image/*"
              multiple
              hidden
              onChange={(e) => {
                const files = [...(e.target.files ?? [])];
                e.target.value = "";
                void addFiles(files);
              }}
            />
          </label>
        </div>
      )}
    </div>
  );
}

/* ───────── 成绩单 ───────── */

const VERDICT: Record<string, { text: string; cls: string }> = {
  correct: { text: "✓ 对", cls: "ok" },
  hinted: { text: "½ 提示后对", cls: "half" },
  partial: { text: "½ 部分对", cls: "half" },
  careless: { text: "✗ 粗心", cls: "bad" },
  wrong: { text: "✗ 错", cls: "bad" },
};
const FIX = [
  ["correct", "对"],
  ["partial", "部分对"],
  ["wrong", "错"],
] as const;

export function KickoffButton({ again = false }: { again?: boolean }) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  return (
    <button
      className={again ? "btn pri" : "btn txt sm"}
      type="button"
      disabled={busy}
      onClick={async () => {
        if (busy) return;
        setBusy(true);
        try {
          const { id } = await api<{ id: string }>("/api/kickoff", { method: "POST", body: {} });
          await navigate({ to: "/practice/$id", params: { id } });
        } catch (e) {
          toast((e as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      {busy ? "正在出题…" : again ? "再来一道" : "热身一题"}
    </button>
  );
}

function Result({ set }: { set: PracticeSetView }) {
  const navigate = useNavigate();
  const startSession = useStartSession();
  // LearnHarness 导入的旧成绩没有逐题明细
  const r = set.result
    ? { ...set.result, items: set.result.items ?? {}, answers: set.result.answers ?? {} }
    : null;
  const [fixing, setFixing] = useState<string | null>(null);
  if (!r) return null;
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["practice", "set", set.id] });
  async function fix(qid: string, result: string) {
    const old = r?.items[qid]?.result;
    setFixing(null);
    if (old === result) return;
    try {
      const x = await correctPractice(set.id, qid, result);
      await refresh();
      const name = FIX.find((f) => f[0] === result)?.[1] ?? result;
      toast(`已纠正为「${name}」${x.delta ? ` · 拾星 ${x.delta > 0 ? "+" : ""}${x.delta}` : ""}`, {
        ...(old ? { undo: () => correctPractice(set.id, qid, old).then(refresh) } : {}),
      });
    } catch (e) {
      toast((e as Error).message);
    }
  }
  const wrong = set.questions.filter((q) => {
    const it = r.items[q.id];
    return !!it?.result && it.result !== "correct" && it.result !== "hinted";
  });
  const unjudged = set.questions.filter((q) => !r.items[q.id]?.result).length;
  return (
    <div className="page">
      <div className="wrap">
        <div className="result-h">
          <div className="big n">
            {r.got}
            <small>/ {r.total}</small>
          </div>
          <div>
            <div className="t1">{set.title}</div>
            <div className="t2">
              用时 {Math.max(1, Math.round(r.elapsedSec / 60))} 分钟 ·{" "}
              {dayLabel(set.submittedAt ?? set.startedAt)}
              {unjudged ? ` · ${unjudged} 题没判，点结果自己判` : ""}
            </div>
          </div>
          {r.impact && (
            <div className="proj">
              拾星{" "}
              <em className="n">{r.impact.delta > 0 ? `+${r.impact.delta}` : r.impact.delta}</em>
            </div>
          )}
        </div>
        <table className="res">
          <thead>
            <tr>
              <th style={{ width: 36 }}>#</th>
              <th>题</th>
              <th>主考点</th>
              <th>你的作答</th>
              <th style={{ width: 170 }}>结果</th>
            </tr>
          </thead>
          <tbody>
            {set.questions.map((q, i) => {
              const it = r.items[q.id];
              const a = r.answers[q.id];
              const v = it?.result ? VERDICT[it.result] : null;
              return (
                <tr key={q.id}>
                  <td className="n">{i + 1}</td>
                  <td>
                    <button type="button" className="rowbtn" onClick={() => openQuestion(q.id)}>
                      {q.paper ? `${q.paper.replace(/\s.*$/, "")} ${q.number ?? ""}` : q.type}
                    </button>
                    {it?.feedback && it.result !== "correct" && (
                      <div className="fb">
                        <InlineRich
                          text={
                            it.diagnosis
                              ? `${it.errorType ? `${it.errorType}：` : ""}${it.diagnosis}`
                              : it.feedback
                          }
                        />
                      </div>
                    )}
                  </td>
                  <td className="muted">{q.tested?.join("、")}</td>
                  <td>
                    {a?.choice ? (
                      a.choice
                    ) : a?.text ? (
                      <InlineRich text={a.text.length > 24 ? `${a.text.slice(0, 24)}…` : a.text} />
                    ) : a?.images?.length ? (
                      <span className="muted">手写 / 照片</span>
                    ) : (
                      <span className="faint">没作答</span>
                    )}
                  </td>
                  <td>
                    {fixing === q.id ? (
                      <span className="fix">
                        {FIX.map(([k, l]) => (
                          <button
                            key={k}
                            type="button"
                            aria-pressed={it?.result === k}
                            onClick={() => fix(q.id, k)}
                          >
                            {l}
                          </button>
                        ))}
                      </span>
                    ) : (
                      <button
                        type="button"
                        className={`verdict ${v?.cls ?? "none"}`}
                        aria-label={`${v?.text ?? "没判"}，点一下纠正`}
                        onClick={() => setFixing(q.id)}
                      >
                        {v ? v.text : "没判 · 自己判"}
                        {it?.max &&
                        it.result &&
                        it.result !== "correct" &&
                        it.result !== "wrong" ? (
                          <span className="faint n">
                            {" "}
                            {it.score}/{it.max}
                          </span>
                        ) : null}
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <div className="after">
          <span>{r.added ? `${r.added} 道进了错题本` : wrong.length ? "" : "没有新错题"}</span>
          <span className="sp" />
          {set.mode === "check" || set.mode === "kickoff" ? (
            <>
              {set.mode === "check" && (
                <span>{set.checkStatus === "verified" ? "这段专注已确认" : "这段专注待确认"}</span>
              )}
              <button type="button" className="btn txt" onClick={() => navigate({ to: "/" })}>
                回到今日
              </button>
              {set.mode === "kickoff" && <KickoffButton again />}
            </>
          ) : (
            <>
              <button
                className="btn txt"
                type="button"
                onClick={() => navigate({ to: "/practice" })}
              >
                再来一套
              </button>
              {!isLanClient && wrong.length > 0 && (
                <button
                  className="btn sec"
                  type="button"
                  onClick={() =>
                    startSession(
                      `【讲题】讲一下我刚才${set.title}里做错的 ${wrong.length} 道：${wrong
                        .map((q) => `${q.paper ?? ""} 第${q.number ?? "?"}题（题目 id：${q.id}）`)
                        .join("；")}`,
                      "explain",
                    )
                  }
                >
                  开会话讲错题
                </button>
              )}
              {set.subject === "英语" ? (
                <button
                  className="btn pri"
                  type="button"
                  onClick={() => {
                    try {
                      sessionStorage.setItem("vesper-open-review", set.id);
                    } catch {}
                    navigate({ to: "/special" });
                  }}
                >
                  去复盘
                </button>
              ) : (
                <button
                  className="btn pri"
                  type="button"
                  onClick={() => navigate({ to: "/mistakes" })}
                >
                  去错题本
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
