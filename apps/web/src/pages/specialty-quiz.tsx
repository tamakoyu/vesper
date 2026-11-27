import type {
  SpecialtyAnswer,
  SpecialtyPrompt,
  SpecialtyRun,
  SpecialtyVerdict,
} from "@vesper/agent";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { api } from "../api.ts";
import { fileUrl } from "../images.ts";
import { openImages } from "../lightbox.tsx";
import { toast } from "../motion.tsx";
import { queryClient } from "../queries.ts";
import { InlineRich, RichText } from "../rich-text.tsx";

type Kind = "calculation" | "contrast";

export const startQuiz = (kind: Kind, groupId: string, moduleName?: string, retryIds?: string[]) =>
  api<SpecialtyRun>(`/api/specialty/${kind}/start`, {
    method: "POST",
    body: { groupId, moduleName, retryIds },
  });

interface Reply extends SpecialtyVerdict {
  question: SpecialtyPrompt;
  given: string;
  durationMs: number;
}
export interface QuizResult {
  answers: Reply[];
  elapsedSec: number;
  timedOut: boolean;
}

export const timeText = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

function previewOf(value: string) {
  const fraction = /^([+-]?\d+)\s*\/\s*([+-]?\d+)$/.exec(value);
  if (fraction) return `\\frac{${fraction[1]}}{${fraction[2]}}`;
  return value.replace(/\^\(([+-]?[\w/]+)\)/g, "^{$1}");
}

function mathAnswer(value: string) {
  if (value.includes("$") || !/[\\/^]/.test(value)) return value;
  return `$${previewOf(value)}$`;
}

function QuizPrompt({ q, calc }: { q: SpecialtyPrompt; calc: boolean }) {
  const images = q.figures.map((f) => ({ path: f.path, mime: "image/jpeg" }));
  return (
    <>
      {q.material && <RichText text={q.material} className="material-body" />}
      <RichText className="stem" text={q.stem} />
      {images.length > 0 && (
        <div className="figs">
          {images.map((image, i) => (
            <button
              className="fig"
              key={image.path}
              type="button"
              onClick={() => openImages(images, i)}
            >
              <img src={fileUrl(image.path)} alt={`题图 ${i + 1}`} />
            </button>
          ))}
        </div>
      )}
      {calc && q.options?.length ? (
        <div className="opts-s">
          {q.options.map((option) => (
            <InlineRich key={option.key} text={option.text} />
          ))}
        </div>
      ) : null}
    </>
  );
}

export function SpecialtyQuiz({
  kind,
  run,
  onFinish,
}: {
  kind: Kind;
  run: SpecialtyRun;
  onFinish: (result: QuizResult) => void;
}) {
  const calc = kind === "calculation";
  const [started] = useState(() => Date.now());
  const [questionAt, setQuestionAt] = useState(started);
  const [now, setNow] = useState(started);
  const [index, setIndex] = useState(0);
  const [answers, setAnswers] = useState<Reply[]>([]);
  const [value, setValue] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [withdrawn, setWithdrawn] = useState<Set<string>>(() => new Set());
  const submitting = useRef(false);
  const attempt = useRef<SpecialtyAnswer | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const optionGroup = useRef<HTMLDivElement>(null);
  const ended = useRef(false);
  const nextRef = useRef<HTMLButtonElement>(null);
  const question = run.questions[index];
  const reply = answers[index];
  const deadline = run.limitSec === null ? null : started + run.limitSec * 1000;
  const remaining = deadline === null ? null : Math.max(0, Math.ceil((deadline - now) / 1000));
  const stepRef = useRef<() => void>(() => {});
  const finishRef = useRef<(timedOut: boolean) => void>(() => {});
  stepRef.current = () => {
    if (index + 1 === run.questions.length) {
      finishRef.current(false);
      return;
    }
    attempt.current = null;
    setIndex(index + 1);
    setQuestionAt(Date.now());
    setValue("");
    setError("");
  };
  finishRef.current = (timedOut) => {
    if (ended.current) return;
    ended.current = true;
    const elapsedSec = Math.floor((Date.now() - started) / 1000);
    onFinish({ answers, elapsedSec: Math.min(elapsedSec, run.limitSec ?? elapsedSec), timedOut });
  };

  useEffect(() => {
    if (deadline === null) return;
    const timer = setInterval(() => setNow(Date.now()), 200);
    return () => clearInterval(timer);
  }, [deadline]);
  useEffect(() => {
    if (remaining === 0 && !pending && !error) finishRef.current(true);
  }, [remaining, pending, error]);
  useEffect(() => {
    if (calc && reply?.correct) {
      const timer = setTimeout(() => stepRef.current(), 650);
      return () => clearTimeout(timer);
    }
  }, [calc, reply]);
  useEffect(() => {
    if (reply) nextRef.current?.focus();
    else if (calc) input.current?.focus();
    else optionGroup.current?.querySelector("button")?.focus();
  }, [reply, calc]);

  async function grade(raw: string) {
    if (submitting.current || reply || !question || !raw.trim() || ended.current) return;
    const submittedAt = Date.now();
    if (deadline !== null && submittedAt >= deadline && !attempt.current) {
      finishRef.current(true);
      return;
    }
    const submission = attempt.current ?? {
      attemptId: crypto.randomUUID(),
      runId: run.runId,
      groupId: question.groupId,
      questionId: question.id,
      answer: raw.trim(),
      durationMs: Math.min(3600_000, Math.max(0, submittedAt - questionAt)),
    };
    attempt.current = submission;
    setValue(submission.answer);
    submitting.current = true;
    setPending(true);
    setError("");
    try {
      const verdict = await api<SpecialtyVerdict>(`/api/specialty/${kind}/answer`, {
        method: "POST",
        body: submission,
      });
      setAnswers((items) => [
        ...items,
        {
          ...verdict,
          question,
          given: submission.answer,
          durationMs: submission.durationMs,
        },
      ]);
    } catch (error) {
      setError((error as Error).message);
    } finally {
      submitting.current = false;
      setPending(false);
    }
  }

  async function undo(eventId: string) {
    try {
      await api(`/api/specialty/mistakes/${eventId}`, { method: "DELETE" });
      setWithdrawn((ids) => new Set([...ids, eventId]));
      void queryClient.invalidateQueries({ queryKey: ["mistakes"] });
    } catch (error) {
      toast((error as Error).message);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    void grade(value);
  }

  if (!question) return null;
  return (
    <section className="sp-quiz" aria-label={calc ? "计算练习" : "辨析自测"}>
      <div className="sp-tools">
        <span className="n muted">
          第 {index + 1} / {run.questions.length} 题
        </span>
        <span className="sp" />
        {remaining !== null && (
          <span
            className={`n sp-time${remaining <= 60 ? " ending" : ""}`}
            role="timer"
            aria-label="剩余时间"
          >
            {timeText(remaining)}
          </span>
        )}
        {calc && (
          <button
            className="btn txt sm"
            type="button"
            disabled={pending}
            onClick={() => finishRef.current(false)}
          >
            交卷
          </button>
        )}
      </div>
      <QuizPrompt q={question} calc={calc} />
      {calc ? (
        <form className="fillin" onSubmit={submit} aria-busy={pending}>
          <div className="sp-answer">
            <input
              className="input"
              ref={input}
              value={value}
              aria-label="计算答案"
              autoComplete="off"
              maxLength={400}
              readOnly={!!reply || !!attempt.current}
              onChange={(e) => setValue(e.target.value)}
            />
            <button
              className="btn txt sm"
              type="submit"
              aria-label="提交答案"
              disabled={!!reply || pending || !value.trim()}
            >
              ↵
            </button>
          </div>
          {/[\^/]/.test(value) && (
            <div className="pv-s">
              <InlineRich text={mathAnswer(value)} />
            </div>
          )}
        </form>
      ) : (
        <div className="opts" ref={optionGroup} aria-busy={pending}>
          {question.options?.map((option) => (
            <button
              type="button"
              key={option.key}
              className="opt"
              aria-pressed={value === option.key}
              aria-disabled={pending || !!reply || (!!attempt.current && option.key !== value)}
              onClick={() => {
                if (!attempt.current || option.key === value) void grade(option.key);
              }}
            >
              <span className="l">{option.key}</span>
              <InlineRich text={option.text} />
              <span className="r">
                {reply?.expected === option.key ? "✓" : reply?.given === option.key ? "✗" : ""}
              </span>
            </button>
          ))}
        </div>
      )}
      {pending && (
        <p className="small muted" role="status">
          正在记录…
        </p>
      )}
      {error && (
        <div className="sp-tools" role="alert">
          <span>{error}</span>
          <button className="btn sec sm" type="button" onClick={() => void grade(value)}>
            重试提交
          </button>
          {calc && remaining === 0 && (
            <button className="btn txt sm" type="button" onClick={() => finishRef.current(true)}>
              结束练习
            </button>
          )}
        </div>
      )}
      {reply && (
        <div className="sp-feedback" aria-live="polite">
          <div className="sp-tools">
            <b className={`mk ${reply.correct ? "ok" : "bad"}`}>
              {reply.correct ? "✓ 答对" : "✗ 答错"}
            </b>
            {!reply.correct && (
              <span>
                答案 <InlineRich text={calc ? mathAnswer(reply.expected) : reply.expected} />
              </span>
            )}
            {reply.mistake && (
              <span className="muted small">
                {withdrawn.has(reply.eventId) ? "已撤销" : "已记入错题本"}
              </span>
            )}
            {reply.undoable && !withdrawn.has(reply.eventId) && (
              <button className="btn txt sm" type="button" onClick={() => void undo(reply.eventId)}>
                撤销
              </button>
            )}
            <span className="sp" />
            {(!calc || !reply.correct) && (
              <button
                className="btn sec sm"
                ref={nextRef}
                type="button"
                onClick={() => stepRef.current()}
              >
                {index + 1 === run.questions.length ? "查看结果" : "下一题"}
              </button>
            )}
          </div>
          {(!calc || !reply.correct) && reply.analysis && <RichText text={reply.analysis} />}
        </div>
      )}
    </section>
  );
}

export function CalculationResults({
  result,
  onClose,
  onRetry,
  busy,
}: {
  result: QuizResult;
  onClose: () => void;
  onRetry: (ids: string[]) => void;
  busy: boolean;
}) {
  const { answers, elapsedSec, timedOut } = result;
  const misses = answers.filter((a) => !a.correct);
  const right = answers.length - misses.length;
  const avg = answers.length
    ? Math.round(answers.reduce((s, a) => s + a.durationMs, 0) / answers.length / 1000)
    : 0;
  return (
    <section aria-label="计算成绩单" className="sp-score">
      <div className="sp-tools">
        <h2>计算成绩单</h2>
        <span className="sp" />
        <button className="btn txt sm" type="button" onClick={onClose}>
          返回计算专项
        </button>
      </div>
      <div className="sp-stats">
        <span>
          <b>
            {right} / {answers.length}
          </b>
          答对 / 已答
        </span>
        <span>
          <b>{timeText(elapsedSec)}</b>
          {timedOut ? "时间到" : "用时"}
        </span>
        <span>
          <b>{answers.length ? `${avg} 秒` : "—"}</b>平均每题
        </span>
      </div>
      {answers.map((a, i) => (
        <details className="ans" key={a.eventId}>
          <summary>
            第 {i + 1} 题 · {a.correct ? "✓ 做对" : "✗ 做错"} · {Math.round(a.durationMs / 1000)} 秒
          </summary>
          <div className="body">
            <RichText text={a.question.stem} />
            <p>
              你的答案 <InlineRich text={mathAnswer(a.given)} /> · 参考答案{" "}
              <InlineRich text={mathAnswer(a.expected)} />
            </p>
            <RichText text={a.analysis} />
          </div>
        </details>
      ))}
      {misses.length > 0 && (
        <button
          className="btn pri"
          type="button"
          disabled={busy}
          onClick={() => onRetry(misses.map((a) => a.question.id))}
        >
          {busy ? "正在组题…" : "错的再做"}
        </button>
      )}
    </section>
  );
}
