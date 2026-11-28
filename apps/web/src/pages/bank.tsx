/**
 * 题库页（docs/m4-sample.html）：完成情况格子、按考点 / 考法 / 方法 / 状态筛题、题目详情、
 * 待处理（需复核、笔误）、题库包导入导出。
 */
import type { BankIndex, BankQuestionRow, PackPreview } from "@vesper/agent";
import { useMemo, useRef, useState } from "react";
import { importPack, packUrl, previewPack, removePack, SUBJECTS, useBank } from "../data.ts";
import { Tabs, toast } from "../motion.tsx";
import { useGoPractice } from "../practice-store.ts";
import { Suggest } from "../suggest.tsx";
import { openQuestion } from "./question-sheet.tsx";

type Tab = "browse" | "todo" | "pack";
type State = "" | "none" | "bad" | "due" | "review";
interface Filter {
  source: "真题" | "习题";
  year: number;
  point: number | null;
  pattern: number | null;
  method: number | null;
  state: State;
}
const EMPTY: Filter = {
  source: "真题",
  year: 0,
  point: null,
  pattern: null,
  method: null,
  state: "",
};

const stored = (k: string, d: string) => {
  try {
    return localStorage.getItem(k) ?? d;
  } catch {
    return d;
  }
};
const store = (k: string, v: string) => {
  try {
    localStorage.setItem(k, v);
  } catch {}
};

export function BankPage() {
  const [subject, setSubjectRaw] = useState(() => stored("vesper-bank-subject", "数学"));
  const setSubject = (s: string) => {
    setSubjectRaw(s);
    store("vesper-bank-subject", s);
  };
  const [tab, setTab] = useState<Tab>("browse");
  const { data, error, isLoading } = useBank(subject);
  return (
    <div className="page">
      <div className="wrap wide">
        <div className="ph">
          <h1>题库</h1>
          <span className="seg">
            {SUBJECTS.map((s) => (
              <button
                key={s.id}
                type="button"
                aria-pressed={subject === s.id}
                onClick={() => setSubject(s.id)}
              >
                {s.label}
              </button>
            ))}
          </span>
          <span className="sp" />
          <Tabs
            label="题库"
            value={tab}
            onChange={setTab}
            tabs={[
              { id: "browse", label: "浏览" },
              {
                id: "todo",
                label: (
                  <>
                    待处理{" "}
                    {data && data.counts.review + data.counts.typo > 0 && (
                      <span className="n sig">{data.counts.review + data.counts.typo}</span>
                    )}
                  </>
                ),
              },
              { id: "pack", label: "题库包" },
            ]}
          />
        </div>
        {error && <p className="muted">{(error as Error).message}</p>}
        {isLoading && <p className="faint">正在读题库…</p>}
        {data && tab === "browse" && <Browse key={subject} data={data} />}
        {data && tab === "todo" && <Todo data={data} />}
        {tab === "pack" && <Pack subject={subject} />}
      </div>
    </div>
  );
}

/* ───────── 浏览 ───────── */

function Browse({ data }: { data: BankIndex }) {
  const [f, setF] = useState<Filter>(EMPTY);
  const [view, setView] = useState<"grid" | "list">("grid");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [more, setMore] = useState(1);
  const goPractice = useGoPractice();

  const real = useMemo(() => data.questions.filter((q) => q.source === "真题"), [data]);
  const source = f.source === "习题" ? data.questions.filter((q) => q.source === "习题") : real;
  const years = useMemo(
    () => [...new Set(real.map((q) => q.year ?? 0))].filter(Boolean).sort((a, b) => b - a),
    [real],
  );
  const active = !!(
    f.year ||
    f.point !== null ||
    f.pattern !== null ||
    f.method !== null ||
    f.state
  );
  const match = (q: BankQuestionRow) => {
    if (f.year && (q.year ?? 0) < f.year) return false;
    if (f.point !== null && !q.tested.includes(f.point)) return false;
    if (f.method !== null && !q.methods.includes(f.method)) return false;
    if (f.pattern !== null && !q.patterns.includes(f.pattern)) return false;
    if (f.state === "none" && q.count) return false;
    if (f.state === "bad" && q.last !== "bad") return false;
    if (f.state === "due" && !q.due) return false;
    if (f.state === "review" && !q.review) return false;
    return true;
  };
  const hits = source.filter(match);
  const done = source.filter((q) => q.count).length;

  // 候选：只列本科目真有题的，右边写题数
  const items = useMemo(() => {
    const count = (key: "tested" | "methods" | "patterns") => {
      const m = new Map<number, number>();
      for (const q of data.questions) for (const i of q[key]) m.set(i, (m.get(i) ?? 0) + 1);
      return m;
    };
    const t = count("tested");
    const me = count("methods");
    const pa = count("patterns");
    return {
      point: [...t.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([i, n]) => ({
          value: String(i),
          label: data.points[i]?.name ?? "",
          hint: `${n} 题`,
          keys: [data.points[i]?.leaf ?? ""],
        })),
      method: [...me.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([i, n]) => ({
          value: String(i),
          label: data.points[i]?.name ?? "",
          hint: `${n} 题`,
          keys: [data.points[i]?.leaf ?? ""],
        })),
      pattern: [...pa.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([i, n]) => ({
          value: String(i),
          label: data.patterns[i]?.name ?? "",
          hint: `${n} 题`,
        })),
    };
  }, [data]);

  const papers = useMemo(() => {
    const m = new Map<string, BankQuestionRow[]>();
    for (const q of real) {
      const k = q.paper ?? "";
      m.set(k, [...(m.get(k) ?? []), q]);
    }
    return [...m.entries()]
      .map(([paper, qs]) => ({
        paper,
        year: qs[0]?.year ?? 0,
        qs: qs.sort((a, b) => num(a.number) - num(b.number)),
      }))
      .sort((a, b) => b.year - a.year || a.paper.localeCompare(b.paper));
  }, [real]);

  const toggle = (id: string) =>
    setPicked((p) => {
      const n = new Set(p);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const chip = (k: "point" | "pattern" | "method", label: string) => {
    const v = f[k];
    if (v === null) return null;
    const name = k === "pattern" ? data.patterns[v]?.name : data.points[v]?.name;
    return (
      <span className="chip-f" key={k}>
        {label}：{name}
        <button type="button" aria-label={`去掉${label}`} onClick={() => setF({ ...f, [k]: null })}>
          ✕
        </button>
      </span>
    );
  };
  const listView = f.source === "习题" || view === "list";
  return (
    <>
      <div className="filters">
        <span className="seg">
          {(["真题", "习题"] as const).map((s) => (
            <button
              key={s}
              type="button"
              aria-pressed={f.source === s}
              onClick={() => setF({ ...f, source: s })}
            >
              {s}
            </button>
          ))}
        </span>
        <select
          className="select"
          aria-label="年份"
          value={f.year}
          onChange={(e) => setF({ ...f, year: Number(e.target.value) })}
        >
          <option value={0}>全部年份</option>
          {years[0] && <option value={years[0] - 4}>近 5 年</option>}
          {years[0] && <option value={years[0] - 9}>近 10 年</option>}
          {years[0] && <option value={years[0] - 19}>近 20 年</option>}
        </select>
        <Suggest
          items={items.point}
          placeholder="考点"
          label="按主考点筛"
          width={150}
          onPick={(v) => setF({ ...f, point: Number(v) })}
        />
        <Suggest
          items={items.pattern}
          placeholder="考法"
          label="按考法筛"
          width={150}
          onPick={(v) => setF({ ...f, pattern: Number(v) })}
        />
        <Suggest
          items={items.method}
          placeholder="方法"
          label="按方法筛"
          width={150}
          onPick={(v) => setF({ ...f, method: Number(v) })}
        />
        <select
          className="select"
          aria-label="状态"
          value={f.state}
          onChange={(e) => setF({ ...f, state: e.target.value as State })}
        >
          <option value="">全部状态</option>
          <option value="none">没做过</option>
          <option value="bad">上次做错</option>
          <option value="due">错题到期</option>
          <option value="review">需复核</option>
        </select>
        {chip("point", "考点")}
        {chip("pattern", "考法")}
        {chip("method", "方法")}
      </div>
      <div className="fsum">
        <span>
          <b className="n">{source.length.toLocaleString()}</b>题
        </span>
        <span>
          已做 <b className="n">{done.toLocaleString()}</b>
        </span>
        {active && (
          <span>
            筛出 <b className="n">{hits.length.toLocaleString()}</b>
          </span>
        )}
        <span className="sp" />
        {active && hits.length > 0 && (
          <button
            className="btn txt sm"
            type="button"
            onClick={() => setPicked(new Set(hits.slice(0, 30).map((q) => q.id)))}
          >
            选中筛出的{hits.length > 30 ? "前 30 道" : ""}
          </button>
        )}
        {f.source === "真题" && (
          <span className="seg">
            <button type="button" aria-pressed={view === "grid"} onClick={() => setView("grid")}>
              格子
            </button>
            <button type="button" aria-pressed={view === "list"} onClick={() => setView("list")}>
              列表
            </button>
          </span>
        )}
      </div>
      {!listView ? (
        <>
          <div className="grid">
            {papers.map((p) => (
              <div className="grow" key={p.paper}>
                <button
                  className="y"
                  type="button"
                  title="选中这一卷没做过的"
                  onClick={() =>
                    setPicked((s) => {
                      const n = new Set(s);
                      for (const q of p.qs) if (!q.count) n.add(q.id);
                      return n;
                    })
                  }
                >
                  {p.paper.replace(/\s.*$/, "") || p.paper}
                </button>
                <div className="cells">
                  {p.qs.map((q, i) => (
                    <BankCell
                      key={q.id}
                      q={q}
                      gap={i > 0 && p.qs[i - 1]?.type !== q.type}
                      dim={active && !match(q)}
                      picked={picked.has(q.id)}
                      onClick={(e) => {
                        if (e.metaKey || e.ctrlKey || e.shiftKey) toggle(q.id);
                        else openQuestion(q.id);
                      }}
                    />
                  ))}
                </div>
                <span className="rs n">
                  {p.qs.filter((q) => q.count).length}/{p.qs.length}
                </span>
              </div>
            ))}
          </div>
          <div className="bank-legend">
            <span>
              <i className="q" />
              没做
            </span>
            <span>
              <i className="q ok" />
              做对
            </span>
            <span>
              <i className="q half" />
              部分对
            </span>
            <span>
              <i className="q bad" />
              做错
            </span>
            <span>
              <i className="q due" />
              错题到期
            </span>
            <span>
              <i className="q rev" />
              需复核
            </span>
          </div>
        </>
      ) : (
        <>
          <table className="qlist">
            <thead>
              <tr>
                <th>题</th>
                <th>题型</th>
                <th>主考点</th>
                <th>考法</th>
                <th>状态</th>
              </tr>
            </thead>
            <tbody>
              {hits.slice(0, more * 100).map((q) => (
                <tr
                  key={q.id}
                  className={`r${picked.has(q.id) ? " pick" : ""}`}
                  onClick={(e) => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey) toggle(q.id);
                    else openQuestion(q.id);
                  }}
                >
                  <td className="n">
                    <button type="button" className="rowbtn">
                      {q.source === "真题"
                        ? `${q.paper ?? ""} 第 ${q.number} 题`
                        : `${q.book ?? ""} ${q.number ?? ""}`}
                    </button>
                  </td>
                  <td>{q.type}</td>
                  <td>
                    {q.tested.map((i) => data.points[i]?.name).join("、") || (
                      <span className="faint">—</span>
                    )}
                  </td>
                  <td className="muted">
                    {q.patterns.map((i) => data.patterns[i]?.name).join("；")}
                  </td>
                  <td className="st">
                    <Status q={q} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {hits.length > more * 100 && (
            <button className="btn txt sm more" type="button" onClick={() => setMore(more + 1)}>
              再显示 100 道（还有 {hits.length - more * 100}）
            </button>
          )}
          {!hits.length && <p className="faint empty">没有符合条件的题</p>}
        </>
      )}
      {picked.size > 0 && (
        <div className="selbar">
          <span>
            已选 <b className="n">{picked.size}</b> 题
          </span>
          <span className="sp" />
          <button className="btn txt sm" type="button" onClick={() => setPicked(new Set())}>
            清空
          </button>
          <button
            className="btn pri sm"
            type="button"
            onClick={() =>
              goPractice({ ids: [...picked], subject: data.subject, title: "题库选题" })
            }
          >
            开始练习
          </button>
        </div>
      )}
    </>
  );
}

const num = (n: string | null) => {
  const m = /\d+/.exec(n ?? "");
  return m ? Number(m[0]) : 9999;
};

const MARK_TEXT = { ok: "做对", half: "部分对", bad: "做错" } as const;

export function BankCell({
  q,
  gap,
  dim,
  picked,
  onClick,
}: {
  q: BankQuestionRow;
  gap: boolean;
  dim: boolean;
  picked: boolean;
  onClick: (e: React.MouseEvent) => void;
}) {
  const number = (q.number ?? "").trim().replace(/^0+(?=\d)/, "");
  const subpart = /^(.+?)\s*[(（]\s*(\d+)\s*[)）]$/.exec(number);
  const cls = [
    "q",
    subpart ? "q-subpart" : "",
    q.last ?? "",
    q.due ? "due" : "",
    q.review ? "rev" : "",
    dim ? "dim" : "",
    picked ? "pick" : "",
  ]
    .filter(Boolean)
    .join(" ");
  const label = `${q.paper} 第 ${q.number} 题，${q.last ? MARK_TEXT[q.last] : "没做"}${q.count > 1 ? `，做过 ${q.count} 次` : ""}${q.due ? "，错题到期" : ""}${q.review ? "，有需复核的小问" : ""}`;
  return (
    <>
      {gap && <i className="gap" />}
      <button className={cls} type="button" aria-label={label} title={label} onClick={onClick}>
        <span className="q-number">{subpart?.[1] ?? number}</span>
        {subpart && <span className="q-subnumber">({subpart[2]})</span>}
      </button>
    </>
  );
}

function Status({ q }: { q: BankQuestionRow }) {
  return (
    <>
      {q.last === "ok" ? (
        <>
          <span className="mk ok">✓</span>做对
        </>
      ) : q.last === "bad" ? (
        <>
          <span className="mk bad">✗</span>做错
        </>
      ) : q.last === "half" ? (
        <>
          <span className="mk">½</span>部分对
        </>
      ) : (
        <span className="faint">没做</span>
      )}
      {q.due && <span className="sig"> · 到期</span>}
      {q.review && <span className="sig"> · 需复核</span>}
    </>
  );
}

/* ───────── 待处理 ───────── */

function Todo({ data }: { data: BankIndex }) {
  const [mode, setMode] = useState<"review" | "typo">(data.counts.review ? "review" : "typo");
  const list = data.questions.filter((q) => (mode === "review" ? q.review : q.typo));
  return (
    <>
      <span className="seg" style={{ marginBottom: 10 }}>
        <button type="button" aria-pressed={mode === "review"} onClick={() => setMode("review")}>
          需复核 <span className="n">{data.counts.review}</span>
        </button>
        <button type="button" aria-pressed={mode === "typo"} onClick={() => setMode("typo")}>
          笔误 <span className="n">{data.counts.typo}</span>
        </button>
      </span>
      <div className="todo-list">
        {list.map((q) => (
          <button className="it" type="button" key={q.id} onClick={() => openQuestion(q.id)}>
            <b>
              {q.source === "真题"
                ? `${q.paper} 第 ${q.number} 题`
                : `${q.book ?? ""} ${q.number ?? ""}`}
            </b>
            <span>
              {q.type}
              {q.tested.length ? ` · ${q.tested.map((i) => data.points[i]?.name).join("、")}` : ""}
            </span>
            <em>{mode === "review" ? "复核" : "勘误"} ›</em>
          </button>
        ))}
        {!list.length && (
          <p className="faint empty">
            {mode === "review" ? "没有需复核的小问了" : "笔误都处理完了"}
          </p>
        )}
      </div>
    </>
  );
}

/* ───────── 题库包 ───────── */

function Pack({ subject }: { subject: string }) {
  const [subs, setSubs] = useState<Set<string>>(new Set([subject]));
  const [labels, setLabels] = useState(true);
  const [adapted, setAdapted] = useState(true);
  const [preview, setPreview] = useState<(PackPreview & { file: string }) | null>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const counts = SUBJECTS.map((s) => ({ ...s }));
  async function pick(file: File | undefined) {
    if (!file) return;
    setBusy(true);
    try {
      setPreview({ ...(await previewPack(file)), file: file.name });
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
      if (input.current) input.current.value = "";
    }
  }
  return (
    <div className="pack">
      <section>
        <h3>导出</h3>
        {counts.map((s) => (
          <label className="opt-row" key={s.id}>
            <input
              type="checkbox"
              className="chk"
              checked={subs.has(s.id)}
              onChange={(e) => {
                const n = new Set(subs);
                if (e.target.checked) n.add(s.id);
                else n.delete(s.id);
                setSubs(n);
              }}
            />
            {s.label}
          </label>
        ))}
        <div className="opt-sep" />
        <label className="opt-row">
          <input
            type="checkbox"
            className="chk"
            checked={labels}
            onChange={(e) => setLabels(e.target.checked)}
          />
          按小问的标注和复核状态
        </label>
        <label className="opt-row">
          <input
            type="checkbox"
            className="chk"
            checked={adapted}
            onChange={(e) => setAdapted(e.target.checked)}
          />
          会话里改编的题（带改编出处）
        </label>
        <div style={{ marginTop: 16 }}>
          <a
            className={`btn sec${subs.size ? "" : " off"}`}
            href={subs.size ? packUrl([...subs], labels, adapted) : undefined}
            aria-disabled={!subs.size}
            download
            onClick={() => subs.size && toast("正在打包，打好会弹出保存位置")}
          >
            导出题库包
          </a>
        </div>
      </section>
      <section>
        <h3>导入</h3>
        <button
          className="drop"
          type="button"
          onClick={() => input.current?.click()}
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            void pick(e.dataTransfer.files[0]);
          }}
        >
          {busy ? "正在读…" : preview ? preview.file : "选择或拖入 .vpack 文件"}
        </button>
        <input
          ref={input}
          type="file"
          accept=".vpack,.zip,application/zip"
          hidden
          onChange={(e) => void pick(e.target.files?.[0])}
        />
        {preview && (
          <>
            <dl className="kv">
              <dt>包</dt>
              <dd className="t">{preview.name}</dd>
              <dt>题目</dt>
              <dd>{preview.questions.toLocaleString()}</dd>
              <dt>新增</dt>
              <dd>{preview.added.toLocaleString()}</dd>
              <dt>本机已有（按卷和题号对上）</dt>
              <dd>{preview.existing.toLocaleString()}</dd>
              <dt>按小问的标注</dt>
              <dd>{preview.labels.toLocaleString()}</dd>
              <dt>你复核过的，保留你的</dt>
              <dd>{preview.keepReviewed.toLocaleString()}</dd>
              <dt>改编题，保留出处</dt>
              <dd>{preview.adapted.toLocaleString()}</dd>
            </dl>
            <button
              className="btn pri"
              type="button"
              onClick={async () => {
                try {
                  const r = await importPack();
                  setPreview(null);
                  toast(`已导入：新增 ${r.added} 题，更新标注 ${r.labels} 条（导入前已备份）`, {
                    undo: () =>
                      removePack(r.packId).then((x) => toast(`已删掉新增的 ${x.removed} 题`)),
                  });
                } catch (e) {
                  toast((e as Error).message);
                }
              }}
            >
              导入 {preview.questions.toLocaleString()} 题
            </button>
          </>
        )}
      </section>
    </div>
  );
}
