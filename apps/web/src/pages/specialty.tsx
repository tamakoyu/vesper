import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type {
  BankIndex,
  BankQuestionRow,
  SpecialtyOverview,
  SpecialtyRun,
  SpecialtySubject,
} from "@vesper/agent";
import { Fragment, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, isLanClient } from "../api.ts";
import { createPractice, useBank } from "../data.ts";
import { toast } from "../motion.tsx";
import { InlineRich, RichText } from "../rich-text.tsx";
import { BankCell } from "./bank.tsx";
import { closeQuestion, openQuestion, questionTitle } from "./question-sheet.tsx";
import {
  CalculationResults,
  type QuizResult,
  SpecialtyQuiz,
  startQuiz,
} from "./specialty-quiz.tsx";
import "./specialty.css";

const BLOCKS = {
  数学: ["章节考点", "母题", "计算", "公式定理"],
  "408": ["考点刷题", "概念辨析"],
};
const IPAD_BLOCKS = {
  数学: ["章节考点", "计算", "公式定理"],
  "408": ["考点刷题"],
};

const MODULE_TEXT: Record<string, string> = {
  高等数学: "高数",
  线性代数: "线代",
  概率论与数理统计: "概率",
};

type Questions = BankQuestionRow[];
type Module = SpecialtyOverview["modules"][number];
type Formula = SpecialtyOverview["formulas"][number];
type Card = SpecialtyOverview["contrasts"][number];
type Reference = SpecialtyOverview["mothers"][number]["examples"][number];
type BrowserSheet =
  | { type: "formula"; formula: Formula }
  | {
      type: "questions";
      title: string;
      kind: "选择题" | "综合题";
      ids: string[];
    };

function indexQuestions(bank?: BankIndex) {
  const map = new Map<string, Questions>();
  const byId = new Map<string, BankQuestionRow>();
  for (const q of bank?.questions ?? []) {
    byId.set(q.id, q);
    if (q.source !== "真题") continue;
    const groups = new Set<string>();
    for (const i of q.tested) {
      const pointId = bank?.points[i]?.id;
      if (!pointId) continue;
      const leafId = pointId.split("#")[0] as string;
      groups.add(leafId);
      groups.add(leafId.slice(0, leafId.lastIndexOf("/")));
    }
    for (const id of groups) {
      const existing = map.get(id);
      if (existing) existing.push(q);
      else map.set(id, [q]);
    }
  }
  return { map, byId };
}

function useStartPractice(subject: SpecialtySubject) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  async function start(title: string, options: { ids: string[] } | { point: string }) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    try {
      const result = await createPractice({
        mode: "drill",
        title,
        subject,
        ...("ids" in options
          ? { ids: options.ids }
          : {
              rule: { subject, point: options.point, sources: ["真题"], count: 10, pick: "prefer" },
            }),
      });
      await navigate({ to: "/practice/$id", params: { id: result.id } });
    } catch (error) {
      toast((error as Error).message);
    } finally {
      running.current = false;
      setBusy(false);
    }
  }
  return { start, busy };
}

export function Specialty({ subject }: { subject: SpecialtySubject }) {
  const query = useQuery({
    queryKey: ["specialty", subject],
    queryFn: () => api<SpecialtyOverview>(`/api/specialty?subject=${encodeURIComponent(subject)}`),
    staleTime: 60_000,
  });
  const bank = useBank(subject);
  const indexed = useMemo(() => indexQuestions(bank.data), [bank.data]);
  const practice = useStartPractice(subject);
  const blocks = (isLanClient ? IPAD_BLOCKS : BLOCKS)[subject];
  const [moduleName, setModuleName] = useState("");
  const [block, setBlock] = useState(BLOCKS[subject][0] as string);
  const [opened, setOpened] = useState<Set<string>>(() => new Set());
  const [sheet, setSheet] = useState<BrowserSheet | null>(null);
  const data = query.data;
  const module = data?.modules.find((m) => m.name === moduleName) ?? data?.modules[0];
  const err = query.error ?? bank.error;
  if (!data || !module || !bank.data) {
    if (err) {
      return (
        <div className="sp-tools" role="alert">
          <span>{err.message}</span>
          <button
            className="btn sec sm"
            type="button"
            onClick={() => {
              void query.refetch();
              void bank.refetch();
            }}
          >
            重试
          </button>
        </div>
      );
    }
    return (
      <p className="empty faint" role="status">
        正在读取专项…
      </p>
    );
  }

  const toggle = (id: string) =>
    setOpened((ids) => {
      const next = new Set(ids);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const openPoint = (id: string) => {
    setSheet(null);
    closeQuestion();
    setBlock("章节考点");
    setModuleName(id.split("/")[1] ?? module.name);
    setOpened((ids) => new Set([...ids, id.slice(0, id.lastIndexOf("/")), id]));
    requestAnimationFrame(() => {
      const target = document.getElementById(id);
      target?.scrollIntoView({ block: "nearest" });
      target?.focus({ preventScroll: true });
    });
  };
  const inModule = ({ chapterId }: { chapterId: string }) =>
    chapterId.split("/")[1] === module.name;
  const drawerQuestions =
    sheet?.type === "questions"
      ? sheet.ids.flatMap((id) => {
          const q = indexed.byId.get(id);
          return q ? [q] : [];
        })
      : [];
  return (
    <section className="specialty" aria-label={`${subject}专项`}>
      <div className="sp-tools sp-selector">
        <div className="chips">
          {blocks.map((name) => (
            <button
              key={name}
              type="button"
              className="chip"
              aria-pressed={block === name}
              onClick={() => {
                closeQuestion();
                setSheet(null);
                setBlock(name);
              }}
            >
              {name}
            </button>
          ))}
        </div>
        <span className="sp" />
        <select
          className="select"
          aria-label={subject === "数学" ? "数学模块" : "408 科目"}
          value={module.name}
          onChange={(e) => {
            closeQuestion();
            setSheet(null);
            setModuleName(e.target.value);
          }}
        >
          {data.modules.map(({ name }) => (
            <option key={name} value={name}>
              {MODULE_TEXT[name] ?? name}
            </option>
          ))}
        </select>
      </div>
      {err && (
        <div className="sp-tools" role="alert">
          <span>{err.message}</span>
          <button
            className="btn sec sm"
            type="button"
            onClick={() => {
              void query.refetch();
              void bank.refetch();
            }}
          >
            重试
          </button>
        </div>
      )}
      {(block === "章节考点" || block === "考点刷题") && !data.bankCount && (
        <p className="empty faint">暂无题库真题</p>
      )}
      {block === "章节考点" && !!data.bankCount && (
        <MathChapters
          module={module}
          indexed={indexed.map}
          mastery={data.mastery}
          opened={opened}
          toggle={toggle}
          practice={practice}
        />
      )}
      {block === "母题" && (
        <MotherQuestions
          module={module}
          cards={data.mothers.filter(inModule)}
          names={data.pointNames}
          practice={practice}
        />
      )}
      {subject === "数学" && (
        <div hidden={block !== "计算"}>
          <Calculations
            module={module.name}
            groups={data.calculations.filter(inModule)}
            stats={data.calculationStats}
          />
        </div>
      )}
      {subject === "数学" && (
        <div hidden={block !== "公式定理"}>
          <Formulas
            module={module}
            formulas={data.formulas.filter(inModule)}
            onOpen={(formula) => setSheet({ type: "formula", formula })}
          />
        </div>
      )}
      {block === "考点刷题" && !!data.bankCount && (
        <TopicTable
          module={module}
          indexed={indexed.map}
          opened={opened}
          toggle={toggle}
          onOpen={(title, kind, questions) =>
            setSheet({ type: "questions", title, kind, ids: questions.map((q) => q.id) })
          }
        />
      )}
      {block === "概念辨析" && (
        <ContrastCards module={module} cards={data.contrasts.filter(inModule)} />
      )}
      {sheet?.type === "formula" && (
        <SpecialtySheet title={sheet.formula.name} onClose={() => setSheet(null)}>
          <FormulaDetail formula={sheet.formula} openPoint={openPoint} />
        </SpecialtySheet>
      )}
      {sheet?.type === "questions" && (
        <QuestionList
          sheet={sheet}
          questions={drawerQuestions}
          practice={practice}
          onClose={() => setSheet(null)}
        />
      )}
    </section>
  );
}

function metrics(questions: Questions) {
  const done = questions.filter((q) => q.count > 0);
  return {
    done: done.length,
    wrong: done.filter((q) => q.last === "bad" || q.last === "half").length,
    right: done.reduce((sum, q) => sum + (q.last === "ok" ? 1 : q.last === "half" ? 0.5 : 0), 0),
  };
}

function MathChapters({
  module,
  indexed,
  mastery,
  opened,
  toggle,
  practice,
}: {
  module: Module;
  indexed: Map<string, Questions>;
  mastery: Record<string, number>;
  opened: Set<string>;
  toggle: (id: string) => void;
  practice: ReturnType<typeof useStartPractice>;
}) {
  function row(item: { id: string; name: string }, chapter: boolean) {
    const questions = indexed.get(item.id) ?? [];
    const { done, wrong } = metrics(questions);
    const value = mastery[item.id];
    const pct =
      value === undefined ? undefined : Math.min(100, Math.max(0, Math.round(value * 100)));
    const expanded = opened.has(item.id);
    return (
      <div className={`sp-tree-row${chapter ? "" : " sp-point"}`}>
        <button
          type="button"
          className="sp-expander"
          id={item.id}
          onClick={() => toggle(item.id)}
          aria-expanded={expanded}
        >
          <span className="sp-chevron" aria-hidden="true">
            {expanded ? "▾" : "▸"}
          </span>
          {item.name}
        </button>
        <span className="muted small">
          {questions.length} 道 · 已做 {done} · 上次未全对 {wrong}
        </span>
        <span className="sp-mastery muted small">
          {pct === undefined ? (
            "掌握度 —"
          ) : (
            <>
              <meter min={0} max={100} value={pct} aria-label="掌握度" />
              {pct}%
            </>
          )}
        </span>
        <button
          className="btn txt sm"
          type="button"
          disabled={!questions.length || practice.busy}
          onClick={() => void practice.start(item.name, { point: item.id })}
        >
          {chapter ? "练整章" : "练这个考点"}
        </button>
      </div>
    );
  }
  return (
    <div className="sp-tree">
      {module.chapters.map((chapter) => (
        <section key={chapter.id} aria-label={chapter.name}>
          {row(chapter, true)}
          {opened.has(chapter.id) &&
            chapter.points.map((point) => (
              <div key={point.id}>
                {row(point, false)}
                {opened.has(point.id) && <QuestionGrid questions={indexed.get(point.id) ?? []} />}
              </div>
            ))}
        </section>
      ))}
    </div>
  );
}

function QuestionGrid({ questions }: { questions: Questions }) {
  const papers = new Map<string, Questions>();
  for (const q of questions) {
    const name = q.paper ?? "试卷未标";
    const existing = papers.get(name);
    if (existing) existing.push(q);
    else papers.set(name, [q]);
  }
  if (!questions.length) return <p className="sp-indent faint small">这个考点暂无真题</p>;
  return (
    <div className="grid sp-grid">
      {[...papers.entries()]
        .sort(([a], [b]) => b.localeCompare(a))
        .map(([paper, items]) => (
          <div className="grow" key={paper}>
            <b className="sp-paper small">{paper}</b>
            <div className="cells">
              {items
                .sort((a, b) =>
                  (a.number ?? "").localeCompare(b.number ?? "", "zh-CN", { numeric: true }),
                )
                .map((q) => (
                  <BankCell
                    key={q.id}
                    q={q}
                    gap={false}
                    dim={false}
                    picked={false}
                    onClick={() => openQuestion(q.id)}
                  />
                ))}
            </div>
          </div>
        ))}
    </div>
  );
}

function References({ list }: { list: Reference[] }) {
  if (!list.length) return <p className="faint small">题库中暂无相关题</p>;
  return (
    <ul className="sp-refs">
      {list.map((q) => (
        <li key={q.id}>
          <button type="button" className="btn txt sm" onClick={() => openQuestion(q.id)}>
            {questionTitle({ ...q, part: null })}
          </button>
          <span className="sp-preview">
            <InlineRich text={q.preview} />
          </span>
        </li>
      ))}
    </ul>
  );
}

function MotherQuestions({
  module,
  cards,
  names,
  practice,
}: {
  module: Module;
  cards: SpecialtyOverview["mothers"];
  names: Record<string, string>;
  practice: ReturnType<typeof useStartPractice>;
}) {
  if (!cards.length) return <p className="empty faint">本模块暂无母题方法卡</p>;
  return (
    <div className="rev sp-content">
      {module.chapters.map((chapter) => {
        const group = cards.filter((card) => card.chapterId === chapter.id);
        if (!group.length) return null;
        return (
          <section key={chapter.id} className="sp-chapter">
            <h2>{chapter.name}</h2>
            {group.map(({ id, name, parts, examples, variants }) => {
              const ids = [...examples, ...variants].map((q) => q.id);
              return (
                <details key={id} className="rr">
                  <summary>
                    <b>{name}</b>
                    <span>{variants.length} 道变式</span>
                  </summary>
                  <div className="sp-method">
                    <div>
                      {parts.map((part, i) => (
                        <div className="sp-route" key={part.part || i}>
                          {parts.length > 1 && <h3>{part.part}</h3>}
                          {part.routes.map((route, j) => (
                            <div key={route.signal || j}>
                              <h3>{route.signal || "解法"}</h3>
                              <ol>
                                {route.steps.map((step) => (
                                  <li key={step}>
                                    <InlineRich text={step} />
                                  </li>
                                ))}
                              </ol>
                              {route.requires.length > 0 && (
                                <p className="muted small">
                                  前置 · {route.requires.map((p) => names[p] ?? p).join("、")}
                                </p>
                              )}
                            </div>
                          ))}
                          {!!part.probes.length && (
                            <>
                              <h3>易错点</h3>
                              <ul>
                                {part.probes.map((probe) => (
                                  <li key={probe.observation}>
                                    <InlineRich text={`${probe.observation} ${probe.check}`} />
                                  </li>
                                ))}
                              </ul>
                            </>
                          )}
                        </div>
                      ))}
                    </div>
                    <div>
                      <h3>例题</h3>
                      <References list={examples} />
                      <h3>变式</h3>
                      <References list={variants} />
                    </div>
                  </div>
                  {ids.length > 0 && (
                    <button
                      className="btn sec sm sp-method-start"
                      type="button"
                      disabled={practice.busy}
                      onClick={() => void practice.start(name, { ids })}
                    >
                      练这一类
                    </button>
                  )}
                </details>
              );
            })}
          </section>
        );
      })}
    </div>
  );
}

function TopicTable({
  module,
  indexed,
  opened,
  toggle,
  onOpen,
}: {
  module: Module;
  indexed: Map<string, Questions>;
  opened: Set<string>;
  toggle: (id: string) => void;
  onOpen: (title: string, kind: "选择题" | "综合题", questions: Questions) => void;
}) {
  function row(item: { id: string; name: string }, isChapter: boolean) {
    const questions = indexed.get(item.id) ?? [];
    const expanded = opened.has(item.id);
    const [choices, written] = [
      questions.filter((q) => ["单选", "多选"].includes(q.type)),
      questions.filter((q) => !["单选", "多选"].includes(q.type)),
    ];
    const cell = (label: "选择题" | "综合题", items: Questions) => {
      const { done, right } = metrics(items);
      const ratio = done ? right / done : 0;
      const cls = done === 0 ? "" : ratio >= 0.8 ? " ok" : ratio >= 0.5 ? " half" : " bad";
      return (
        <td>
          <button
            type="button"
            className={`ucell${cls}`}
            disabled={!items.length}
            aria-label={`${item.name} ${label}，已做 ${done} 道，共 ${items.length} 道${done ? `，正确率 ${Math.round(ratio * 100)}%` : ""}`}
            onClick={() => onOpen(item.name, label, items)}
          >
            {items.length ? `${done} / ${items.length}` : "—"}
          </button>
        </td>
      );
    };
    return (
      <tr key={item.id} className={isChapter ? "sp-topic-chapter" : "sp-topic-point"}>
        <th scope="row">
          {isChapter ? (
            <button
              className="sp-expander"
              type="button"
              aria-expanded={expanded}
              onClick={() => toggle(item.id)}
            >
              <span className="sp-chevron" aria-hidden="true">
                {expanded ? "▾" : "▸"}
              </span>
              {item.name}
            </button>
          ) : (
            item.name
          )}
        </th>
        {cell("选择题", choices)}
        {cell("综合题", written)}
      </tr>
    );
  }
  return (
    <table className="eng sp-topics" aria-label="408 真题完成情况">
      <thead>
        <tr>
          <th scope="col">考点</th>
          <th scope="col">选择题</th>
          <th scope="col">综合题</th>
        </tr>
      </thead>
      <tbody>
        {module.chapters.map((chapter) => (
          <Fragment key={chapter.id}>
            {row(chapter, true)}
            {opened.has(chapter.id) && chapter.points.map((point) => row(point, false))}
          </Fragment>
        ))}
      </tbody>
    </table>
  );
}

function SpecialtySheet({
  title,
  children,
  footer,
  onClose,
}: {
  title: string;
  children: ReactNode;
  footer?: ReactNode;
  onClose: () => void;
}) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const previous = document.activeElement;
    ref.current?.focus();
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected)
        previous.focus({ preventScroll: true });
    };
  }, []);
  const root = document.querySelector(".main");
  if (!root) return null;
  return createPortal(
    <aside
      className="sheet on sp-sheet"
      aria-label={title}
      tabIndex={-1}
      ref={ref}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="sh-h">
        <b title={title}>{title}</b>
        <span className="sp" />
        <button className="x" type="button" aria-label="关闭专项侧栏" onClick={onClose}>
          ✕
        </button>
      </div>
      <div className="sh-b">{children}</div>
      {footer && <div className="sh-f">{footer}</div>}
    </aside>,
    root,
  );
}

function QuestionList({
  sheet,
  questions,
  practice,
  onClose,
}: {
  sheet: Extract<BrowserSheet, { type: "questions" }>;
  questions: Questions;
  practice: ReturnType<typeof useStartPractice>;
  onClose: () => void;
}) {
  const title = `${sheet.title} · ${sheet.kind}`;
  const fresh = questions.filter((q) => !q.count);
  return (
    <SpecialtySheet
      title={title}
      onClose={onClose}
      footer={
        <>
          <button
            className="btn pri sm"
            disabled={!fresh.length || practice.busy}
            type="button"
            onClick={() => void practice.start(title, { ids: fresh.map((q) => q.id) })}
          >
            做没做过的 {fresh.length} 道
          </button>
          <button
            className="btn sec sm"
            disabled={!questions.length || practice.busy}
            type="button"
            onClick={() => void practice.start(title, { ids: questions.map((q) => q.id) })}
          >
            全部 {questions.length} 道
          </button>
        </>
      }
    >
      <ul className="sp-refs">
        {questions.map((q) => (
          <li key={q.id}>
            <button className="btn txt sm" type="button" onClick={() => openQuestion(q.id)}>
              {questionTitle({ ...q, part: null })}
            </button>
            <span className="muted small">
              {q.last === "ok"
                ? "✓ 做对"
                : q.last === "half"
                  ? "◐ 部分对"
                  : q.last === "bad"
                    ? "✗ 做错"
                    : "没做"}
            </span>
          </li>
        ))}
      </ul>
    </SpecialtySheet>
  );
}

function FormulaText({ formula }: { formula: Formula }) {
  const latex = formula.latex.includes("$") ? formula.latex : `$$${formula.latex}$$`;
  return (
    <div className="sp-formula-text">
      <RichText text={latex} />
      {!!formula.conditions.length && (
        <ul>
          {formula.conditions.map((x) => (
            <li key={x}>
              <InlineRich text={x} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function FormulaDetail({
  formula,
  openPoint,
}: {
  formula: Formula;
  openPoint: (id: string) => void;
}) {
  return (
    <div className="sp-formula-detail">
      <FormulaText formula={formula} />
      <h3>推导要点</h3>
      <ol>
        {formula.derivation.map((step) => (
          <li key={step}>
            <InlineRich text={step} />
          </li>
        ))}
      </ol>
      <h3>相关考点</h3>
      <div className="chips">
        {formula.points.map((p) => (
          <button key={p.id} type="button" className="chip" onClick={() => openPoint(p.id)}>
            {p.name}
          </button>
        ))}
      </div>
      <h3>相关真题</h3>
      <References list={formula.questions} />
    </div>
  );
}

function Formulas({
  module,
  formulas,
  onOpen,
}: {
  module: Module;
  formulas: Formula[];
  onOpen: (formula: Formula) => void;
}) {
  const [covered, setCovered] = useState(false);
  const [revealed, setRevealed] = useState<Set<string>>(() => new Set());
  const [recall, setRecall] = useState<Record<string, boolean>>({});
  if (!formulas.length) return <p className="empty faint">本模块暂无已入包的公式定理</p>;
  const tested = formulas.flatMap((formula) => (formula.id in recall ? [recall[formula.id]] : []));
  return (
    <div className="sp-content">
      <div className="sp-tools">
        {!!covered && (
          <span className="small muted" role="status">
            已自测 {tested.length} 条 · 记得 {tested.filter(Boolean).length} 条
          </span>
        )}
        <span className="sp" />
        <div className="seg">
          <button type="button" aria-pressed={!covered} onClick={() => setCovered(false)}>
            显示结论
          </button>
          <button
            type="button"
            aria-pressed={covered}
            onClick={() => {
              setCovered(true);
              setRevealed(new Set());
            }}
          >
            遮住自测
          </button>
        </div>
      </div>
      {module.chapters.map((chapter) => {
        const group = formulas.filter((formula) => formula.chapterId === chapter.id);
        if (!group.length) return null;
        return (
          <section key={chapter.id} className="sp-chapter">
            <h2>{chapter.name}</h2>
            {group.map((formula) => (
              <div className="sp-formula" key={formula.id}>
                <button className="btn txt" type="button" onClick={() => onOpen(formula)}>
                  {formula.name}
                </button>
                {covered && !revealed.has(formula.id) ? (
                  <button
                    type="button"
                    className="sp-covered"
                    onClick={() => setRevealed((ids) => new Set([...ids, formula.id]))}
                    aria-label={`揭开${formula.name}的结论与条件`}
                  >
                    揭开结论与条件
                  </button>
                ) : (
                  <>
                    <FormulaText formula={formula} />
                    {covered && (
                      <div className="sp-tools">
                        <div className="seg">
                          <button
                            type="button"
                            aria-pressed={recall[formula.id] === true}
                            onClick={() => setRecall((items) => ({ ...items, [formula.id]: true }))}
                          >
                            记得
                          </button>
                          <button
                            type="button"
                            aria-pressed={recall[formula.id] === false}
                            onClick={() =>
                              setRecall((items) => ({ ...items, [formula.id]: false }))
                            }
                          >
                            没记住
                          </button>
                        </div>
                        <button
                          className="btn txt sm"
                          type="button"
                          onClick={() =>
                            setRevealed((ids) => {
                              const next = new Set(ids);
                              next.delete(formula.id);
                              return next;
                            })
                          }
                        >
                          再次遮住
                        </button>
                      </div>
                    )}
                  </>
                )}
              </div>
            ))}
          </section>
        );
      })}
    </div>
  );
}

type Stat = NonNullable<SpecialtyOverview["calculationStats"]>["week"];
const accuracy = (s?: Stat) => (s?.count ? `${Math.round((100 * s.correct) / s.count)}%` : "—");
const avgTime = (s?: Stat) => (s?.count ? `${Math.round(s.averageMs / 1000)} 秒` : "—");

function Calculations({
  module,
  groups,
  stats,
}: {
  module: string;
  groups: SpecialtyOverview["calculations"];
  stats: SpecialtyOverview["calculationStats"];
}) {
  const [active, setActive] = useState<{ run: SpecialtyRun; id: string; module: string } | null>(
    null,
  );
  const [result, setResult] = useState<QuizResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function start(id: string, ids?: string[]) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const scope = ids ? (active?.module ?? module) : module;
      const run = await startQuiz("calculation", id, scope, ids);
      setResult(null);
      setActive({ id, run, module: scope });
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (active) {
    return (
      <div className="sp-content">
        {error && (
          <p className="muted small" role="alert">
            {error}
          </p>
        )}
        {result ? (
          <CalculationResults
            result={result}
            busy={busy}
            onClose={() => {
              setActive(null);
              setResult(null);
              setError("");
            }}
            onRetry={(ids) => void start(active.id, ids)}
          />
        ) : (
          <SpecialtyQuiz
            key={active.run.runId}
            kind="calculation"
            run={active.run}
            onFinish={setResult}
          />
        )}
      </div>
    );
  }
  return (
    <div className="sp-content">
      <div className="sp-tools">
        <h2>本周</h2>
        <span className="sp" />
        {groups.length > 0 && (
          <button
            className="btn pri sm"
            type="button"
            disabled={busy}
            onClick={() => void start("mixed")}
          >
            {busy ? "正在组题…" : "混合 10 题"}
          </button>
        )}
      </div>
      <div className="sp-stats">
        <span>
          <b>{stats?.week.count ?? 0}</b>已答题数
        </span>
        <span>
          <b>{accuracy(stats?.week)}</b>正确率
        </span>
        <span>
          <b>{avgTime(stats?.week)}</b>平均每题
        </span>
      </div>
      {error && (
        <p role="alert" className="muted small">
          {error}
        </p>
      )}
      {!groups.length && <p className="empty faint">本模块暂无计算题</p>}
      {groups.map(({ id, name, count }) => (
        <div className="sp-tree-row sp-calc-group" key={id}>
          <b>{name}</b>
          <span className="small muted">{count} 道</span>
          <span className="small muted">
            上次 {accuracy(stats?.groups[id])} · {avgTime(stats?.groups[id])}
          </span>
          <button
            className="btn sec sm"
            type="button"
            disabled={busy}
            aria-label={`开始${name}`}
            onClick={() => void start(id)}
          >
            开始
          </button>
        </div>
      ))}
    </div>
  );
}

function ContrastCards({ module, cards }: { module: Module; cards: Card[] }) {
  if (!cards.length) return <p className="empty faint">本模块暂无概念辨析卡</p>;
  return (
    <div className="rev sp-content">
      {module.chapters.map((chapter) => {
        const group = cards.filter((card) => card.chapterId === chapter.id);
        if (!group.length) return null;
        return (
          <section key={chapter.id} className="sp-chapter">
            <h2>{chapter.name}</h2>
            {group.map((card) => (
              <ContrastCard key={card.id} card={card} />
            ))}
          </section>
        );
      })}
    </div>
  );
}

function ContrastCard({ card }: { card: Card }) {
  const [run, setRun] = useState<SpecialtyRun | null>(null);
  const [result, setResult] = useState<QuizResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function start() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      setRun(await startQuiz("contrast", card.id));
      setResult(null);
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className="rr">
      <summary>
        <b>{card.name}</b>
        <span>{card.questionIds.length ? `自测 ${card.questionIds.length} 题` : "辨析"}</span>
      </summary>
      <div className="sp-contrast">
        <table className="sp-compare" aria-label="概念对照">
          <thead>
            <tr>
              <th scope="col">概念</th>
              {card.dimensions.map((d) => (
                <th key={d.name} scope="col">
                  {d.name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {card.concepts.map((c, index) => (
              <tr key={c.name}>
                <th scope="row">{c.name}</th>
                {card.dimensions.map((d) => (
                  <td key={d.name}>
                    <InlineRich text={d.cells[index]} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        {!!card.pitfalls.length && (
          <>
            <h3>易错点</h3>
            <ul>
              {card.pitfalls.map((x) => (
                <li key={x}>
                  <InlineRich text={x} />
                </li>
              ))}
            </ul>
          </>
        )}
        {error && (
          <p className="small muted" role="alert">
            {error}
          </p>
        )}
        {run && !result ? (
          <SpecialtyQuiz key={run.runId} kind="contrast" run={run} onFinish={setResult} />
        ) : (
          <div className="sp-tools sp-contrast-actions">
            {result && (
              <b role="status">
                答对 {result.answers.filter((x) => x.correct).length} / {result.answers.length}
              </b>
            )}
            <span className="sp" />
            {!!card.questionIds.length && (
              <button
                type="button"
                className="btn sec sm"
                disabled={busy}
                onClick={() => void start()}
              >
                {busy ? "正在读取…" : result ? "再测一次" : "快速自测"}
              </button>
            )}
          </div>
        )}
      </div>
    </details>
  );
}
