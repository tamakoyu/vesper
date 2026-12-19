/**
 * 题目详情：从右边推出来的一块面（题库、错题本、练习成绩单都用）。
 * 显示题面、答案解析、按小问的标注（主考点、方法、考法、来源、状态）、作答记录；
 * 需复核的小问可以采用甲 / 乙 / 改成其他细点；题面可以编辑和撤销。
 */
import type { QuestionDetail } from "@vesper/agent";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { isLanClient } from "../api.ts";
import {
  CONTEXT_TEXT,
  dayLabel,
  fixTypo,
  RESULT_TEXT,
  reviewLabel,
  undoReview,
  undoTypo,
  useQuestion,
  useSubjectPoints,
} from "../data.ts";
import { fileUrl } from "../images.ts";
import { openImages } from "../lightbox.tsx";
import { toast } from "../motion.tsx";
import { useGoPractice } from "../practice-store.ts";
import { queryClient } from "../queries.ts";
import { InlineRich, RichText } from "../rich-text.tsx";
import { useStartSession } from "../start-session.ts";
import { Suggest } from "../suggest.tsx";

/* ───────── 打开 / 关闭（任何页面都能打开） ───────── */

let current: string | null = null;
const listeners = new Set<() => void>();
const emit = () => {
  for (const l of listeners) l();
};
export function openQuestion(id: string) {
  current = id;
  emit();
}
export function closeQuestion() {
  current = null;
  emit();
}
const useCurrent = () =>
  useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current,
  );

export const questionTitle = (q: Pick<QuestionDetail, "paper" | "book" | "number" | "part">) => {
  const where = q.paper ?? q.book ?? "";
  if (!q.number) return where || "题目";
  return /^\d+$/.test(q.number) ? `${where} 第 ${q.number} 题` : `${where} ${q.number}`;
};

export function QuestionSheet() {
  const id = useCurrent();
  const [shown, setShown] = useState<string | null>(null);
  const { data: q, error } = useQuestion(shown);
  const box = useRef<HTMLElement>(null);
  const from = useRef<Element | null>(null);
  useEffect(() => {
    if (id) {
      from.current = document.activeElement;
      setShown(id);
      requestAnimationFrame(() => box.current?.focus({ preventScroll: true }));
    } else if (from.current instanceof HTMLElement) from.current.focus({ preventScroll: true });
  }, [id]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !current) return;
      if ((e.target as HTMLElement | null)?.closest?.(".sugg,textarea")) return;
      closeQuestion();
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, []);
  const open = !!id;
  return (
    <aside
      ref={box}
      className={`sheet${open ? " on" : ""}`}
      aria-label="题目详情"
      aria-hidden={!open}
      tabIndex={-1}
      inert={!open}
    >
      <div className="sh-h">
        <b>{q ? questionTitle(q) : ""}</b>
        {q && (
          <span>
            {q.type}
            {q.score ? ` · ${q.score} 分` : ""}
            {q.source !== "真题" ? ` · ${q.source}` : ""}
          </span>
        )}
        <span className="sp" />
        <button className="x" type="button" aria-label="关闭" onClick={closeQuestion}>
          ✕
        </button>
      </div>
      {error && <div className="sh-b muted">{(error as Error).message}</div>}
      {q && <SheetBody key={q.id} q={q} />}
    </aside>
  );
}

/** 题目详情和题目卡共用的题面。 */
export function QuestionBody({
  q,
  expandMaterial = false,
}: {
  q: Pick<QuestionDetail, "material" | "stem" | "options" | "figureMissing"> & {
    id?: string | undefined;
    figures: { path: string }[];
  };
  expandMaterial?: boolean;
}) {
  const images = q.figures.map((f) => ({ path: f.path, mime: "image/jpeg" }));
  return (
    <>
      {q.material && (
        <details className="ans material" open={expandMaterial || undefined}>
          <summary>
            {q.material.kind === "综合题" ? "公共题干" : `材料 · ${q.material.key}`}
          </summary>
          <div className="body">
            <RichText text={q.material.body} />
          </div>
        </details>
      )}
      <div className="stem">
        <RichText questionId={q.id} field="stem" text={q.stem} />
      </div>
      {q.options?.length ? (
        <div className="opts-s">
          {q.options.map((o) => (
            <span key={o.key}>
              <b>{o.key}</b>
              <InlineRich questionId={q.id} field={`options.${o.key}`} text={o.text} />
            </span>
          ))}
        </div>
      ) : null}
      {q.figures.length > 0 && (
        <div className="figs">
          {q.figures.map((f, i) => (
            <button
              key={f.path}
              type="button"
              className="fig"
              onClick={() => openImages(images, i)}
            >
              <img src={fileUrl(f.path)} alt={`插图 ${i + 1}`} />
            </button>
          ))}
        </div>
      )}
      {q.figureMissing && <p className="faint small">附图缺失</p>}
    </>
  );
}

function SheetBody({ q }: { q: QuestionDetail }) {
  const goPractice = useGoPractice();
  const startSession = useStartSession();
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["question", q.id] });
  return (
    <>
      <div className="sh-b">
        <QuestionBody q={q} />
        <details className="ans">
          <summary>答案与解析</summary>
          <div className="body">
            <p>
              答案：
              <InlineRich
                questionId={q.answer ? q.id : null}
                field="answer"
                text={q.answer ?? "（题库里没有答案）"}
              />
            </p>
            {q.analysis && <RichText questionId={q.id} field="analysis" text={q.analysis} />}
            {(q.answerSource === "AI" || q.analysisSource === "AI") && (
              <p className="faint small">解析为 AI 按标准答案补写 · 非官方</p>
            )}
          </div>
        </details>
        {isLanClient && q.typo?.state?.fixId && (
          <button
            className="btn txt"
            type="button"
            onClick={() =>
              undoTypo(q.id, q.typo?.state?.fixId)
                .then(refresh)
                .catch((e: Error) => toast(e.message))
            }
          >
            撤销上次纠错
          </button>
        )}
        {!isLanClient && <TypoBox q={q} onDone={refresh} />}
        <Labels q={q} onDone={refresh} />
        {q.history.length > 0 && (
          <>
            <div className="sec-h">
              <b>作答记录</b>
              {q.mistake && (
                <span>
                  在错题本 · 下次 {dayLabel(q.mistake.due)}
                  {q.mistake.errorType ? ` · ${q.mistake.errorType}` : ""}
                </span>
              )}
            </div>
            <div className="hist">
              {q.history.slice(0, 12).map((h) => {
                const r = RESULT_TEXT[h.result];
                return (
                  <div className="r" key={`${h.at}-${h.context}`}>
                    <span>{dayLabel(h.at)}</span>
                    <span>{h.label ?? CONTEXT_TEXT[h.context] ?? h.context}</span>
                    <span>
                      <span className={`mk ${r?.cls ?? ""}`}>{r?.mark}</span>
                      {r?.text}
                      {h.maxScore ? ` ${h.score ?? 0}/${h.maxScore}` : ""}
                    </span>
                  </div>
                );
              })}
            </div>
          </>
        )}
      </div>
      <div className="sh-f">
        <button
          className="btn pri"
          type="button"
          onClick={() => {
            closeQuestion();
            goPractice({ ids: [q.id], title: questionTitle(q) });
          }}
        >
          做这题
        </button>
        {!isLanClient && (
          <button
            className="btn sec"
            type="button"
            onClick={() => {
              closeQuestion();
              startSession(`【讲题】讲一下 ${questionTitle(q)}（题目 id：${q.id}）`, "explain");
            }}
          >
            开会话讲这题
          </button>
        )}
      </div>
    </>
  );
}

/* ───────── 标注 ───────── */

function Labels({ q, onDone }: { q: QuestionDetail; onDone: () => void }) {
  const pending = !isLanClient && q.labels.some((l) => l.status === "需复核");
  const { data: points = [] } = useSubjectPoints(q.subject, pending);
  const pointItems = points.map((p) => ({
    value: p.id,
    label: p.name,
    hint: p.leaf,
    keys: [p.leaf, ...p.aliases],
  }));
  async function decide(
    part: string,
    body: { part: string; take: "甲" | "乙" } | { part: string; take: "改"; tested: string[] },
    what: string,
  ) {
    try {
      const { before } = await reviewLabel(q.id, body);
      onDone();
      toast(`${part === "整题" ? "" : `${part} `}主考改为「${what}」，已复核`, {
        undo: () => undoReview(q.id, before).then(onDone),
      });
    } catch (e) {
      toast((e as Error).message);
    }
  }
  if (!q.labels.length)
    return (
      <>
        <div className="sec-h">
          <b>标注</b>
          <span>{q.knowledgeStatus === "已核对" ? "逐题核对" : "旧归类"}</span>
        </div>
        <div className="lab">
          <span className="pt">整题</span>
          <dl>
            <dt>主考</dt>
            <dd>
              {q.legacy.tested.map((t) => t.name).join("、") || <span className="faint">无</span>}
            </dd>
            {q.legacy.methods.length > 0 && (
              <>
                <dt>方法</dt>
                <dd className="muted">{q.legacy.methods.map((t) => t.name).join(" · ")}</dd>
              </>
            )}
          </dl>
        </div>
      </>
    );
  return (
    <>
      <div className="sec-h">
        <b>标注</b>
        <span>按小问</span>
        {q.knowledgeStatus === "已核对" && <span className="faint">计分按逐题核对表</span>}
      </div>
      {q.labels.map((l) => (
        <div className="lab" key={l.part}>
          <span className="pt">{l.part}</span>
          <dl>
            <dt>主考</dt>
            <dd>
              {l.tested.length ? (
                l.tested.map((t, i) => (
                  <span key={t.id} title={t.leaf}>
                    {i ? "、" : ""}
                    {t.name}
                  </span>
                ))
              ) : (
                <span className="faint">留空</span>
              )}
            </dd>
            {l.methods.length > 0 && (
              <>
                <dt>方法</dt>
                <dd className="muted">{l.methods.map((t) => t.name).join(" · ")}</dd>
              </>
            )}
            {l.pattern && (
              <>
                <dt>考法</dt>
                <dd className="muted">{l.pattern}</dd>
              </>
            )}
          </dl>
          <div className="meta">
            {l.status === "需复核" ? (
              <span className="st-rev">
                <i className="dot" />
                需复核
              </span>
            ) : l.status === "已复核" ? (
              <span className="st-ok">✓ 已复核</span>
            ) : (
              <span>草稿</span>
            )}
            <span>来源：{l.source}</span>
          </div>
          {!isLanClient && l.status === "需复核" && (
            <div className="cand">
              {l.reason && <div className="why">{l.reason}</div>}
              {l.candidates.map((c) => {
                const take = c.who.includes("甲") ? "甲" : c.who.includes("乙") ? "乙" : null;
                const names = c.tested.map((t) => t.name).join("、") || "留空";
                return (
                  <div className="c" key={c.who.join()}>
                    <span>{c.who.join(" · ")}</span>
                    <div>
                      {names}
                      <small>
                        {c.of ? `模型复核 ${c.votes}/${c.of}` : ""}
                        {c.methods.length
                          ? `${c.of ? " · " : ""}方法 ${c.methods.map((m) => m.name).join("、")}`
                          : ""}
                      </small>
                    </div>
                    <button
                      className="btn sec sm"
                      type="button"
                      onClick={() =>
                        decide(
                          l.part,
                          take
                            ? { part: l.part, take }
                            : { part: l.part, take: "改", tested: c.tested.map((t) => t.id) },
                          names,
                        )
                      }
                    >
                      采用
                    </button>
                  </div>
                );
              })}
              <Suggest
                items={pointItems}
                placeholder="改成其他细点"
                label={`${l.part} 改成其他细点`}
                width="100%"
                onPick={(pid) =>
                  decide(
                    l.part,
                    { part: l.part, take: "改", tested: [pid] },
                    points.find((p) => p.id === pid)?.name ?? pid,
                  )
                }
              />
            </div>
          )}
        </div>
      ))}
    </>
  );
}

/* ───────── 勘误 ───────── */

type TextField = "stem" | "answer" | "analysis";
type Field = TextField | "options" | "score";
const FIELD_NAME: Record<Field, string> = {
  stem: "题干",
  answer: "答案",
  analysis: "解析",
  options: "选项",
  score: "分值",
};

function TypoBox({ q, onDone }: { q: QuestionDetail; onDone: () => void }) {
  const typo = q.typo;
  const [editing, setEditing] = useState(false);
  const [field, setField] = useState<Field>("stem");
  const [text, setText] = useState<Record<TextField, string>>({
    stem: "",
    answer: "",
    analysis: "",
  });
  const [options, setOptions] = useState<NonNullable<QuestionDetail["options"]>>([]);
  const [score, setScore] = useState("");
  const [all, setAll] = useState(false);
  const [busy, setBusy] = useState(false);
  const notes = typo?.state ? [] : (typo?.notes ?? []);
  const originalScore = q.score?.toString() ?? "";
  const edit = () => {
    setText({ stem: q.stem, answer: q.answer ?? "", analysis: q.analysis ?? "" });
    setOptions(q.options ?? []);
    setScore(originalScore);
    setField("stem");
    setEditing(true);
  };
  if (!editing)
    return (
      <div className={notes.length ? "typo" : "typo done"}>
        <div className="h">
          {notes.length > 0 && (
            <span>模型复核时提到可能有笔误{typo?.part !== "整题" ? `（${typo?.part}）` : ""}</span>
          )}
          {typo?.state && (
            <span>
              {typo.state.status === "fixed" ? "已编辑" : "已标为不是笔误"} ·{" "}
              {dayLabel(typo.state.at)}
            </span>
          )}
          <span className="sp" />
          {typo?.state && (
            <button
              className="btn txt sm"
              type="button"
              onClick={() =>
                undoTypo(q.id, typo.state?.fixId)
                  .then(onDone)
                  .catch((e: Error) => toast(e.message))
              }
            >
              {typo.state.status === "fixed" ? "撤销上次编辑" : "撤销"}
            </button>
          )}
          {notes.length > 0 && (
            <button
              className="btn txt sm"
              type="button"
              onClick={async () => {
                try {
                  await fixTypo(q.id, { dismiss: true });
                  onDone();
                  toast("已标为不是笔误", { undo: () => undoTypo(q.id).then(onDone) });
                } catch (e) {
                  toast((e as Error).message);
                }
              }}
            >
              不是笔误
            </button>
          )}
          <button className="btn sec sm" type="button" onClick={edit}>
            {notes.length ? "勘误" : "编辑题目"}
          </button>
        </div>
        {(all ? notes : notes.slice(0, 1)).map((n) => (
          <blockquote key={n}>
            <InlineRich text={n} />
          </blockquote>
        ))}
        {!all && notes.length > 1 && (
          <button className="btn txt sm more" type="button" onClick={() => setAll(true)}>
            另外 {notes.length - 1} 条
          </button>
        )}
      </div>
    );
  const optionsChanged = options.some((o, i) => o.text !== q.options?.[i]?.text);
  const changed =
    text.stem !== q.stem ||
    text.answer !== (q.answer ?? "") ||
    text.analysis !== (q.analysis ?? "") ||
    optionsChanged ||
    score !== originalScore;
  const fields: Field[] = [
    "stem",
    "answer",
    "analysis",
    ...(options.length ? ["options" as const] : []),
    "score",
  ];
  return (
    <div className="typo">
      <div className="h">
        <span className="seg">
          {fields.map((f) => (
            <button key={f} type="button" aria-pressed={field === f} onClick={() => setField(f)}>
              {FIELD_NAME[f]}
            </button>
          ))}
        </span>
      </div>
      {field === "options" ? (
        options.map((o, i) => (
          <label className="edit-option" key={o.key}>
            {o.key}
            <textarea
              spellCheck={false}
              aria-label={`选项 ${o.key}`}
              value={o.text}
              onChange={(e) =>
                setOptions(
                  options.map((item, j) => (j === i ? { ...item, text: e.target.value } : item)),
                )
              }
            />
          </label>
        ))
      ) : field === "score" ? (
        <input
          className="input edit-score"
          type="number"
          min={0}
          step="any"
          aria-label="分值"
          value={score}
          onChange={(e) => setScore(e.target.value)}
        />
      ) : (
        <>
          <textarea
            spellCheck={false}
            aria-label={`${FIELD_NAME[field]}原文`}
            value={text[field]}
            onChange={(e) => setText({ ...text, [field]: e.target.value })}
          />
          <div className="pv">
            <RichText text={text[field]} />
          </div>
        </>
      )}
      <div className="acts">
        <button
          className="btn txt sm"
          type="button"
          disabled={busy}
          onClick={() => setEditing(false)}
        >
          算了
        </button>
        <span className="sp" />
        <button
          className="btn pri sm"
          type="button"
          disabled={busy || !changed}
          onClick={async () => {
            setBusy(true);
            try {
              await fixTypo(q.id, {
                ...(text.stem !== q.stem ? { stem: text.stem } : {}),
                ...(text.answer !== (q.answer ?? "") ? { answer: text.answer || null } : {}),
                ...(text.analysis !== (q.analysis ?? "")
                  ? { analysis: text.analysis || null }
                  : {}),
                ...(optionsChanged ? { options } : {}),
                ...(score !== originalScore ? { score: score === "" ? null : Number(score) } : {}),
              });
              setEditing(false);
              onDone();
              toast("已保存修改", { undo: () => undoTypo(q.id).then(onDone) });
            } catch (e) {
              toast((e as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          保存修改
        </button>
      </div>
    </div>
  );
}
