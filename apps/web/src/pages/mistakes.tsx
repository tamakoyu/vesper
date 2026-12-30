/**
 * 错题本（docs/m4-sample.html）：今日重做（点选 / 手写 / 拍照，判分后自评，FSRS 排下次）、全部错题（来源和错因筛选）、
 * 讲题记录（会话里的批改表）、拍照录入纸质书上的错题。
 */

import { useQuery } from "@tanstack/react-query";
import { Link, useSearch } from "@tanstack/react-router";
import type { MistakeItem } from "@vesper/agent";
import {
  type ComponentProps,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { inkInput, loadDraft, usePasteImages } from "../answer-input.ts";
import { isLanClient } from "../api.ts";
import {
  addMistake,
  after,
  checkRedo,
  correctRedo,
  dayLabel,
  deleteMistake,
  diagnoseMistake,
  ERROR_TYPES,
  mistakeIntervals,
  type OcrItem,
  ocrMistake,
  oneLine,
  patchMistake,
  RESULT_TEXT,
  type RedoCheck,
  type RedoReference,
  rateMistake,
  revealRedo,
  SUBJECTS,
  undoRate,
  useMistakes,
  useQuestion,
  useReports,
} from "../data.ts";
import { Dialog } from "../dialog.tsx";
import { fileUrl, type ImageRef, uploadImage } from "../images.ts";
import { type Stroke, strokesToBlob } from "../ink.ts";
import { openImages } from "../lightbox.tsx";
import { Tabs, toast } from "../motion.tsx";
import { queryClient } from "../queries.ts";
import { fieldSources } from "../question-selection.ts";
import { InlineRich, RichText } from "../rich-text.tsx";
import { scoreText } from "../session-model.ts";
import { InkBoard } from "./ink-board.tsx";
import { Paper, PaperNotebook, paperSize, SuspendPaper } from "./paper.tsx";
import {
  QuestionCard,
  StandardAnswer,
  useStandardAnswer,
  ViewAnswerButton,
} from "./question-card.tsx";
import { openQuestion, QuestionBody } from "./question-sheet.tsx";

type Tab = "redo" | "all" | "talk" | "entry";
const CHOICE = ["单选", "多选", "完形", "阅读", "新题型"];

export function MistakesPage() {
  const { minimum } = useSearch({ from: "/mistakes" });
  const [tab, setTab] = useState<Tab>("redo");
  // 已交卷的纸面仅随本页存活。切换标签或退出纸面不会重新记一次作答。
  const [results, setResults] = useState(() => new Map<string, PaperResult>());
  const { data, error, refetch } = useMistakes(false);
  const open = data ?? [];
  const now = Date.now();
  const dueN = open.filter((m) => m.due <= now).length;
  return (
    <div className="page">
      <div className="wrap">
        <div className="ph">
          <h1>错题本</h1>
          <span className="sp" />
          <Tabs
            label="错题本"
            value={tab}
            onChange={setTab}
            tabs={[
              {
                id: "redo",
                label: <>今日重做 {dueN > 0 && <span className="n sig">{dueN}</span>}</>,
              },
              {
                id: "all",
                label: (
                  <>
                    全部 <span className="n faint">{open.length}</span>
                  </>
                ),
              },
              ...(isLanClient
                ? []
                : [
                    { id: "talk" as const, label: "讲题记录" },
                    { id: "entry" as const, label: "拍照录入" },
                  ]),
            ]}
          />
        </div>
        {tab === "redo" &&
          (isLanClient ? (
            !data && error ? (
              <div role="alert">
                <p className="err">{error.message}</p>
                <button className="btn sec" type="button" onClick={() => void refetch()}>
                  重试
                </button>
              </div>
            ) : data ? (
              <PaperNotebook>
                <PaperRedo
                  list={open}
                  results={results}
                  remember={(id, result) =>
                    setResults((previous) => new Map(previous).set(id, result))
                  }
                />
              </PaperNotebook>
            ) : (
              <p className="faint" role="status">
                正在读取错题…
              </p>
            )
          ) : (
            <Redo key={String(minimum)} list={open} minimum={!!minimum} />
          ))}
        {tab === "all" && <All list={open} />}
        {tab === "talk" && <Reports />}
        {tab === "entry" && <Entry onSaved={() => setTab("all")} />}
      </div>
    </div>
  );
}

/* ═════════════ 今日重做 ═════════════ */

type RedoResult =
  | { res: RedoCheck; corrected?: boolean; peek?: never }
  | { peek: RedoReference; res?: never; corrected?: never };
type PaperResult = RedoResult & { pick: string; ink: Stroke[] };

function PaperRedo({
  list,
  results,
  remember,
}: {
  list: MistakeItem[];
  results: Map<string, PaperResult>;
  remember: (id: string, result: PaperResult) => void;
}) {
  // 队列和顺序进来时定下，题面取最新的。评完归档的题会离开 list，仍要留在队列里计数。
  const [due] = useState(() => list.filter((m) => m.due <= Date.now()));
  const items = new Map(list.map((m) => [m.id, m]));
  const queue = due.map((m) => items.get(m.id) ?? m);
  const [id, setId] = useState<string | null>(null);
  const [rated, setRated] = useState(() => new Set<string>());
  const done = rated.size;
  const current = queue.findIndex((m) => m.id === id);
  const m = queue[current];
  const total = queue.length;
  if (m) {
    return (
      <RedoCard
        key={m.id}
        m={m}
        onRated={() => {
          const updated = new Set(rated).add(m.id);
          setRated(updated);
          const next =
            queue.find((item, i) => i > current && !updated.has(item.id)) ??
            queue.find((item) => !updated.has(item.id));
          setId(next?.id ?? null);
        }}
        onUndo={() => {
          setRated((items) => {
            const updated = new Set(items);
            updated.delete(m.id);
            return updated;
          });
          setId(m.id);
        }}
        onSkip={undefined}
        paper={{
          result: results.get(m.id),
          remember: (result) => remember(m.id, result),
          onExit: () => setId(null),
          navigation: {
            current,
            blocked: queue.map((item) => rated.has(item.id)),
            answered: queue.map((item) => {
              if (rated.has(item.id) || results.has(item.id)) return true;
              const draft = loadDraft<RedoDraft>(redoKey(item));
              return CHOICE.includes(item.type) && item.options?.length
                ? !!draft?.pick
                : !!(draft?.ink?.length || draft?.text?.trim() || draft?.photos?.length);
            }),
            select: (index) => {
              const item = queue[index];
              if (item && !rated.has(item.id)) setId(item.id);
            },
          },
        }}
      />
    );
  }
  const next = list.filter((m) => m.due > Date.now()).sort((a, b) => a.due - b.due)[0];
  return (
    <>
      <div className="h2 redo-list-head">
        <span className="prog">
          <b className="n">{done}</b>
          <small className="n">/ {total} 今天到期</small>
        </span>
        {done < total && (
          <button
            className="btn pri"
            type="button"
            onClick={() => setId(queue.find((item) => !rated.has(item.id))?.id ?? null)}
          >
            {done ? "接着做" : "开始"}
          </button>
        )}
      </div>
      <div className="meter">
        <i style={{ width: `${total ? (done / total) * 100 : 0}%` }} />
      </div>
      {done < total ? (
        <ol className="redo-list">
          {queue.map((item, index) =>
            rated.has(item.id) ? null : (
              <li key={item.id} value={index + 1}>
                <button type="button" onClick={() => setId(item.id)}>
                  <span className="n">{index + 1}</span>
                  <span className="redo-list-question">
                    <InlineRich className="redo-list-stem" text={oneLine(item.stem)} />
                    <small>
                      {[
                        item.type,
                        item.where ?? item.source,
                        item.reps ? `第 ${item.reps + 1} 次重做` : "第一次重做",
                      ]
                        .filter(Boolean)
                        .join("　")}
                    </small>
                  </span>
                </button>
              </li>
            ),
          )}
        </ol>
      ) : (
        <p className="empty muted">
          今天的错题做完了。{next ? `下一道 ${dayLabel(next.due)}到期。` : ""}
        </p>
      )}
    </>
  );
}

function Redo({ list, minimum }: { list: MistakeItem[]; minimum: boolean }) {
  // 进来时到期的那一批：评过的留在这里不再出现，新到期的下次进来再算
  const [queue, setQueue] = useState<string[] | null>(null);
  const [done, setDone] = useState(0);
  useEffect(() => {
    if (queue === null && list.length) {
      const now = Date.now();
      setQueue(
        list
          .filter((m) => m.due <= now)
          .slice(0, minimum ? 3 : undefined)
          .map((m) => m.id),
      );
    }
  }, [list, queue, minimum]);
  const byId = useMemo(() => new Map(list.map((m) => [m.id, m])), [list]);
  const ids = queue ?? [];
  const total = done + ids.length;
  const cur = ids[0] ? byId.get(ids[0]) : undefined;
  const next = list.filter((m) => m.due > Date.now()).sort((a, b) => a.due - b.due)[0];
  return (
    <>
      <div className="h2">
        <span className="prog">
          <b className="n">{done}</b>
          <small className="n">/ {total} 今天到期</small>
        </span>
      </div>
      <div className="meter">
        <i style={{ width: `${total ? (done / total) * 100 : 0}%` }} />
      </div>
      {cur ? (
        <RedoCard
          key={cur.id}
          m={cur}
          onRated={() => {
            setQueue((q) => (q ?? []).slice(1));
            setDone((d) => d + 1);
          }}
          onUndo={() => {
            setQueue((q) => [cur.id, ...(q ?? [])]);
            setDone((d) => Math.max(0, d - 1));
          }}
          onSkip={
            ids.length > 1 ? () => setQueue((q) => [...(q ?? []).slice(1), cur.id]) : undefined
          }
        />
      ) : (
        <p className="empty muted">
          {minimum ? (
            <Link className="btn txt" to="/">
              回到今日
            </Link>
          ) : (
            "今天的错题做完了。"
          )}
          {!minimum && next ? `下一道 ${dayLabel(next.due)}到期。` : ""}
        </p>
      )}
    </>
  );
}

const RATES = [
  [1, "没会"],
  [2, "吃力"],
  [3, "会了"],
  [4, "很熟"],
] as const;
const FIX = [
  ["correct", "对"],
  ["partial", "部分对"],
  ["wrong", "错"],
] as const;
const VERDICT: Record<string, { text: string; cls: string }> = {
  correct: { text: "✓ 做对了", cls: "ok" },
  hinted: { text: "½ 提示后对", cls: "half" },
  partial: { text: "½ 部分对", cls: "half" },
  careless: { text: "✗ 粗心", cls: "bad" },
  wrong: { text: "✗ 还是错", cls: "bad" },
};

interface RedoDraft {
  text?: string;
  photos?: ImageRef[];
  ink?: Stroke[];
  pick?: string;
}

// 连续落笔只保留最新的不可变草稿，离开卡片时同步写完。
function useRedoDraft(key: string, value: RedoDraft | null) {
  const suspended = useContext(SuspendPaper);
  const pending = useRef<RedoDraft | null | undefined>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const flush = useCallback(() => {
    clearTimeout(timer.current);
    if (pending.current === undefined) return;
    try {
      if (pending.current) localStorage.setItem(key, JSON.stringify(pending.current));
      else localStorage.removeItem(key);
      pending.current = undefined;
    } catch {}
  }, [key]);
  useLayoutEffect(() => {
    const hide = () => {
      if (document.hidden) flush();
    };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", hide);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", hide);
      flush();
    };
  }, [flush]);
  useLayoutEffect(() => {
    pending.current = value;
    clearTimeout(timer.current);
    if (!value || suspended || document.hidden) flush();
    else timer.current = setTimeout(flush, 350);
  }, [value, flush, suspended]);
  return flush;
}
const redoKey = (m: MistakeItem) => `vesper-redo-${m.id}`;

export function RedoChoiceKeys({
  correct,
  answer,
  questionId,
}: {
  correct: string;
  answer: string | undefined;
  questionId: string | null;
}) {
  const keys = [...correct];
  const trimmed = answer?.trim();
  const matches = trimmed?.toUpperCase() === correct;
  const source = questionId && matches && trimmed.length === correct.length ? answer : undefined;
  let offset = source ? source.length - source.trimStart().length : 0;

  return (
    <div
      className="redo-keys"
      data-question-id={source ? questionId : undefined}
      data-typo-field={source ? "answer" : undefined}
      ref={
        source
          ? (host) => {
              if (!host) return;
              // 各枚字母共用完整的答案基线，可以单独划选，也可以跨字母划选。
              fieldSources.set(host, source);
              return () => {
                fieldSources.delete(host);
              };
            }
          : null
      }
    >
      {keys.map((key) => {
        const start = offset;
        offset += key.length;
        return (
          <span
            key={key}
            data-from={source ? start : undefined}
            data-to={source ? offset : undefined}
          >
            {keys.length === 1 && matches ? trimmed : key}
          </span>
        );
      })}
    </div>
  );
}

function RedoCard({
  m,
  onRated,
  onUndo,
  onSkip,
  paper,
}: {
  m: MistakeItem;
  onRated: () => void;
  onUndo: () => void;
  onSkip: (() => void) | undefined;
  paper?: {
    result: PaperResult | undefined;
    remember: (result: PaperResult) => void;
    onExit: () => void;
    navigation: NonNullable<ComponentProps<typeof Paper>["navigation"]>;
  };
}) {
  const choice = CHOICE.includes(m.type) && !!m.options?.length;
  // 刷新后接着写：文字和已经传上去的照片记在本机，出结果就删
  const draftKey = redoKey(m);
  const [saved] = useState<RedoDraft | null>(() => paper?.result ?? loadDraft<RedoDraft>(draftKey));
  const [pick, setPick] = useState(paper ? (saved?.pick ?? "") : "");
  const [mode, setMode] = useState<"ink" | "text" | "photo">(
    saved?.photos?.length && !saved.text
      ? "photo"
      : m.type === "填空" || !inkInput
        ? "text"
        : "ink",
  );
  const [text, setText] = useState(saved?.text ?? "");
  const [ink, setInk] = useState<Stroke[]>(paper ? (saved?.ink ?? []) : []);
  const [photos, setPhotos] = useState<ImageRef[]>(saved?.photos ?? []);
  const [checking, setChecking] = useState(false);
  const [revealing, setRevealing] = useState(false);
  const [paperError, setPaperError] = useState("");
  const [desktopResult, setDesktopResult] = useState<RedoResult | null>(null);
  const result = paper ? paper.result : desktopResult;
  const res = result?.res;
  const peek = result?.peek;
  const wasCorrected = !!result?.corrected;
  function recordResult(next: RedoResult) {
    if (paper) paper.remember({ ...next, pick, ink });
    else setDesktopResult(next);
  }
  const [fixing, setFixing] = useState<string | null>(null);
  const [savingFix, setSavingFix] = useState(false);
  const [rating, setRating] = useState<number | null>(null);
  const [iv, setIv] = useState<number[] | null>(null);
  const boardBox = useRef<HTMLDivElement>(null);
  const answerBox = useRef<HTMLDivElement>(null);
  const [pasting, setPasting] = useState(false);
  const onPaper = !!paper;
  const graded = !!result;
  const draft = useMemo(
    () =>
      !graded && onPaper
        ? pick || text.trim() || photos.length || ink.length
          ? { pick, text, photos, ink }
          : null
        : !choice && !graded && (text.trim() || photos.length)
          ? { text, photos }
          : null,
    [choice, onPaper, graded, pick, text, photos, ink],
  );
  const flushDraft = useRedoDraft(draftKey, draft);
  usePasteImages(
    !paper && !choice && !graded,
    async (files) => {
      setMode("photo");
      setPasting(true);
      try {
        const refs: ImageRef[] = [];
        for (const f of files) refs.push(await uploadImage(f));
        setPhotos((p) => [...p, ...refs]);
      } catch (e) {
        toast((e as Error).message);
      } finally {
        setPasting(false);
      }
    },
    answerBox,
  );
  const resultTitle = useRef<HTMLHeadingElement>(null);
  const fixButton = useRef<HTMLButtonElement>(null);
  const fixForm = useRef<HTMLFieldSetElement>(null);
  const { data: latestReference } = useQuery({
    queryKey: ["mistakes", "answer", m.id],
    queryFn: () => revealRedo(m.id),
    enabled: graded,
  });
  const reference = graded ? (latestReference ?? res ?? peek) : null;
  const questionId = m.redoVariant ? null : m.questionId;
  // 拍照录入也有内部题号，仍允许题面纠错，但和变式一样不请求标准答案。
  const solutionId = m.source?.startsWith("拍照录入") ? null : questionId;
  const [stayed, setStayed] = useState(false);
  const immediate = graded || checking || revealing;
  useEffect(() => {
    if (!solutionId || immediate || stayed) return;
    const timer = window.setTimeout(() => setStayed(true), 2000);
    return () => window.clearTimeout(timer);
  }, [solutionId, immediate, stayed]);
  const solution = useStandardAnswer(solutionId, immediate || stayed);
  const editing = fixing !== null;
  useEffect(() => {
    if (!graded) return;
    resultTitle.current?.focus();
    void mistakeIntervals(m.id)
      .then(setIv)
      .catch((e: Error) => toast(e.message));
  }, [graded, m.id]);
  useEffect(() => {
    if (editing) {
      const buttons = fixForm.current;
      (
        buttons?.querySelector<HTMLButtonElement>("[aria-pressed='true']") ??
        buttons?.querySelector<HTMLButtonElement>("button")
      )?.focus();
    }
  }, [editing]);

  async function submit() {
    if (checking || revealing) return;
    if (paper) setPaperError("");
    const inform = (message: string) => (paper ? setPaperError(message) : toast(message));
    if (choice && !pick) return inform("先选一个选项");
    if (!choice && !text.trim() && !ink.length && !photos.length)
      return inform(
        paper ? "先写下作答" : inkInput ? "先写下作答、手写或拍照" : "先写下作答或放一张照片",
      );
    setChecking(true);
    try {
      const images = [...photos];
      if (ink.length && (!paper || !choice)) {
        const blob = await strokesToBlob(ink);
        if (blob) images.push(await uploadImage(blob));
      }
      const c = boardBox.current?.querySelector("canvas");
      recordResult({
        res: await checkRedo(m.id, {
          ...(choice ? { choice: pick } : {}),
          ...(text.trim() ? { text } : {}),
          images,
          ink: ink.length
            ? {
                strokes: ink,
                ...(paper
                  ? paperSize
                  : { width: c?.clientWidth ?? 0, height: c?.clientHeight ?? 0 }),
              }
            : null,
        }),
      });
    } catch (e) {
      inform((e as Error).message);
    } finally {
      setChecking(false);
    }
  }
  async function showAnswer() {
    if (checking || revealing) return;
    setRevealing(true);
    if (paper) setPaperError("");
    try {
      recordResult({ peek: await revealRedo(m.id) });
    } catch (e) {
      if (paper) setPaperError((e as Error).message);
      else toast((e as Error).message);
    } finally {
      setRevealing(false);
    }
  }
  async function rate(r: number) {
    if (rating !== null || fixing !== null) return;
    setRating(r);
    try {
      const x = await rateMistake(m.id, r, res?.eventId ?? null);
      onRated();
      toast(`${after(x.due - Date.now())}再出这题`, {
        ...(paper && { undoKey: x.reviewId }),
        undo: () => undoRate(m.id, x.before, x.reviewId).then(onUndo),
      });
    } catch (e) {
      toast((e as Error).message);
      setRating(null);
    }
  }
  function closeFix() {
    setFixing(null);
    fixButton.current?.focus();
  }
  async function saveFix() {
    if (!res || !fixing || fixing === res.result || savingFix) return;
    setSavingFix(true);
    try {
      const r = await correctRedo(m.id, res.eventId, fixing);
      recordResult({ res: { ...res, result: fixing, eventId: r.eventId }, corrected: true });
      closeFix();
      toast("已保存判分");
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setSavingFix(false);
    }
  }
  const correct = reference?.correctChoices ?? "";
  const answer = reference?.answer ?? undefined;
  const analysis = reference?.analysis;
  const content = graded && solutionId ? solution.content : undefined;
  const generated = !choice && m.type !== "填空" ? content?.answer : undefined;
  const answerLine = correct ? (
    <RedoChoiceKeys correct={correct} answer={answer} questionId={questionId} />
  ) : generated ? (
    <RichText text={generated} />
  ) : answer ? (
    <RichText questionId={questionId} field="answer" text={answer} />
  ) : null;
  const extra =
    !!correct &&
    !!answer &&
    answer !== analysis &&
    answer.replace(/[\s()（）.。．]/g, "").toUpperCase() !== correct.toUpperCase();
  const original = !!analysis && (!!correct || analysis !== answer);
  const fallback = !solutionId || solution.failed;
  const explanation =
    graded && (solutionId || extra || original) ? (
      <div className="redo-explanation">
        <h3>解析</h3>
        {solutionId && (
          <div className="qc-page">
            {content && <StandardAnswer content={content} showAnswer={false} />}
            {solution.status}
          </div>
        )}
        {extra && <RichText questionId={questionId} field="answer" text={answer} />}
        {fallback && original && (
          <RichText
            className="redo-original"
            questionId={questionId}
            field="analysis"
            text={analysis}
          />
        )}
      </div>
    ) : null;
  const feedback = res?.feedback !== `正确答案：${correct}` ? res?.feedback : null;
  const previous = !!res && !!(m.learnerAnswer || m.errorType || m.diagnosis);
  const v = res?.result ? VERDICT[res.result] : null;
  const resultHead = graded && (
    <>
      <div className="redo-result-head">
        <div>
          {!paper && <div className="redo-caption">{res ? "本次作答" : "直接看答案"}</div>}
          <h2 id="redo-result-title" ref={resultTitle} tabIndex={-1} className={v?.cls}>
            {v?.text ?? (res ? "待自判" : "参考答案")}
          </h2>
          {wasCorrected && <span className="redo-caption">已手动判分</span>}
        </div>
        {res && (
          <button
            className={paper ? "btn txt sm" : "btn sec redo-action"}
            ref={fixButton}
            type="button"
            aria-expanded={editing}
            aria-controls={editing ? "redo-correction" : undefined}
            aria-disabled={rating !== null || savingFix}
            onClick={() => {
              if (rating !== null || savingFix) return;
              if (editing) closeFix();
              else setFixing(res.result ?? "");
            }}
          >
            {res.result ? "纠正判分" : "自己判分"}
          </button>
        )}
      </div>
      {res && editing && (
        <fieldset
          id="redo-correction"
          className="redo-correction"
          ref={fixForm}
          onKeyDown={(e) => {
            if (e.key === "Escape" && !savingFix) closeFix();
          }}
        >
          <legend>判分改为</legend>
          <div className="redo-correction-actions">
            {FIX.map(([key, label]) => (
              <button
                key={key}
                className="btn sec redo-action"
                type="button"
                aria-pressed={fixing === key}
                disabled={savingFix}
                onClick={() => setFixing(key)}
              >
                {label}
              </button>
            ))}
            <span className="sp" />
            <button
              className="btn txt redo-action"
              type="button"
              disabled={savingFix}
              onClick={closeFix}
            >
              取消
            </button>
            <button
              className="btn pri redo-action"
              type="button"
              disabled={!fixing || fixing === res.result || savingFix}
              onClick={saveFix}
            >
              {savingFix ? "保存中…" : "保存判分"}
            </button>
          </div>
        </fieldset>
      )}
    </>
  );
  const feedbackBlock = feedback && !wasCorrected && (
    <div className="redo-feedback">
      <RichText text={feedback} />
    </div>
  );
  const ratingButtons =
    graded &&
    RATES.map(([r, label]) => {
      const interval = iv?.[r - 1];
      return (
        <button key={r} type="button" disabled={editing || rating !== null} onClick={() => rate(r)}>
          <span>{rating === r ? "保存中…" : label}</span>
          {interval !== undefined && (
            <small>
              {after(interval)}
              {!paper && "再练"}
            </small>
          )}
        </button>
      );
    });
  if (paper) {
    const showPick = res && choice && pick && res.result === "wrong";
    const panel = graded && (
      <section className="redo-result" aria-labelledby="redo-result-title">
        <div className="redo-scroll">
          {resultHead}
          {(showPick || answerLine || m.learnerAnswer || m.errorType || m.diagnosis) && (
            <dl className="redo-summary">
              {showPick && (
                <div>
                  <dt>你选</dt>
                  <dd className="bad">{pick}</dd>
                </div>
              )}
              {answerLine && (
                <div>
                  <dt>{correct ? "正确选项" : "答案"}</dt>
                  <dd>{answerLine}</dd>
                </div>
              )}
              {m.learnerAnswer && (
                <div>
                  <dt>上次作答</dt>
                  <dd>
                    <RichText text={m.learnerAnswer} />
                  </dd>
                </div>
              )}
              {(m.errorType || m.diagnosis) && (
                <div>
                  <dt>上次错在</dt>
                  <dd>
                    {m.errorType && <div>{m.errorType}</div>}
                    {m.diagnosis && <RichText text={m.diagnosis} />}
                  </dd>
                </div>
              )}
            </dl>
          )}
          {feedbackBlock}
          {explanation}
        </div>
        <fieldset className="redo-paper-rating" aria-label="这次掌握得怎么样">
          {ratingButtons}
        </fieldset>
      </section>
    );
    const answered = [...paper.navigation.answered];
    answered[paper.navigation.current] =
      graded || (choice ? !!pick : !!(text.trim() || photos.length || ink.length));
    return (
      <Paper
        title="错题重做"
        question={{ ...m, questionId, source: m.where ?? m.source }}
        strokes={ink}
        onInk={(strokes) => {
          setInk(strokes);
          setPaperError("");
        }}
        onExit={() => {
          flushDraft();
          paper.onExit();
        }}
        navigation={{
          ...paper.navigation,
          answered,
          select: (index) => {
            // 下一张卡片渲染时就会读取整队的作答状态，不能等旧卡片卸载。
            flushDraft();
            paper.navigation.select(index);
          },
        }}
        choice={
          choice
            ? {
                value: pick,
                onChange: (value) => {
                  setPick(value);
                  setPaperError("");
                },
              }
            : undefined
        }
        busy={checking || revealing || savingFix || rating !== null}
        panel={panel}
        error={paperError}
        actions={
          <>
            <button
              className="paper-chip"
              type="button"
              disabled={checking || revealing}
              onClick={() => void showAnswer()}
            >
              {revealing ? "读取答案…" : "直接看答案"}
            </button>
            <button
              className="paper-chip"
              type="button"
              disabled={checking || revealing}
              aria-busy={checking}
              onClick={() => void submit()}
            >
              {checking ? "判分中…" : "提交答案"}
            </button>
          </>
        }
      />
    );
  }
  return (
    <div className="redo">
      <div className="redo-h">
        <b>{m.where ?? m.topic ?? m.type}</b>
        <span>{m.source}</span>
        <span className="sp" />
        <span>{m.reps ? `第 ${m.reps + 1} 次重做` : "第一次重做"}</span>
      </div>
      <div className="redo-b">
        <div className="stem">
          <RichText questionId={questionId} field="stem" text={m.stem} />
        </div>
        {m.figures.length > 0 && (
          <div className="figs">
            {m.figures.map((f, i) => (
              <button
                key={f}
                type="button"
                className="fig"
                onClick={() =>
                  openImages(
                    m.figures.map((p) => ({ path: p, mime: "image/jpeg" })),
                    i,
                  )
                }
              >
                <img src={fileUrl(f)} alt={`插图 ${i + 1}`} />
              </button>
            ))}
          </div>
        )}
        {choice ? (
          <div className={`opts${graded ? " answered" : ""}`}>
            {(m.options ?? []).map((o) => {
              const picked = pick.includes(o.key);
              const right = correct.includes(o.key.toUpperCase());
              const wrongPick = !!res && !!correct && !right && picked;
              return (
                <button
                  key={o.key}
                  type="button"
                  className={`opt${right ? " right" : ""}${wrongPick ? " wrong" : ""}${picked ? " pick" : ""}`}
                  aria-pressed={picked}
                  aria-disabled={graded || checking || revealing || undefined}
                  tabIndex={graded ? -1 : undefined}
                  onClick={() => {
                    if (graded || checking || revealing) return;
                    setPick(
                      m.type === "多选" ? (picked ? pick.replace(o.key, "") : pick + o.key) : o.key,
                    );
                  }}
                >
                  <span className="l">{o.key}</span>
                  <InlineRich questionId={questionId} field={`options.${o.key}`} text={o.text} />
                  <span className="r">
                    {right
                      ? "✓ 正确选项"
                      : wrongPick
                        ? "✗ 你的选择"
                        : picked && !peek
                          ? res
                            ? "你的选择"
                            : "已选"
                          : ""}
                  </span>
                </button>
              );
            })}
          </div>
        ) : (
          !graded && (
            <div className="mode" ref={answerBox}>
              <Tabs
                label="作答方式"
                value={mode}
                onChange={setMode}
                tabs={[
                  ...(inkInput ? [{ id: "ink" as const, label: "手写" }] : []),
                  { id: "text", label: "打字" },
                  {
                    id: "photo",
                    label: `${inkInput ? "拍照" : "照片"}${photos.length ? ` · ${photos.length}` : ""}`,
                  },
                ]}
              />
              {mode === "ink" && (
                <div className="ink-box" ref={boardBox}>
                  <InkBoard strokes={ink} onChange={setInk} />
                </div>
              )}
              {mode === "text" &&
                (m.type === "填空" ? (
                  <input
                    className="input wide"
                    aria-label="作答"
                    value={text}
                    onChange={(e) => setText(e.target.value)}
                  />
                ) : (
                  <textarea
                    className="ans-text"
                    aria-label="作答"
                    value={text}
                    onChange={(e) => setText(e.target.value)}
                  />
                ))}
              {mode === "photo" && (
                <PhotoPicker images={photos} onChange={setPhotos} label="选图片" busy={pasting} />
              )}
            </div>
          )
        )}
      </div>
      {graded ? (
        <section className="redo-result" aria-labelledby="redo-result-title">
          {resultHead}
          {feedbackBlock}
          {(answerLine || explanation || previous) && (
            <div className="redo-review">
              {(answerLine || explanation) && (
                <section className="redo-reference">
                  {answerLine && (
                    <>
                      <h3>{correct ? "正确选项" : "参考答案"}</h3>
                      {answerLine}
                    </>
                  )}
                  {explanation}
                </section>
              )}
              {previous && (
                <section className="redo-history">
                  <h3>上次记入错题本的作答与错因</h3>
                  {m.learnerAnswer && <RichText text={m.learnerAnswer} />}
                  {m.errorType && <div className="redo-caption">{m.errorType}</div>}
                  {m.diagnosis && <RichText text={m.diagnosis} />}
                </section>
              )}
            </div>
          )}
          <div className="redo-rating">
            <h3>这次掌握得怎么样？</h3>
            <div className="rate">{ratingButtons}</div>
          </div>
        </section>
      ) : (
        <div className="redo-f">
          <button
            className="btn txt"
            type="button"
            aria-disabled={checking || revealing}
            onClick={showAnswer}
          >
            {revealing ? "读取答案…" : "直接看答案"}
          </button>
          <span className="sp" />
          {onSkip && (
            <button
              className="btn txt"
              type="button"
              disabled={checking || revealing}
              onClick={onSkip}
            >
              跳过
            </button>
          )}
          <button
            className="btn pri"
            type="button"
            aria-busy={checking}
            aria-disabled={checking || revealing}
            onClick={submit}
          >
            {checking ? "判分中…" : "提交答案"}
          </button>
        </div>
      )}
    </div>
  );
}

function PhotoPicker({
  images,
  onChange,
  label,
  busy = false,
}: {
  images: ImageRef[];
  onChange: (x: ImageRef[]) => void;
  label: string;
  /** 外面正在上传（粘贴进来的图） */
  busy?: boolean;
}) {
  const [uploading, setUploading] = useState(false);
  async function add(files: File[]) {
    if (!files.length) return;
    setUploading(true);
    try {
      const refs: ImageRef[] = [];
      for (const f of files) refs.push(await uploadImage(f));
      onChange([...images, ...refs]);
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setUploading(false);
    }
  }
  return (
    <div className="photos">
      {images.map((img, i) => (
        <span className="shot" key={img.path}>
          <button type="button" onClick={() => openImages(images, i)}>
            <img src={fileUrl(img.path)} alt={`照片 ${i + 1}`} />
          </button>
          <button
            type="button"
            className="x"
            aria-label="去掉这张"
            onClick={() => onChange(images.filter((x) => x !== img))}
          >
            ✕
          </button>
        </span>
      ))}
      {/* iPad 上多一个「拍照」：直接打开后置相机，拍完上传 */}
      {inkInput && (
        <label className="photo">
          {uploading || busy ? "正在上传…" : "拍照"}
          <input
            type="file"
            accept="image/*"
            capture="environment"
            hidden
            onChange={(e) => {
              const files = [...(e.target.files ?? [])];
              e.target.value = "";
              void add(files);
            }}
          />
        </label>
      )}
      <label className="photo">
        {uploading || busy ? "正在上传…" : label}
        <input
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={(e) => {
            const files = [...(e.target.files ?? [])];
            e.target.value = "";
            void add(files);
          }}
        />
      </label>
    </div>
  );
}

/* ═════════════ 全部 ═════════════ */

const SOURCES = [
  ["", "全部来源"],
  ["练习", "快练 / 模考"],
  ["会话", "会话"],
  ["讲题", "讲题"],
  ["拍照录入", "拍照录入"],
] as const;
const sourceKind = (s: string | null) => {
  const t = s ?? "";
  if (/快练|模考/.test(t)) return "练习";
  if (/讲题/.test(t)) return "讲题";
  if (/拍照录入|纸质书/.test(t)) return "拍照录入";
  return "会话";
};

function All({ list }: { list: MistakeItem[] }) {
  const [subject, setSubject] = useState("");
  const [source, setSource] = useState("");
  const [err, setErr] = useState("");
  const [q, setQ] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [selected, setSelected] = useState<MistakeItem | null>(null);
  const { data: archived = [] } = useMistakes(true);
  const rows = (showArchived ? archived : list).filter(
    (m) =>
      (!subject || m.subject === subject) &&
      (!source || sourceKind(m.source) === source) &&
      (!err || m.errorType === err) &&
      (!q || `${m.stem} ${m.topic ?? ""} ${m.where ?? ""}`.includes(q)),
  );
  const now = Date.now();
  const errs = [
    ...new Set([...ERROR_TYPES, ...list.map((m) => m.errorType).filter(Boolean)]),
  ] as string[];
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["mistakes"] });
  return (
    <>
      <div className="filters">
        <select
          className="select"
          aria-label="科目"
          value={subject}
          onChange={(e) => setSubject(e.target.value)}
        >
          <option value="">全部科目</option>
          {SUBJECTS.filter((s) => s.id !== "英语").map((s) => (
            <option key={s.id} value={s.id}>
              {s.label}
            </option>
          ))}
        </select>
        <span className="seg">
          {SOURCES.map(([v, l]) => (
            <button key={v} type="button" aria-pressed={source === v} onClick={() => setSource(v)}>
              {l}
            </button>
          ))}
        </span>
        <select
          className="select"
          aria-label="错因"
          value={err}
          onChange={(e) => setErr(e.target.value)}
        >
          <option value="">全部错因</option>
          {errs.map((e) => (
            <option key={e} value={e}>
              {e}
            </option>
          ))}
        </select>
        <input
          className="input"
          placeholder="搜题目或考点"
          aria-label="搜题目或考点"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          style={{ width: 160 }}
        />
      </div>
      <div className="mlist">
        {rows.map((m) => {
          const due = m.due <= now;
          return (
            <div className="mrow question-card-row" key={m.id}>
              <i className={`d${due && !m.archived ? " due" : ""}`} />
              <button
                type="button"
                className="s"
                aria-haspopup="dialog"
                onClick={(e) => {
                  e.currentTarget.focus({ preventScroll: true });
                  setSelected(m);
                }}
              >
                <InlineRich text={oneLine(m.stem)} />
              </button>
              <span className="m">
                {[m.where, m.source, m.errorType, `重做 ${m.reps} 次`].filter(Boolean).join(" · ")}
              </span>
              <span className={`w${due && !m.archived ? " sig" : ""}`}>
                {m.archived ? "已归档" : due ? "今天到期" : dayLabel(m.due)}
              </span>
              {!isLanClient && (
                <span className="acts">
                  {m.archived ? (
                    <>
                      <button
                        className="btn txt sm"
                        type="button"
                        onClick={() => patchMistake(m.id, { archived: false }).then(refresh)}
                      >
                        取消归档
                      </button>
                      <DeleteButton id={m.id} onDone={refresh} />
                    </>
                  ) : (
                    <button
                      className="btn txt sm"
                      type="button"
                      onClick={async () => {
                        await patchMistake(m.id, { archived: true });
                        refresh();
                        toast("已归档", {
                          undo: () => patchMistake(m.id, { archived: false }).then(refresh),
                        });
                      }}
                    >
                      归档
                    </button>
                  )}
                </span>
              )}
            </div>
          );
        })}
        {!rows.length && <p className="empty faint">没有符合条件的错题</p>}
      </div>
      <label className="opt-row faint small" style={{ marginTop: 10 }}>
        <input
          type="checkbox"
          className="chk"
          checked={showArchived}
          onChange={(e) => setShowArchived(e.target.checked)}
        />
        看已归档的
      </label>
      {selected && <MistakeQuestionCard item={selected} onClose={() => setSelected(null)} />}
    </>
  );
}

function MistakeQuestionCard({ item, onClose }: { item: MistakeItem; onClose: () => void }) {
  const { data: q, error, refetch } = useQuestion(item.questionId);
  const openDetails = useRef(false);
  const last = q?.history[0];
  const result = last ? RESULT_TEXT[last.result] : undefined;
  const score = scoreText(last?.score, last?.maxScore);
  return createPortal(
    <Dialog
      title={item.where ?? "题目卡"}
      className="question-card-dialog"
      onClose={() => {
        onClose();
        if (openDetails.current) openQuestion(item.questionId);
      }}
    >
      {(close) => (
        <QuestionCard questionId={item.questionId} label={item.type} onClose={close}>
          <div className="ctl-b">
            <QuestionBody
              q={{
                id: item.redoVariant ? undefined : item.questionId,
                stem: item.redoVariant ? item.stem : (q?.stem ?? item.stem),
                options: item.redoVariant ? item.options : (q?.options ?? item.options),
                figures: q?.figures ?? item.figures.map((path) => ({ path })),
                material: q?.material ?? null,
                figureMissing: q?.figureMissing ?? false,
              }}
              expandMaterial
            />
            {!q && error && (
              <div className="qc-actions">
                <span className="err" role="alert">
                  {error.message}
                </span>
                <button className="btn txt sm" type="button" onClick={() => void refetch()}>
                  重试
                </button>
              </div>
            )}
          </div>
          <div className="ctl-f">
            {result && (
              <span className={`vd ${result.cls}`}>
                {result.mark} {result.text}
                {score && ` · ${score}`}
              </span>
            )}
            {item.errorType && <span>{item.errorType}</span>}
            <span className="sp" />
            <button
              className="btn txt sm"
              type="button"
              onClick={() => {
                openDetails.current = true;
                close();
              }}
            >
              题目详情
            </button>
            <ViewAnswerButton />
          </div>
        </QuestionCard>
      )}
    </Dialog>,
    document.body,
  );
}

/** 删除撤销不了：点一下变成「确定删除」，再点才删 */
function DeleteButton({ id, onDone }: { id: string; onDone: () => void }) {
  const [sure, setSure] = useState(false);
  useEffect(() => {
    if (!sure) return;
    const t = setTimeout(() => setSure(false), 3000);
    return () => clearTimeout(t);
  }, [sure]);
  return (
    <button
      className="btn txt sm danger"
      type="button"
      onClick={async () => {
        if (!sure) return setSure(true);
        await deleteMistake(id);
        onDone();
        toast("已删除这道错题（题目和作答记录还在）");
      }}
    >
      {sure ? "确定删除" : "删除"}
    </button>
  );
}

/* ═════════════ 讲题记录 ═════════════ */

function Reports() {
  const { data = [], isLoading } = useReports(true);
  if (isLoading) return <p className="faint">正在读…</p>;
  if (!data.length) return <p className="empty faint">还没有讲题记录</p>;
  return (
    <div className="rev">
      {data.map((r, k) => (
        <details className="rr" key={`${r.imported}-${r.id}`} open={k === 0}>
          <summary>
            <b>
              {dayLabel(r.at)} · {r.title}
            </b>
            <span>
              {r.rows.length} 题{r.wrong ? ` · 错 ${r.wrong} 题` : ""}
            </span>
            <em className="n">
              {r.rows.length - r.wrong} / {r.rows.length}
            </em>
          </summary>
          <table className="res">
            <tbody>
              {r.rows.map((row) => {
                const bad = row.result === "wrong" || row.result === "careless";
                return (
                  <tr key={row.no}>
                    <td className="n" style={{ width: 48 }}>
                      {row.no}
                    </td>
                    <td>
                      {row.questionId ? (
                        <button
                          type="button"
                          className="rowbtn"
                          onClick={() => row.questionId && openQuestion(row.questionId)}
                        >
                          {row.point}
                        </button>
                      ) : (
                        row.point || "—"
                      )}
                      {bad && row.note && (
                        <div className="fb">
                          <InlineRich text={row.note} />
                        </div>
                      )}
                    </td>
                    <td style={{ width: 120 }}>
                      <span className={`verdict ${bad ? "bad" : row.result ? "ok" : "none"}`}>
                        {row.fullScore != null &&
                          row.score != null &&
                          `${row.score}/${row.fullScore} · `}
                        {bad ? (r.imported ? "✗ 错" : "✗ 进了错题本") : row.result ? "✓ 对" : "—"}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {r.sessionId && (
            <Link className="btn txt sm" to="/session/{-$id}" params={{ id: r.sessionId }}>
              打开会话 →
            </Link>
          )}
        </details>
      ))}
    </div>
  );
}

/* ═════════════ 拍照录入 ═════════════ */

function Entry({ onSaved }: { onSaved: () => void }) {
  const [images, setImages] = useState<ImageRef[]>([]);
  const [items, setItems] = useState<OcrItem[]>([]);
  const [busy, setBusy] = useState<"" | "ocr" | "diag" | "save">("");
  const [f, setF] = useState({
    source: "",
    subject: "数学",
    topic: "",
    stem: "",
    options: "",
    answer: "",
    mine: "",
    errorType: "",
    diagnosis: "",
  });
  const set = (p: Partial<typeof f>) => setF((x) => ({ ...x, ...p }));
  const fill = (it: OcrItem) =>
    set({
      subject: it.subject && it.subject !== "英语" ? it.subject : f.subject,
      topic: it.topic ?? "",
      stem: it.question ?? "",
      options: (it.options ?? []).map((o) => `${o.key}. ${o.text}`).join("\n"),
      answer: it.correctAnswer ?? "",
      mine: it.learnerAnswer ?? "",
    });
  const options = f.options
    .split("\n")
    .map((l) => /^\s*([A-E])[.．、:：\s]\s*(.+)$/.exec(l))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => ({ key: m[1] as string, text: (m[2] as string).trim() }));
  return (
    <div className="entry">
      <div>
        <PhotoPicker
          images={images}
          onChange={setImages}
          label={inkInput ? "选图片" : "拍题目照片"}
        />
        <button
          className="btn sec"
          type="button"
          style={{ marginTop: 10, width: "100%" }}
          disabled={!images.length}
          onClick={async () => {
            setBusy("ocr");
            try {
              const r = await ocrMistake(images, f.source);
              setItems(r.items);
              if (r.items[0]) fill(r.items[0]);
              toast(
                r.items.length > 1
                  ? `认出 ${r.items.length} 道，先填了第 1 道`
                  : "认好了，核对一遍再保存",
              );
            } catch (e) {
              toast((e as Error).message);
            } finally {
              setBusy("");
            }
          }}
        >
          {busy === "ocr" ? "正在识别…" : "识别"}
        </button>
        {items.length > 1 && (
          <div className="chips" style={{ marginTop: 8 }}>
            {items.map((it, i) => (
              <button
                key={it.question ?? String(i)}
                type="button"
                className="chip"
                onClick={() => fill(it)}
              >
                第 {i + 1} 道
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="form">
        <div className="fr">
          <span>来源</span>
          <input
            className="input"
            value={f.source}
            onChange={(e) => set({ source: e.target.value })}
          />
        </div>
        <div className="fr">
          <span>科目</span>
          <div className="row-wrap">
            <select
              className="select"
              value={f.subject}
              onChange={(e) => set({ subject: e.target.value })}
            >
              <option>数学</option>
              <option>408</option>
              <option>政治</option>
            </select>
            <input
              className="input"
              value={f.topic}
              placeholder="考点"
              aria-label="考点"
              onChange={(e) => set({ topic: e.target.value })}
            />
          </div>
        </div>
        <div className="fr top">
          <span>题干</span>
          <div>
            <textarea
              className="input area"
              aria-label="题干"
              value={f.stem}
              onChange={(e) => set({ stem: e.target.value })}
            />
            {f.stem && (
              <div className="pv-s">
                <RichText text={f.stem} />
              </div>
            )}
          </div>
        </div>
        <div className="fr top">
          <span>选项</span>
          <textarea
            className="input area short"
            aria-label="选项，一行一个"
            value={f.options}
            onChange={(e) => set({ options: e.target.value })}
          />
        </div>
        <div className="fr top">
          <span>正确答案</span>
          <textarea
            className="input area short"
            aria-label="正确答案"
            value={f.answer}
            onChange={(e) => set({ answer: e.target.value })}
          />
        </div>
        <div className="fr top">
          <span>我的作答</span>
          <textarea
            className="input area short"
            aria-label="我的作答"
            value={f.mine}
            onChange={(e) => set({ mine: e.target.value })}
          />
        </div>
        <div className="fr">
          <span>错因</span>
          <div className="chips">
            {ERROR_TYPES.map((e) => (
              <button
                key={e}
                type="button"
                className="chip"
                aria-pressed={f.errorType === e}
                onClick={() => set({ errorType: f.errorType === e ? "" : e })}
              >
                {e}
              </button>
            ))}
          </div>
        </div>
        <div className="fr top">
          <span>错在哪</span>
          <textarea
            className="input area short"
            aria-label="错在哪"
            value={f.diagnosis}
            onChange={(e) => set({ diagnosis: e.target.value })}
          />
        </div>
        <div className="entry-acts">
          <button
            className="btn txt"
            type="button"
            disabled={!f.stem.trim()}
            onClick={async () => {
              setBusy("diag");
              try {
                const d = await diagnoseMistake({
                  question: [f.stem, f.options].filter(Boolean).join("\n"),
                  learnerAnswer: f.mine,
                  correctAnswer: f.answer,
                  images,
                });
                set({
                  errorType: ERROR_TYPES.includes(d.errorType) ? d.errorType : f.errorType,
                  diagnosis: d.diagnosis || f.diagnosis,
                  answer: f.answer || d.correctAnswer,
                });
              } catch (e) {
                toast((e as Error).message);
              } finally {
                setBusy("");
              }
            }}
          >
            {busy === "diag" ? "正在分析…" : "AI 分析错因"}
          </button>
          <span className="sp" />
          <button
            className="btn pri"
            type="button"
            onClick={async () => {
              if (!f.stem.trim()) return toast("先填题干");
              setBusy("save");
              try {
                await addMistake({
                  subject: f.subject,
                  source: f.source,
                  type: options.length ? "单选" : "解答",
                  stem: f.stem,
                  options,
                  answer: f.answer,
                  learnerAnswer: f.mine,
                  errorType: f.errorType,
                  diagnosis: f.diagnosis,
                  topic: f.topic,
                  images,
                });
                toast("已保存到错题本");
                onSaved();
              } catch (e) {
                toast((e as Error).message);
              } finally {
                setBusy("");
              }
            }}
          >
            {busy === "save" ? "正在保存…" : "保存到错题本"}
          </button>
        </div>
      </div>
    </div>
  );
}
