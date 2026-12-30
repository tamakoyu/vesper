import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useQuestion } from "../data.ts";
import { fileUrl } from "../images.ts";
import { type Stroke, shift } from "../ink.ts";
import { Toasts } from "../motion.tsx";
import { type PaperHistory, recordPaperInk, stepPaperInk } from "../paper-ink.ts";
import { recolor, type Settings, type Shape, settingsKey } from "../paper-tools.ts";
import { type PaperTrace, startPaperTrace } from "../paper-trace.ts";
import { guardPen } from "../pen-guard.ts";
import { InlineRich, RichText } from "../rich-text.tsx";
import { type PaperCamera, PaperCanvas } from "./paper-canvas.tsx";
import { Glyph, loadTools, Palette, type Popup } from "./paper-palette.tsx";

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

interface PaperPage extends PaperCamera {
  ink?: Stroke[];
  history?: PaperHistory;
}
const PaperPages = createContext<Map<string, PaperPage> | null>(null);
export function PaperNotebook({ children }: { children: ReactNode }) {
  const [pages] = useState(() => new Map<string, PaperPage>());
  return <PaperPages.Provider value={pages}>{children}</PaperPages.Provider>;
}

function sameInk(a: Stroke[], b: Stroke[]) {
  return (
    a === b ||
    (a.length === b.length &&
      a.every((s, i) => {
        const other = b[i];
        return (
          s === other ||
          (other?.length === s.length &&
            s.every((p, j) => {
              const q = other[j];
              return (
                q?.length === p.length &&
                p.every((v, k) => v === q[k] || (k < 2 && Math.abs(v - (q[k] as number)) < 1e-8))
              );
            }))
        );
      }))
  );
}

export function togglePaperChoice(value: string, key: string, multiple: boolean) {
  const selected = value.includes(key);
  if (!multiple) return selected ? "" : key;
  return [...(selected ? value.replace(key, "") : value + key)].sort().join("");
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
    const unguard = guardPen(dialog);
    dialog.showModal();
    dialog
      .querySelector<HTMLButtonElement>('button[aria-label="退出"]')
      ?.focus({ preventScroll: true });
    return () => {
      unguard();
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
  panel,
}: {
  panel?: ReactNode;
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
  const suspended = useContext(SuspendPaper);
  const { data: currentQuestion } = useQuestion(session ? (question.questionId ?? null) : null);
  const [settings, setSettings] = useState(loadTools);
  const readOnly = !!panel;
  const canvasSettings = useMemo(
    () => (readOnly ? { ...settings, hidden: true } : settings),
    [settings, readOnly],
  );
  const trace = useRef<PaperTrace | null>(null);
  useEffect(() => {
    if (suspended) return;
    const active = startPaperTrace();
    trace.current = active;
    return () => {
      trace.current = null;
      active.stop();
    };
  }, [suspended]);
  useEffect(() => {
    if (!suspended && trace.current) trace.current.tool = settings.tool;
  }, [suspended, settings.tool]);
  const [shape, setShape] = useState<Shape | null>(null);
  const [ruler, setRuler] = useState(false);
  const [options, setOptions] = useState<Popup | null>(null);
  const [picked, setPicked] = useState<{ ink: Stroke[]; items: Stroke[] } | null>(null);
  const [grid, setGrid] = useState(false);
  const gridId = useId();
  const gridToggle = useRef<HTMLButtonElement>(null);
  const gridRef = useRef<HTMLFieldSetElement>(null);
  const [local] = useState(() => new Map<string, PaperPage>());
  const pages = useContext(PaperPages) ?? local;
  const page = useMemo(() => {
    const saved = pages.get(question.id) ?? {};
    pages.set(question.id, saved);
    return saved;
  }, [pages, question.id]);
  // 练习同步或旧草稿换算后可能换了一批数组，同一份笔迹沿用原对象和包围盒。
  const currentInk = useMemo(() => {
    const next = strokes ?? EMPTY_INK;
    if (page.ink && sameInk(page.ink, next)) return page.ink;
    return next;
  }, [strokes, page]);
  const history = page.ink === currentInk ? page.history : undefined;
  const selection = picked?.ink === currentInk ? picked.items : EMPTY_INK;
  useLayoutEffect(() => {
    if (page.ink !== currentInk) {
      page.ink = currentInk;
      delete page.history;
      setPicked(null);
    }
  }, [currentInk, page]);
  useLayoutEffect(() => {
    try {
      localStorage.setItem(settingsKey, JSON.stringify(settings));
    } catch {}
  }, [settings]);

  const previous =
    navigation?.answered.findLastIndex(
      (_, i) => i < navigation.current && !navigation.blocked?.[i],
    ) ?? -1;
  const next =
    navigation?.answered.findIndex((_, i) => i > navigation.current && !navigation.blocked?.[i]) ??
    -1;

  function commit(next: Stroke[], items: Stroke[] = EMPTY_INK) {
    if (busy || readOnly) return;
    if (next !== currentInk) {
      page.history = recordPaperInk(history, currentInk);
      page.ink = next;
      onInk(next);
    }
    setPicked(items.length ? { ink: next, items } : null);
  }
  function travel(direction: "undo" | "redo") {
    if (busy || readOnly) return;
    const next = stepPaperInk(history, currentInk, direction);
    if (!next) return;
    page.history = next.history;
    page.ink = next.strokes;
    setPicked(null);
    setOptions(null);
    onInk(next.strokes);
  }
  const undo = history?.past.length || currentInk.length ? () => travel("undo") : undefined;
  function closeOptions() {
    setOptions(null);
    options?.anchor.focus({ preventScroll: true });
  }
  function update(patch: Partial<Settings>) {
    setSettings({ ...settings, ...patch });
    if (patch.tool) setPicked(null);
  }
  function color(value: number) {
    if (selection.length) {
      const selected = new Set(selection);
      const items: Stroke[] = [];
      const next = currentInk.map((s) => {
        if (!selected.has(s)) return s;
        const changed = recolor(s, value);
        items.push(changed);
        return changed;
      });
      commit(next, items);
    }
    update({
      color: { ...settings.color, [settings.lastPen]: value },
      ...(!selection.length ? { tool: settings.lastPen } : {}),
    });
  }

  function closeGrid() {
    setGrid(false);
    gridToggle.current?.focus();
  }

  function go(index: number) {
    if (busy || !navigation || index < 0 || navigation.blocked?.[index]) return;
    if (grid) closeGrid();
    setOptions(null);
    setPicked(null);
    navigation.select(index);
  }

  useLayoutEffect(() => {
    if (grid) gridRef.current?.querySelector<HTMLButtonElement>('[aria-current="step"]')?.focus();
  }, [grid]);

  return (
    <PaperFrame
      title={title}
      onEscape={() => {
        if (!readOnly && options) closeOptions();
        else if (grid) closeGrid();
        else if (!busy) onExit();
      }}
    >
      <PaperCanvas
        key={question.id}
        strokes={currentInk}
        settings={canvasSettings}
        readOnly={readOnly}
        camera={page}
        trace={trace}
        suspended={suspended}
        selection={readOnly ? EMPTY_INK : selection}
        shape={readOnly ? null : shape}
        rulerOn={!readOnly && ruler}
        onShape={() => {
          setShape(null);
          update({ tool: settings.lastPen });
        }}
        onCopy={() => {
          const items = selection.map((s) => shift(s, 24, 24));
          commit([...currentInk, ...items], items);
        }}
        onDelete={() => {
          const gone = new Set(selection);
          commit(currentInk.filter((s) => !gone.has(s)));
        }}
        onTravel={travel}
        onChange={commit}
        onInteract={() => {
          if (grid) closeGrid();
        }}
        busy={busy}
        session={session}
      >
        <section className="paper-print" aria-label="题目">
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
                  <b className="n">
                    {readOnly && choice?.value.includes(key) ? (
                      <span className="paper-picked" role="img" aria-label={`已选 ${key}`}>
                        {key}
                      </span>
                    ) : (
                      key
                    )}
                  </b>
                  <InlineRich
                    questionId={question.questionId}
                    field={`options.${key}`}
                    text={text}
                  />
                </div>
              ))}
            </div>
          )}
        </section>
      </PaperCanvas>
      <div className="paper-top">
        <div className="paper-top-left">
          <ExitButton onExit={onExit} disabled={busy} />
          {navigation && (
            <div className="paper-cap paper-float paper-nav">
              <button
                type="button"
                aria-label="上一题"
                disabled={busy || previous < 0}
                onClick={() => go(previous)}
              >
                <Glyph name="prev" />
              </button>
              <button
                className="n"
                type="button"
                ref={gridToggle}
                aria-expanded={grid}
                aria-controls={grid ? gridId : undefined}
                disabled={busy}
                onClick={() => setGrid(!grid)}
              >
                {navigation.current + 1} / {navigation.answered.length}
              </button>
              <button
                type="button"
                aria-label="下一题"
                disabled={busy || next < 0}
                onClick={() => go(next)}
              >
                <Glyph name="next" />
              </button>
            </div>
          )}
        </div>
        {!readOnly && (
          <>
            <Palette
              s={settings}
              update={update}
              shape={shape}
              pickShape={(k) => {
                setShape(k);
                setPicked(null);
              }}
              ruler={ruler}
              toggleRuler={() => setRuler(!ruler)}
              color={color}
              undo={undo}
              redo={history?.future.length ? () => travel("redo") : undefined}
              popup={options}
              open={setOptions}
              close={closeOptions}
              busy={busy}
            />
            <div className="paper-top-right">
              <button
                className="paper-chip"
                type="button"
                aria-label="撤销"
                disabled={busy || !undo}
                onClick={undo}
              >
                <Glyph name="undo" />
              </button>
              <div className="paper-cap paper-actions paper-float">{actions}</div>
            </div>
          </>
        )}
      </div>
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
      {readOnly ? (
        <div className="paper-panel">{panel}</div>
      ) : (
        <div
          className="paper-dock"
          data-many-choices={!!choice && (question.options?.length ?? 0) > 4}
        >
          {confidence}
          {choice && (
            <fieldset className="paper-letters paper-cap paper-float" aria-label="选择答案">
              {question.options?.map(({ key }) => (
                <button
                  className="n"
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
        </div>
      )}
    </PaperFrame>
  );
}
