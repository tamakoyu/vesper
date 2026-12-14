import {
  createContext,
  type ReactNode,
  useContext,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useQuestion } from "../data.ts";
import { fileUrl } from "../images.ts";
import { PEN_WIDTHS, type PenWidth, type Stroke } from "../ink.ts";
import { Toasts } from "../motion.tsx";
import { PAPER_HEIGHT } from "../paper-geometry.ts";
import { type PaperHistory, recordPaperInk, stepPaperInk } from "../paper-ink.ts";
import { InlineRich, RichText } from "../rich-text.tsx";
import { type PaperBrush, PaperCanvas, type PaperTool } from "./paper-canvas.tsx";

const EMPTY_INK: Stroke[] = [];

export const SuspendPaper = createContext(false);

export { paperSize } from "../paper-geometry.ts";

interface PaperQuestion {
  questionId?: string | null | undefined;
  id: string;
  stem: string;
  figures: string[];
  options?: { key: string; text: string }[] | null | undefined;
  type?: string | undefined;
  score?: number | null | undefined;
  source?: string | null | undefined;
  material?: string | undefined;
}

interface PaperNavigation {
  current: number;
  answered: boolean[];
  blocked?: boolean[];
  select: (index: number) => void;
}

type PaperPen = Exclude<PaperTool, "eraser">;
interface ToolSelection {
  tool: PaperTool;
  pen: PaperPen;
}

export function togglePaperEraser({ tool, pen }: ToolSelection): ToolSelection {
  return { tool: tool === "eraser" ? pen : "eraser", pen };
}

const toolLabels = { pen: "黑笔", red: "红笔", eraser: "橡皮" } as const;
const brushTools = ["pen", "red", "eraser"] as const;
const penLabels = ["细", "中", "粗"];
const eraserSizes = [
  { label: "小", radius: 8 },
  { label: "中", radius: 14 },
  { label: "大", radius: 24 },
] as const;

function readPenWidth(pen: PaperPen): PenWidth {
  try {
    const saved = Number(localStorage.getItem(`vesper-paper-width-${pen}`));
    return PEN_WIDTHS.find((width) => width === saved) ?? 1;
  } catch {
    return 1;
  }
}

export function togglePaperChoice(value: string, key: string, multiple: boolean) {
  const selected = value.includes(key);
  if (!multiple) return selected ? "" : key;
  return [...(selected ? value.replace(key, "") : value + key)].sort().join("");
}

const glyphs = {
  exit: "M6 6l12 12M18 6 6 18",
  pen: "M4 20l1.2-5.2L16 4l4 4L9.2 18.8 4 20ZM13.8 6.2l4 4",
  eraser:
    "M4 13 13 4a2 2 0 0 1 2.8 0l4.2 4.2a2 2 0 0 1 0 2.8l-9 9H9l-5-5a1.4 1.4 0 0 1 0-2ZM8 9l8 8M11 20h9",
  undo: "M9 6l-4 4 4 4M5 10h9a5 5 0 0 1 0 10h-2",
  redo: "M15 6l4 4-4 4M19 10h-9a5 5 0 0 0 0 10h2",
  prev: "M14 6l-6 6 6 6",
  next: "M10 6l6 6-6 6",
};

function Glyph({ name }: { name: keyof typeof glyphs }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path
        d={glyphs[name]}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function PaperFrame({
  title,
  children,
  onEscape,
}: {
  title: string;
  children: ReactNode;
  onEscape: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const suspended = useContext(SuspendPaper);
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog || suspended) return;
    const listeners = new AbortController();
    const capture = { capture: true, signal: listeners.signal };
    const preventDefault = (event: Event) => event.preventDefault();
    const allowField = (event: Event) => {
      const node = event.target;
      const element =
        node instanceof Element ? node : node instanceof Node ? node.parentElement : null;
      if (!element?.closest("[data-typo-field]")) event.preventDefault();
    };
    dialog.addEventListener("selectstart", allowField, capture);
    dialog.addEventListener("contextmenu", allowField, capture);
    dialog.addEventListener("dragstart", preventDefault, capture);
    dialog.addEventListener(
      "pointerdown",
      (event) => {
        if (event.pointerType === "pen") event.preventDefault();
      },
      capture,
    );
    dialog.addEventListener(
      "touchstart",
      (event) => {
        // Safari 取消触摸事件时也可能取消按钮的原生 click。按钮由 CSS 和 pointerdown 防护。
        if (
          event.target instanceof Element &&
          event.target.closest("button, a[href], .quiz-confidence")
        )
          return;
        for (const touch of Array.from(event.changedTouches) as (Touch & {
          touchType?: string;
        })[]) {
          if (touch.touchType === "stylus") {
            event.preventDefault();
            break;
          }
        }
      },
      { ...capture, passive: false },
    );
    dialog.showModal();
    return () => {
      listeners.abort();
      dialog.close();
    };
  }, [suspended]);
  return (
    <dialog
      className="paper-frame"
      aria-label={title}
      ref={ref}
      onCancel={(e) => {
        e.preventDefault();
        onEscape();
      }}
    >
      {children}
      {!suspended && <Toasts />}
    </dialog>
  );
}

function ExitButton({ onExit, disabled }: { onExit: () => void; disabled?: boolean }) {
  return (
    <button
      className="paper-chip"
      type="button"
      aria-label="退出"
      title="退出"
      disabled={disabled}
      onClick={onExit}
    >
      <Glyph name="exit" />
    </button>
  );
}

export function PaperStatus({
  title,
  onExit,
  error,
  onRetry,
  children,
}: {
  title: string;
  onExit: () => void;
  error?: string | undefined;
  onRetry?: (() => void) | undefined;
  children?: ReactNode;
}) {
  return (
    <PaperFrame title={title} onEscape={onExit}>
      <div className="paper-top-left">
        <ExitButton onExit={onExit} />
      </div>
      {error ? (
        <div className="paper-state" role="alert">
          <p className="err">{error}</p>
          {onRetry && (
            <button className="btn sec" type="button" onClick={onRetry}>
              重试
            </button>
          )}
        </div>
      ) : (
        (children ?? (
          <div className="paper-state" role="status" aria-label="正在读题">
            <div className="paper-loading" />
          </div>
        ))
      )}
    </PaperFrame>
  );
}

export function Paper({
  title,
  question,
  strokes,
  onInk,
  onExit,
  navigation,
  choice,
  confidence,
  actions,
  busy = false,
  error,
  session = false,
}: {
  title: string;
  question: PaperQuestion;
  strokes: Stroke[] | undefined;
  onInk: (next: Stroke[]) => void;
  onExit: () => void;
  navigation?: PaperNavigation;
  confidence?: ReactNode;
  choice?: { value: string; onChange: (value: string) => void } | undefined;
  actions: ReactNode;
  busy?: boolean;
  error?: string | undefined;
  session?: boolean;
}) {
  const [{ tool }, setTools] = useState<ToolSelection>({ tool: "pen", pen: "pen" });
  const { data: currentQuestion } = useQuestion(session ? (question.questionId ?? null) : null);
  const [options, setOptions] = useState<PaperTool | null>(null);
  const [penWidths, setPenWidths] = useState(() => ({
    pen: readPenWidth("pen"),
    red: readPenWidth("red"),
  }));
  const [eraserRadius, setEraserRadius] = useState<number>(eraserSizes[1].radius);
  const [whole, setWhole] = useState(false);
  const optionsId = useId();
  const optionsRef = useRef<HTMLFieldSetElement>(null);
  const toolRef = useRef<HTMLFieldSetElement>(null);
  const brush: PaperBrush =
    tool === "eraser"
      ? { tool, radius: eraserRadius, whole }
      : {
          tool,
          width: penWidths[tool],
        };
  const [grid, setGrid] = useState(false);
  const gridId = useId();
  const gridToggle = useRef<HTMLButtonElement>(null);
  const gridRef = useRef<HTMLFieldSetElement>(null);
  const histories = useRef(new Map<string, PaperHistory>());
  const history = histories.current.get(question.id);
  const currentInk = strokes ?? EMPTY_INK;
  const previous =
    navigation?.answered.findLastIndex(
      (_, i) => i < navigation.current && !navigation.blocked?.[i],
    ) ?? -1;
  const next =
    navigation?.answered.findIndex((_, i) => i > navigation.current && !navigation.blocked?.[i]) ??
    -1;

  function commit(next: Stroke[], before: Stroke[]) {
    histories.current.set(question.id, recordPaperInk(histories.current.get(question.id), before));
    onInk(next);
  }

  function travel(direction: "undo" | "redo") {
    const next = stepPaperInk(history, currentInk, direction);
    if (!next) return;
    histories.current.set(question.id, next.history);
    onInk(next.strokes);
  }

  function closeOptions() {
    setOptions(null);
    toolRef.current?.querySelector<HTMLButtonElement>(`[data-brush="${options}"]`)?.focus();
  }

  function pickWidth(pen: PaperPen, width: PenWidth) {
    setPenWidths((current) => ({ ...current, [pen]: width }));
    try {
      localStorage.setItem(`vesper-paper-width-${pen}`, String(width));
    } catch {}
    closeOptions();
  }

  function closeGrid() {
    setGrid(false);
    gridToggle.current?.focus();
  }

  function go(index: number) {
    if (busy || !navigation || index < 0 || navigation.blocked?.[index]) return;
    if (grid) closeGrid();
    setOptions(null);
    navigation.select(index);
  }

  useLayoutEffect(() => {
    if (grid) gridRef.current?.querySelector<HTMLButtonElement>('[aria-current="step"]')?.focus();
  }, [grid]);

  useLayoutEffect(() => {
    if (!options) return;
    const panel = optionsRef.current;
    const dialog = panel?.closest("dialog");
    const trigger = toolRef.current?.querySelector(`[data-brush="${options}"]`);
    panel?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus();
    function closeOutside(e: PointerEvent) {
      if (!(e.target instanceof Node) || panel?.contains(e.target) || trigger?.contains(e.target))
        return;
      setOptions(null);
    }
    dialog?.addEventListener("pointerdown", closeOutside, true);
    return () => dialog?.removeEventListener("pointerdown", closeOutside, true);
  }, [options]);

  return (
    <PaperFrame
      title={title}
      onEscape={() => {
        if (options) closeOptions();
        else if (grid) closeGrid();
        else if (!busy) onExit();
      }}
    >
      <PaperCanvas
        key={question.id}
        strokes={currentInk}
        brush={brush}
        onChange={commit}
        onInteract={() => {
          if (grid) closeGrid();
        }}
        busy={busy}
        session={session}
      >
        <PaperPrint>
          {(navigation || question.type || question.source) && (
            <div className="paper-question-head">
              {navigation && <b className="n">{navigation.current + 1}</b>}
              {question.type && (
                <span>
                  {question.type}
                  {question.score ? ` · ${question.score} 分` : ""}
                </span>
              )}
              {question.source && (
                <span className="faint">
                  {session ? `来源 · ${question.source}` : question.source}
                </span>
              )}
            </div>
          )}
          {question.material && (
            <div className="paper-material">
              <RichText text={question.material} />
            </div>
          )}
          <div className="stem">
            <RichText
              questionId={question.questionId}
              field="stem"
              text={currentQuestion?.stem ?? question.stem}
            />
          </div>
          {question.figures.map((path, i) => (
            <img
              className="paper-figure"
              key={path}
              src={fileUrl(path)}
              alt={`插图 ${i + 1}`}
              draggable={false}
            />
          ))}
          {!!question.options?.length && (
            <div className="paper-options">
              {(currentQuestion?.options ?? question.options).map(({ key, text }) => (
                <div key={key}>
                  <b className="n">{key}</b>
                  <InlineRich
                    questionId={question.questionId}
                    field={`options.${key}`}
                    text={text}
                  />
                </div>
              ))}
            </div>
          )}
        </PaperPrint>
      </PaperCanvas>
      <div className="paper-top-left">
        <ExitButton onExit={onExit} disabled={busy} />
        {navigation && (
          <button
            className="paper-chip n"
            type="button"
            ref={gridToggle}
            aria-expanded={grid}
            aria-controls={grid ? gridId : undefined}
            disabled={busy}
            onClick={() => setGrid((open) => !open)}
          >
            {navigation.current + 1} / {navigation.answered.length}
          </button>
        )}
      </div>
      <div className="paper-top-right">{actions}</div>
      {grid && navigation && (
        <fieldset className="paper-grid" aria-label="题号" id={gridId} ref={gridRef}>
          {navigation.answered.map((done, i) => (
            <button
              // biome-ignore lint/suspicious/noArrayIndexKey: 题号是格子本身的标识
              key={i}
              className={done ? "done n" : "n"}
              type="button"
              aria-current={i === navigation.current ? "step" : undefined}
              aria-label={`第 ${i + 1} 题${done ? "，已作答" : ""}`}
              disabled={busy || navigation.blocked?.[i]}
              onClick={() => go(i)}
            >
              {i + 1}
            </button>
          ))}
        </fieldset>
      )}
      {error && (
        <div className="paper-alert err" role="alert">
          {error}
        </div>
      )}
      <div
        className="paper-dock"
        data-many-choices={!!choice && (question.options?.length ?? 0) > 4}
      >
        {confidence}
        {choice && (
          <fieldset className="paper-letters" aria-label="选择答案">
            {question.options?.map(({ key }) => (
              <button
                className="paper-tool n"
                key={key}
                type="button"
                aria-pressed={choice.value.includes(key)}
                disabled={busy}
                onClick={() =>
                  choice.onChange(togglePaperChoice(choice.value, key, question.type === "多选"))
                }
              >
                {key}
              </button>
            ))}
          </fieldset>
        )}
        <fieldset className="paper-tools" aria-label="手写工具" ref={toolRef}>
          {brushTools.map((key) => (
            <button
              key={key}
              className={key === "red" ? "paper-tool red" : "paper-tool"}
              type="button"
              title={toolLabels[key]}
              aria-label={toolLabels[key]}
              aria-pressed={tool === key}
              aria-expanded={options === key}
              aria-controls={options === key ? optionsId : undefined}
              data-brush={key}
              disabled={busy}
              onClick={() => {
                setOptions(tool === key && options !== key ? key : null);
                if (tool !== key)
                  setTools(key === "eraser" ? togglePaperEraser : { tool: key, pen: key });
              }}
            >
              <Glyph name={key === "eraser" ? "eraser" : "pen"} />
            </button>
          ))}
          <span className="paper-separator" aria-hidden="true" />
          <button
            className="paper-tool"
            type="button"
            title="撤销"
            aria-label="撤销"
            disabled={busy || (!history?.past.length && !currentInk.length)}
            onClick={() => travel("undo")}
          >
            <Glyph name="undo" />
          </button>
          <button
            className="paper-tool"
            type="button"
            title="重做"
            aria-label="重做"
            disabled={busy || !history?.future.length}
            onClick={() => travel("redo")}
          >
            <Glyph name="redo" />
          </button>
          {navigation && (
            <>
              <span className="paper-separator" aria-hidden="true" />
              <button
                className="paper-tool"
                type="button"
                title="上一题"
                aria-label="上一题"
                disabled={busy || previous < 0}
                onClick={() => go(previous)}
              >
                <Glyph name="prev" />
              </button>
              <button
                className="paper-tool"
                type="button"
                title="下一题"
                aria-label="下一题"
                disabled={busy || next < 0}
                onClick={() => go(next)}
              >
                <Glyph name="next" />
              </button>
            </>
          )}
          {options && (
            <fieldset
              className="paper-tool-options"
              aria-label={options === "eraser" ? "橡皮大小" : `${toolLabels[options]}粗细`}
              id={optionsId}
              ref={optionsRef}
              disabled={busy}
            >
              {options === "eraser" ? (
                <>
                  {eraserSizes.map(({ label, radius }) => (
                    <button
                      key={radius}
                      className="paper-tool"
                      type="button"
                      aria-pressed={!whole && eraserRadius === radius}
                      onClick={() => {
                        setEraserRadius(radius);
                        setWhole(false);
                        closeOptions();
                      }}
                    >
                      {label}
                    </button>
                  ))}
                  <button
                    className="paper-tool"
                    type="button"
                    aria-pressed={whole}
                    onClick={() => {
                      setWhole(true);
                      closeOptions();
                    }}
                  >
                    整笔擦
                  </button>
                </>
              ) : (
                PEN_WIDTHS.map((width, index) => (
                  <button
                    key={width}
                    className="paper-tool"
                    type="button"
                    aria-pressed={penWidths[options] === width}
                    onClick={() => pickWidth(options, width)}
                  >
                    {penLabels[index]}
                  </button>
                ))
              )}
            </fieldset>
          )}
        </fieldset>
      </div>
    </PaperFrame>
  );
}

function PaperPrint({ children }: { children: ReactNode }) {
  const print = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const el = print.current;
    if (!el) return;
    const fit = () => {
      const maxHeight = PAPER_HEIGHT - el.offsetTop - 96;
      const scale = Math.min(1, maxHeight / el.offsetHeight);
      el.style.scale = scale === 1 ? "" : String(scale);
    };
    const observer = new ResizeObserver(fit);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return (
    <section className="paper-print" aria-label="题目" ref={print}>
      {children}
    </section>
  );
}
