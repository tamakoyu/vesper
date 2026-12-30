import "../question-card.css";
import { useMutation } from "@tanstack/react-query";
import type { SolutionContent, WidgetView } from "@vesper/agent";
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { startSolution, useQuestion, useSolution } from "../data.ts";
import { prefersReduced, Tabs } from "../motion.tsx";
import { RichText } from "../rich-text.tsx";
import { QuestionBody } from "./question-sheet.tsx";

const PAGES = [
  { id: "question", label: "题目" },
  { id: "answer", label: "答案解析" },
  { id: "annotations", label: "标注" },
] as const;

type Page = (typeof PAGES)[number]["id"];
type QuestionSnapshot = Pick<WidgetView["payload"], "stem" | "options">;
const AnswerAction = createContext<(() => void) | null>(null);

export function ViewAnswerButton() {
  const open = useContext(AnswerAction);
  if (!open) return null;
  return (
    <button className="btn sec sm qc-view-answer" type="button" onClick={open}>
      看答案
    </button>
  );
}

export function QuestionCard({
  questionId,
  snapshot,
  label,
  header,
  onNavigate,
  onClose,
  children,
}: {
  questionId: string | null;
  snapshot?: QuestionSnapshot | undefined;
  label: string;
  header?: ReactNode;
  onNavigate?: (() => void) | undefined;
  onClose?: () => void;
  children: ReactNode;
}) {
  const id = useId();
  const [page, setPage] = useState<Page>("question");
  const [visited, setVisited] = useState(false);
  const [flip, setFlip] = useState<"out" | "in" | null>(null);
  const card = useRef<HTMLDivElement>(null);
  const target = useRef<Page | null>(null);
  const timer = useRef<number>(undefined);
  const focusBeforeFlip = useRef<Element | null>(null);
  const activePage = questionId ? page : "question";
  const front = activePage === "question";
  const showTabs = !!questionId && (visited || !!onClose);
  const panelId = (v: Page) => `${id}-${v}`;
  const tabs = PAGES.map((p) => ({
    id: p.id,
    label: p.label,
    controls: panelId(p.id),
    tabId: `${panelId(p.id)}-tab`,
  }));

  useEffect(() => () => window.clearTimeout(timer.current), []);

  useLayoutEffect(() => {
    const el = card.current;
    const from = focusBeforeFlip.current;
    focusBeforeFlip.current = null;
    if (!el || !from) return;
    const focused = document.activeElement;
    if (focused !== document.body && focused !== from && !el.contains(focused)) return;
    document.getElementById(`${id}-${activePage}-tab`)?.focus({ preventScroll: true });
    const scroller = el.closest<HTMLElement>(".msgs, .branch-scroll, .dlg-panel");
    if (!scroller) return;
    const top = el.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    const inset = scroller.clientTop + 6;
    if (top < scroller.clientTop || top >= scroller.clientTop + scroller.clientHeight - 44)
      scroller.scrollTop += top - inset;
  }, [activePage, id]);

  function select(next: Page) {
    if (target.current) {
      target.current = next;
      return;
    }
    if (next === activePage || !questionId) return;
    onNavigate?.();
    focusBeforeFlip.current = document.activeElement;
    window.clearTimeout(timer.current);
    if ((front || next === "question") && !prefersReduced()) {
      target.current = next;
      setFlip("out");
      // 旧面留到转到侧边，换页的那一帧直接按新内容布局。
      timer.current = window.setTimeout(() => {
        const to = target.current;
        target.current = null;
        if (!to || to === activePage) {
          focusBeforeFlip.current = null;
          setFlip(null);
          return;
        }
        setVisited(true);
        setPage(to);
        setFlip("in");
        timer.current = window.setTimeout(() => setFlip(null), 170);
      }, 130);
    } else {
      setVisited(true);
      setPage(next);
      setFlip(null);
    }
  }

  return (
    <div className="qcard" ref={card}>
      <section className="ctl" aria-label={label} data-flip={flip ?? undefined}>
        {showTabs ? (
          <div className="qc-tabs">
            <Tabs tabs={tabs} value={activePage} onChange={select} label="题目卡" />
            {onClose && (
              <button className="btn txt sm" type="button" onClick={onClose}>
                关闭
              </button>
            )}
          </div>
        ) : (
          header
        )}
        <section
          id={panelId("question")}
          role={showTabs ? "tabpanel" : undefined}
          aria-labelledby={showTabs ? tabs[0]?.tabId : undefined}
          tabIndex={showTabs ? 0 : undefined}
          hidden={!front}
          inert={!front}
        >
          <AnswerAction.Provider value={questionId ? () => select("answer") : null}>
            {children}
          </AnswerAction.Provider>
        </section>
        {showTabs && questionId && (
          <SolutionPages
            key={questionId}
            questionId={questionId}
            snapshot={snapshot}
            page={activePage}
            id={id}
          />
        )}
      </section>
    </div>
  );
}

/** 由题目卡决定何时开始读取。一次挂载只自动发起一次，之后由用户重试或重写。 */
export function useStandardAnswer(questionId: string | null, enabled: boolean) {
  const { data, error, refetch } = useSolution(questionId, enabled);
  const {
    mutate,
    isPending,
    isSuccess,
    variables,
    error: startError,
  } = useMutation({
    mutationFn: async (intent: "auto" | "retry" | "rewrite") => {
      if (questionId) await startSolution(questionId, intent === "rewrite");
    },
  });
  const started = useRef(false);
  useEffect(() => {
    if (!questionId || !enabled || data?.status !== "none" || started.current || error) return;
    started.current = true;
    mutate("auto");
  }, [data?.status, error, mutate, questionId, enabled]);

  const content = data?.content;
  const running = isPending || data?.status === "running";
  const failure = running
    ? undefined
    : (startError?.message ??
      (data?.status === "failed"
        ? data.error || "标准答案生成失败"
        : data?.status === "none" && isSuccess
          ? "标准答案生成已中断"
          : undefined));
  const requestAgain = () => {
    if (!questionId || running) return;
    started.current = true;
    mutate(content ? "rewrite" : "retry");
  };
  const status = (
    <>
      {failure && (
        <p className="err" role="alert">
          {failure}
        </p>
      )}
      {!running && !failure && error && (
        <div className="qc-actions">
          <span className="err" role="alert">
            {error.message}
          </span>
          <button className="btn txt sm" type="button" onClick={() => void refetch()}>
            重试
          </button>
        </div>
      )}
      {running || (!failure && !error && data?.status === "none") ? (
        <WritingSolution />
      ) : !data && !error && !failure ? (
        <p className="faint" role="status">
          正在读取答案
        </p>
      ) : null}
      {(content || failure || (running && variables === "retry")) && (
        <div className="qc-actions">
          {data?.stale && <span>{failure || running ? "题目改过" : "题目改过，"}</span>}
          <button
            className="btn txt sm"
            type="button"
            aria-disabled={running || undefined}
            onClick={requestAgain}
          >
            {failure || !content ? "重试" : data?.stale ? "重写答案" : "重写"}
          </button>
        </div>
      )}
    </>
  );

  return { content, status, failed: !!(failure || error) };
}

function SolutionPages({
  questionId,
  snapshot,
  page,
  id,
}: {
  questionId: string;
  snapshot: QuestionSnapshot | undefined;
  page: Page;
  id: string;
}) {
  const visible = page !== "question";
  const { content, status } = useStandardAnswer(questionId, visible);

  return (
    <>
      <div
        id={`${id}-answer`}
        role="tabpanel"
        aria-labelledby={`${id}-answer-tab`}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: 只有静态内容时也要能用 Tab 进入标签面板。
        tabIndex={0}
        hidden={page !== "answer"}
        inert={page !== "answer"}
      >
        {page === "answer" && (
          <div className="qc-page">
            <AnswerQuestion questionId={questionId} snapshot={snapshot} />
            {content && <StandardAnswer content={content} />}
            {status}
          </div>
        )}
      </div>
      <div
        id={`${id}-annotations`}
        role="tabpanel"
        aria-labelledby={`${id}-annotations-tab`}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: 只有静态内容时也要能用 Tab 进入标签面板。
        tabIndex={0}
        hidden={page !== "annotations"}
        inert={page !== "annotations"}
      >
        {page === "annotations" && (
          <div className="qc-page">
            {content && <Annotations content={content} />}
            {status}
          </div>
        )}
      </div>
    </>
  );
}

function AnswerQuestion({
  questionId,
  snapshot,
}: {
  questionId: string;
  snapshot: QuestionSnapshot | undefined;
}) {
  const { data, error, refetch } = useQuestion(questionId);
  return (
    <div className="sol-q">
      {data ? (
        <QuestionBody
          q={snapshot ? { ...data, stem: snapshot.stem, options: snapshot.options ?? null } : data}
          expandMaterial
        />
      ) : error ? (
        <div className="qc-actions">
          <span className="err" role="alert">
            {error.message}
          </span>
          <button className="btn txt sm" type="button" onClick={() => void refetch()}>
            重试
          </button>
        </div>
      ) : (
        <p className="faint" role="status">
          正在读取题目
        </p>
      )}
    </div>
  );
}

function WritingSolution() {
  return (
    <div className="sol-wait" role="status">
      <svg viewBox="0 0 16 16" aria-hidden="true">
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
      正在写标准答案
    </div>
  );
}

export function StandardAnswer({
  content,
  showAnswer = true,
}: {
  content: SolutionContent;
  showAnswer?: boolean;
}) {
  return (
    <>
      {(showAnswer || content.doubt) && (
        <dl className="sol-ans">
          {showAnswer && (
            <>
              <dt>答案</dt>
              <dd>
                <RichText text={content.answer} />
              </dd>
            </>
          )}
          {content.doubt && (
            <>
              <dt className="sol-doubt">存疑</dt>
              <dd className="sol-doubt">
                <RichText text={content.doubt} />
              </dd>
            </>
          )}
        </dl>
      )}
      {content.parts.map((part, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: 生成结果整份替换，小问名称允许重复。
        <div key={i}>
          {part.name && <RichText className="sol-part" text={part.name} />}
          {/* biome-ignore lint/a11y/noRedundantRoles: Safari 会把隐藏默认序号的列表读成普通段落。 */}
          <ol className="sol-steps" role="list">
            {part.steps.map((step, j) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: 生成结果整份替换，步骤标题允许重复。
              <li key={j}>
                <div>
                  <RichText className="sol-step-title" text={step.title} />
                  <RichText text={step.body} />
                  {step.note && (
                    <div className="sol-note">
                      <b>关键</b>
                      <RichText text={step.note} />
                    </div>
                  )}
                </div>
              </li>
            ))}
          </ol>
        </div>
      ))}
    </>
  );
}

function Annotations({ content }: { content: SolutionContent }) {
  return (
    <div className="qc-annotations">
      <section>
        <h4>考法</h4>
        <RichText className="qc-pattern" text={content.pattern.name} />
        <RichText text={content.pattern.how} />
        <div className="qc-signal">
          <b>怎么认出来</b>
          <RichText text={content.pattern.signal} />
        </div>
      </section>
      <section>
        <h4>知识点</h4>
        <dl>
          {content.points.map((point, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: 生成结果整份替换，知识点名称允许重复。
            <div key={i}>
              <dt>
                <RichText text={point.name} />
                {point.where && <RichText className="qc-where" text={point.where} />}
              </dt>
              <dd>
                <RichText text={point.use} />
              </dd>
            </div>
          ))}
        </dl>
      </section>
      <section>
        <h4>技巧</h4>
        <ol>
          {content.tips.map((tip, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: 生成结果整份替换，技巧文本允许重复。
            <li key={i}>
              <RichText text={tip} />
            </li>
          ))}
        </ol>
      </section>
    </div>
  );
}
