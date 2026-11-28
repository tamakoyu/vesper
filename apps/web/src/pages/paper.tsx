import {
  createContext,
  type ReactNode,
  useContext,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { fileUrl } from "../images.ts";
import type { Stroke } from "../ink.ts";
import { Toasts } from "../motion.tsx";
import { PAPER_HEIGHT, PAPER_WIDTH } from "../paper-geometry.ts";
import { InlineRich, RichText } from "../rich-text.tsx";
import { PaperCanvas, type PaperTool } from "./paper-canvas.tsx";

const EMPTY_INK: Stroke[] = [];

export const SuspendPaper = createContext(false);

export const paperSize = { width: PAPER_WIDTH, height: PAPER_HEIGHT };

interface PaperQuestion {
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

interface History {
  past: Stroke[][];
  future: Stroke[][];
}

interface ToolSelection {
  tool: PaperTool;
  pen: Exclude<PaperTool, "eraser">;
}

export function togglePaperEraser({ tool, pen }: ToolSelection): ToolSelection {
  return { tool: tool === "eraser" ? pen : "eraser", pen };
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
    if (suspended) return;
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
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
  choice?: { value: string; onChange: (value: string) => void } | undefined;
  actions: ReactNode;
  busy?: boolean;
  error?: string | undefined;
  session?: boolean;
}) {
  const [tools, setTools] = useState<ToolSelection>({ tool: "pen", pen: "pen" });
  const [grid, setGrid] = useState(false);
  const gridId = useId();
  const gridToggle = useRef<HTMLButtonElement>(null);
  const gridRef = useRef<HTMLFieldSetElement>(null);
  const histories = useRef(new Map<string, History>());
  const history = histories.current.get(question.id);
  const currentInk = strokes ?? EMPTY_INK;
  const previous =
    navigation?.answered.findLastIndex(
      (_, i) => i < navigation.current && !navigation.blocked?.[i],
    ) ?? -1;
  const next =
    navigation?.answered.findIndex((_, i) => i > navigation.current && !navigation.blocked?.[i]) ??
    -1;

  function commit(next: Stroke[]) {
    const old = history?.past ?? [];
    histories.current.set(question.id, { past: [...old, currentInk], future: [] });
    onInk(next);
  }

  function undo() {
    const past = history?.past ?? [];
    const target = past.at(-1) ?? currentInk.slice(0, -1);
    histories.current.set(question.id, {
      past: past.slice(0, -1),
      future: [...(history?.future ?? []), currentInk],
    });
    onInk(target);
  }

  function redo() {
    if (!history) return;
    const target = history.future.at(-1);
    if (!target) return;
    histories.current.set(question.id, {
      past: [...history.past, currentInk],
      future: history.future.slice(0, -1),
    });
    onInk(target);
  }

  function closeGrid() {
    setGrid(false);
    gridToggle.current?.focus();
  }

  function go(index: number) {
    if (busy || !navigation || index < 0 || navigation.blocked?.[index]) return;
    if (grid) closeGrid();
    navigation.select(index);
  }

  useLayoutEffect(() => {
    if (grid) gridRef.current?.querySelector<HTMLButtonElement>('[aria-current="step"]')?.focus();
  }, [grid]);

  return (
    <PaperFrame
      title={title}
      onEscape={() => {
        if (grid) closeGrid();
        else if (!busy) onExit();
      }}
    >
      <PaperCanvas
        key={question.id}
        strokes={currentInk}
        tool={tools.tool}
        onChange={commit}
        onInteract={() => {
          if (grid) closeGrid();
        }}
        busy={busy}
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
            <RichText text={question.stem} />
          </div>
          {question.figures.map((path, i) => (
            <img className="paper-figure" key={path} src={fileUrl(path)} alt={`插图 ${i + 1}`} />
          ))}
          {!!question.options?.length && (
            <div className="paper-options">
              {question.options.map(({ key, text }) => (
                <div key={key}>
                  <b className="n">{key}</b>
                  <InlineRich text={text} />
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
        <fieldset className="paper-tools" aria-label="手写工具">
          <button
            className="paper-tool"
            type="button"
            title="黑笔"
            aria-label="黑笔"
            aria-pressed={tools.tool === "pen"}
            disabled={busy}
            onClick={() => setTools({ tool: "pen", pen: "pen" })}
          >
            <Glyph name="pen" />
          </button>
          <button
            className="paper-tool red"
            type="button"
            title="红笔"
            aria-label="红笔"
            aria-pressed={tools.tool === "red"}
            disabled={busy}
            onClick={() => setTools({ tool: "red", pen: "red" })}
          >
            <Glyph name="pen" />
          </button>
          <button
            className="paper-tool"
            type="button"
            title="橡皮"
            aria-label="橡皮"
            aria-pressed={tools.tool === "eraser"}
            disabled={busy}
            onClick={() => setTools(togglePaperEraser)}
          >
            <Glyph name="eraser" />
          </button>
          <span className="paper-separator" aria-hidden="true" />
          <button
            className="paper-tool"
            type="button"
            title="撤销"
            aria-label="撤销"
            disabled={busy || (!history?.past.length && !currentInk.length)}
            onClick={undo}
          >
            <Glyph name="undo" />
          </button>
          <button
            className="paper-tool"
            type="button"
            title="重做"
            aria-label="重做"
            disabled={busy || !history?.future.length}
            onClick={redo}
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
