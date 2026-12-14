import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import type { PlanEdit, WeekPlan, WeekTask } from "@vesper/agent";
import { localDay } from "@vesper/core";
import {
  type Dispatch,
  type ReactNode,
  type SetStateAction,
  useEffect,
  useRef,
  useState,
} from "react";
import { api } from "../api.ts";
import { toggleDaily } from "../data.ts";
import { toast } from "../motion.tsx";
import { queryClient } from "../queries.ts";

type View = "week" | "month";
type Search = { view?: View; date?: string };
type Data = { submitted?: boolean; weeks: WeekPlan[]; dailyDone: { date: string; key: string }[] };
type Edit = (w: WeekPlan, e: PlanEdit, version?: string) => Promise<WeekPlan | undefined>;
const subjects = ["数学", "408", "英语", "其他", "政治"];
const column = (s: string) => (s === "政治" ? "其他" : s);
const weekdays = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];
const shift = (d: string, days: number) =>
  new Date(Date.parse(d) + days * 86400000).toISOString().slice(0, 10);
const weekday = (d: string) => (new Date(d).getUTCDay() + 6) % 7;
const firstDay = (d: string) => shift(d, -weekday(d));
const day = (d: string) => Number(d.slice(8));
const month = (d: string) => Number(d.slice(5, 7));
const md = (d: string) => `${month(d)}/${day(d)}`;
const changeMonth = (d: string, n: number) =>
  new Date(Date.UTC(Number(d.slice(0, 4)), month(d) - 1 + n, 1)).toISOString().slice(0, 10);
const covers = (w: WeekPlan, d: string) => w.start <= d && d <= w.end;
const dailyKey = (t: WeekTask) => `${t.subject}|${t.text}`;
const dailyId = (t: WeekTask, d: string) => `${d}|${dailyKey(t)}`;
const title = (a: string, b: string) =>
  `${month(a)} 月 ${day(a)} 日 – ${month(a) === month(b) ? "" : `${month(b)} 月 `}${day(b)} 日`;

/** 月视图一格很窄：去掉章节号、书名号、括号里的补充，只留这天真正学什么 */
export function briefTask(text: string) {
  const brief = text
    .replace(/\*\*/g, "")
    .replace(/（[^（）]*(?:视频|，|、|分钟)[^（）]*）/g, "")
    .replace(/^《[^》]*》\s*/, "")
    .replace(/^数据结构\s+/, "")
    .replace(
      /^第\s*[\d一二三四五六七八九十]+\s*章(?:\s*[-—]\s*第[\d一二三四五六七八九十]+节)?\s*(?=[^\s（(：:，,复习错题])/,
      "",
    )
    .replace(/^(?:每日|每天)\s*/, "")
    .replace(/^周日小测[：:].*$/, "周日小测")
    .trim();
  return brief || text;
}
/** 「📅 2026-12 第 3 周（12/14–12/20）｜行列式」→ 日期上面已经有了，只留主题 */
export const weekTheme = (title: string) =>
  title.includes("｜") ? title.slice(title.indexOf("｜") + 1).trim() : "";

export function planSearch(s: Record<string, unknown>): Search {
  const date = s.date;
  return {
    view: s.view === "month" ? "month" : "week",
    date:
      typeof date === "string" &&
      /^\d{4}-\d\d-\d\d$/.test(date) &&
      Number.isFinite(Date.parse(date)) &&
      shift(date, 0) === date
        ? date
        : localDay(),
  };
}
export function planDays(view: View, date: string) {
  const start = firstDay(view === "month" ? changeMonth(date, 0) : date);
  const last =
    view === "month" ? shift(firstDay(shift(changeMonth(date, 1), -1)), 6) : shift(start, 6);
  return Array.from({ length: 1 + (Date.parse(last) - Date.parse(start)) / 86400000 }, (_, i) =>
    shift(start, i),
  );
}
function Arrow({ next, label, go }: { next: boolean; label: string; go: () => void }) {
  return (
    <button type="button" className="icon-btn" aria-label={label} onClick={go}>
      <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
        <path
          d={next ? "M6 3l5 5-5 5" : "M10 3L5 8l5 5"}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
        />
      </svg>
    </button>
  );
}

export function PlanPage({ weekFooter }: { weekFooter?: ReactNode }) {
  const { view = "week", date = localDay() } = useSearch({ from: "/plan" });
  const navigate = useNavigate();
  const go = (view: View, date: string) => void navigate({ to: "/plan", search: { view, date } });
  const weekly = view === "week";
  const days = planDays(view, date);
  const from = days[0] as string;
  const to = days.at(-1) as string;
  const query = useQuery({
    queryKey: ["plan", from, to],
    queryFn: ({ signal }) => api<Data>(`/api/plan?from=${from}&to=${to}`, { signal }),
    staleTime: 0,
    refetchOnWindowFocus: true,
    refetchInterval: 60000,
    retry: false,
  });
  const weeks = query.data?.weeks ?? [];
  const done = new Set(query.data?.dailyDone.map(({ date, key }) => `${date}|${key}`));
  const [pending, setPending] = useState(0);
  const [slow, setSlow] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  const target = useRef("");
  const ready = !!query.data;
  useEffect(() => {
    if (!pending) {
      setSlow(false);
      return;
    }
    const timer = setTimeout(() => setSlow(true), 2000);
    return () => clearTimeout(timer);
  }, [pending]);
  useEffect(() => {
    if (!ready || !weekly || target.current !== date) return;
    const row = scroll.current?.querySelector<HTMLElement>(`[data-date="${date}"]`);
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: "center" });
    target.current = "";
  }, [date, weekly, ready]);

  async function write<T>(run: () => Promise<T>) {
    setPending((n) => n + 1);
    try {
      return await run();
    } catch (error) {
      toast((error as Error).message);
      return undefined;
    } finally {
      await Promise.all(
        ["today", "plan"].map((key) => queryClient.invalidateQueries({ queryKey: [key] })),
      );
      setPending((n) => n - 1);
    }
  }
  const edit: Edit = async (w, e, version = w.version) => {
    const result = await write(() =>
      api<{ week: WeekPlan; undo: string }>("/api/plan/edit", {
        method: "POST",
        body: { path: w.path, edits: [e], version },
      }),
    );
    if (!result) return;
    const { week, undo } = result;
    const label =
      e.op === "remove"
        ? "已删除"
        : e.op === "add"
          ? "已添加"
          : e.op === "reflect"
            ? "已保存复盘"
            : e.done !== undefined
              ? "已更新进度"
              : "已修改";
    toast(label, {
      undoKey: undo,
      undo: () => void write(() => api("/api/plan/undo", { method: "POST", body: { undo } })),
    });
    return week;
  };
  const create = () =>
    void write(() => api("/api/plan/week", { method: "POST", body: { start: from } }));
  const move = (n: number) => go(view, weekly ? shift(date, n * 7) : changeMonth(date, n));
  const unit = weekly ? "周" : "月";
  const missing =
    weekly && !weeks.some((w) => covers(w, to)) && (!weeks.length || weeks[0]?.start === from);
  return (
    <div className="page plan-page" ref={scroll}>
      <div className="wrap wide" aria-busy={pending > 0}>
        <header className="ph plan-heading">
          <div>
            <h1>{weekly ? title(from, to) : `${date.slice(0, 4)} 年 ${month(date)} 月`}</h1>
            {weekly &&
              weeks.map(
                (w) =>
                  weekTheme(w.title) && (
                    <div className="small faint" key={w.path}>
                      {weekTheme(w.title)}
                    </div>
                  ),
              )}
          </div>
          <div className="plan-actions">
            <div className="seg">
              {(["week", "month"] as const).map((v) => (
                <button key={v} type="button" aria-pressed={v === view} onClick={() => go(v, date)}>
                  {v === "week" ? "周" : "月"}
                </button>
              ))}
            </div>
            <Arrow label={`上一${unit}`} next={false} go={() => move(-1)} />
            <button className="btn txt" type="button" onClick={() => go(view, localDay())}>
              今天
            </button>
            <Arrow label={`下一${unit}`} next go={() => move(1)} />
          </div>
        </header>
        {slow && <p role="status">正在保存…</p>}
        {query.isPending && <p role="status">正在读取计划…</p>}
        {query.error && (
          <div role="alert">
            {query.error.message}{" "}
            <button type="button" className="btn txt" onClick={() => void query.refetch()}>
              重试
            </button>
          </div>
        )}
        {ready &&
          (weekly ? (
            <>
              {missing && (
                <div className="empty">
                  {!weeks.length && <p>这一周还没有计划</p>}
                  <button type="button" className="btn pri" disabled={pending > 0} onClick={create}>
                    新建这一周
                  </button>
                </div>
              )}
              {!!weeks.length && (
                <WeekTable
                  key={from}
                  weeks={weeks}
                  days={days}
                  done={done}
                  edit={edit}
                  toggle={(t, d) =>
                    void write(() => toggleDaily(dailyKey(t), !done.has(dailyId(t, d)), d))
                  }
                />
              )}
              {weekFooter ??
                (query.data?.submitted && (
                  <Link className="btn txt" to="/review/$week" params={{ week: from }}>
                    看这周的复盘
                  </Link>
                ))}
            </>
          ) : (
            <MonthGrid
              date={date}
              days={days}
              weeks={weeks}
              done={done}
              open={(d) => {
                target.current = d;
                go("week", d);
              }}
            />
          ))}
      </div>
    </div>
  );
}

type Grid = { days: string[]; weeks: WeekPlan[]; done: Set<string> };
export function MonthGrid({
  date,
  days,
  weeks,
  done,
  open,
}: Grid & { date: string; open: (d: string) => void }) {
  return (
    <div className="plan-month">
      {weekdays.map((s) => (
        <span key={s}>{s}</span>
      ))}
      {days.map((d) => {
        const w = weeks.find((w) => covers(w, d));
        const tasks = w?.tasks.filter((t) => t.date === d || t.daily) ?? [];
        const count = tasks.filter((t) => (t.daily ? done.has(dailyId(t, d)) : t.done)).length;
        return (
          <button
            type="button"
            key={d}
            data-out={month(d) !== month(date)}
            aria-current={d === localDay() ? "date" : undefined}
            onClick={() => open(d)}
          >
            <span className="plan-count n">
              <time dateTime={d}>{day(d)}</time>
              {w && (
                <span>
                  {count}/{tasks.length}
                </span>
              )}
            </span>
            {subjects.map((s) => {
              const list = tasks.filter((t) => t.subject === s);
              return (
                list.length > 0 && (
                  <span key={s} title={list.map((t) => t.text).join("\n")}>
                    {s !== "其他" && <span className="faint">{s} </span>}
                    {list.map((t) => briefTask(t.text)).join(" ＋ ")}
                  </span>
                )
              );
            })}
          </button>
        );
      })}
    </div>
  );
}

type Draft = {
  failed?: boolean;
  task?: WeekTask;
  text: string;
  date: string;
  subject: string;
  version: string;
};
const dateOf = (t: WeekTask) => (t.daily ? "daily" : (t.date ?? ""));
const refOf = ({ line, raw }: WeekTask) => ({ line, raw });
function taskText(d: Draft) {
  const text = d.text.trim();
  if (!text) return text;
  if (d.date === "daily") return /每日|每天/.test(text) ? text : `每日 ${text}`;
  return d.task?.daily ? text.replace(/^(每日|每天)\s*/, "") : text;
}

type Drafts = Map<string, Draft>;
type CellProps = {
  drafts: Drafts;
  setDrafts: Dispatch<SetStateAction<Drafts>>;
  w: WeekPlan;
  days: string[];
  done: Set<string>;
  edit: Edit;
  toggle: (t: WeekTask, d: string) => void;
  date: string;
  subject: string;
  tasks: WeekTask[];
  drag: (t: WeekTask | null) => void;
};
function TaskCell({
  w,
  days,
  done,
  edit,
  toggle,
  date,
  subject,
  tasks,
  drag,
  drafts,
  setDrafts,
}: CellProps) {
  const id = `${w.path}|${date}|${subject}`;
  const draft = drafts.get(id);
  const setDraft = (next: Draft | null) =>
    setDrafts((previous) => {
      const copy = new Map(previous);
      if (next) copy.set(id, next);
      else copy.delete(id);
      return copy;
    });
  const saving = useRef(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const add = useRef<HTMLButtonElement>(null);
  const daily = date === "daily";
  const name = daily ? "每天" : date ? `${md(date)} ${subject}` : "没定日期";
  const start = (task?: WeekTask) => {
    if (saving.current || draft) return;
    setDraft(
      task
        ? { task, text: task.text, date: dateOf(task), subject: task.subject, version: w.version }
        : { text: "", date, subject, version: w.version },
    );
  };
  const close = (focus: boolean) => {
    setDraft(null);
    if (focus) requestAnimationFrame(() => add.current?.focus());
  };
  async function save(enter: boolean, remove = false) {
    if (!draft || saving.current) return;
    const { task, version, subject } = draft;
    const text = taskText(draft);
    const daily = draft.date === "daily";
    const date = daily ? null : draft.date || null;
    if (!remove && !text) {
      if (!task && !enter) close(false);
      else toast("任务文字不能为空");
      return;
    }
    if (
      !remove &&
      task &&
      task.text === draft.text &&
      task.subject === subject &&
      dateOf(task) === draft.date
    ) {
      close(enter);
      return;
    }
    const op: PlanEdit = task
      ? remove
        ? { op: "remove", ...refOf(task) }
        : { op: "update", ...refOf(task), text, date, subject }
      : { op: "add", date, text, subject, daily };
    saving.current = true;
    // 冲突后只有主动回车才能用拉回的新版本重试，行号和原文仍须同时匹配。
    const next = await edit(w, op, draft.failed && enter ? w.version : version);
    saving.current = false;
    if (!next) {
      setDraft({ ...draft, failed: true });
      input.current?.focus();
      return;
    }
    if (!task && enter) {
      setDraft({ text: "", date: draft.date, subject, version: next.version });
      input.current?.focus();
    } else close(enter);
  }
  const active = !!draft;
  useEffect(() => {
    if (active) input.current?.focus();
  }, [active]);
  const editor = draft && (
    <fieldset
      aria-label="编辑任务"
      className="plan-edit"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget) && !draft.failed) void save(false);
      }}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || saving.current) return;
        if (e.key === "Escape") {
          e.preventDefault();
          close(true);
        }
        if (e.key === "Enter" && e.target === input.current) {
          e.preventDefault();
          void save(true);
        }
      }}
    >
      <textarea
        className="input"
        ref={input}
        rows={2}
        aria-label="任务文字"
        value={draft.text}
        onChange={(e) => {
          if (!saving.current) setDraft({ ...draft, text: e.target.value });
        }}
      />
      <div>
        <select
          aria-label="任务日期"
          className="input"
          value={draft.date}
          onChange={(e) => setDraft({ ...draft, date: e.target.value })}
        >
          <option value="">没定日期</option>
          <option value="daily">每天</option>
          {days
            .filter((d) => covers(w, d))
            .map((d) => (
              <option key={d} value={d}>
                {md(d)} {weekdays[weekday(d)]}
              </option>
            ))}
        </select>
        <select
          aria-label="任务科目"
          className="input"
          value={draft.subject}
          onChange={(e) => setDraft({ ...draft, subject: e.target.value })}
        >
          {subjects.map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
        {draft.task && (
          <button
            type="button"
            className="btn txt sm"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void save(true, true)}
          >
            删除
          </button>
        )}
      </div>
    </fieldset>
  );
  const editing = (t: WeekTask) => draft?.task?.line === t.line && draft.task.raw === t.raw;
  return (
    <div className="plan-cell" data-subject={subject}>
      {tasks.map((t) =>
        editing(t) ? (
          <div key="editor">{editor}</div>
        ) : (
          <div key={t.line} className="plan-task" data-done={!t.daily && t.done}>
            {!daily && (
              <label className="plan-tick">
                <input
                  type="checkbox"
                  className="chk"
                  aria-label={`完成 ${t.text}`}
                  checked={t.done}
                  onChange={() => void edit(w, { op: "update", ...refOf(t), done: !t.done })}
                />
              </label>
            )}
            <button
              type="button"
              className="plan-text"
              draggable
              onDragStart={(e) => {
                e.dataTransfer.effectAllowed = "move";
                e.dataTransfer.setData("text/plain", t.text);
                drag(t);
              }}
              onDragEnd={() => drag(null)}
              onClick={() => start(t)}
            >
              {(!date || daily || t.subject === "政治") && (
                <span className="faint">{t.subject} </span>
              )}
              {daily ? t.text.replace(/^(每日|每天)\s*/, "") : t.text}
            </button>
            {daily && (
              <div className="plan-checks">
                {days
                  .filter((d) => covers(w, d))
                  .map((d) => (
                    <label key={d} className="plan-tick">
                      {weekdays[weekday(d)]}
                      <input
                        className="chk"
                        type="checkbox"
                        checked={done.has(dailyId(t, d))}
                        aria-label={`${md(d)} 完成 ${t.text}`}
                        onChange={() => toggle(t, d)}
                      />
                    </label>
                  ))}
              </div>
            )}
          </div>
        ),
      )}
      {!tasks.some(editing) && editor}
      <button
        className="icon-btn plan-add"
        type="button"
        ref={add}
        aria-label={`添加${name}任务`}
        onClick={() => start()}
      >
        ＋
      </button>
    </div>
  );
}

type TableProps = Grid & { edit: Edit; toggle: (t: WeekTask, d: string) => void };
export function WeekTable({ weeks, days, done, edit, toggle }: TableProps) {
  const [dragged, setDragged] = useState<{ w: WeekPlan; t: WeekTask } | null>(null);
  const [over, setOver] = useState("");
  // 任务被外部移走、行号改变或休息日跨列切换时，编辑框仍保留原稿。
  const [drafts, setDrafts] = useState<Drafts>(() => new Map());
  const other =
    [...drafts.keys()].some((id) => id.endsWith("|其他")) ||
    weeks.some((w) => w.tasks.some((t) => column(t.subject) === "其他"));
  const columns = subjects.slice(0, other ? 4 : 3);
  const props = { days, done, edit, toggle, drafts, setDrafts };
  const drag = (w: WeekPlan) => (t: WeekTask | null) => {
    setDragged(t ? { w, t } : null);
    setOver("");
  };
  function cell(w: WeekPlan, date: string, subject: string, tasks: WeekTask[], span = 1) {
    const key = `${date}|${subject}`;
    // 跨列时保留两个独立的放置目标，键盘也可以继续在休息的科目加任务。
    const Cell = span ? "td" : "div";
    return (
      <Cell
        key={key}
        colSpan={span || undefined}
        data-subject={subject}
        data-over={over === key}
        onDragOver={(e) => {
          if (dragged?.w.path !== w.path) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
          setOver(key);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver("");
        }}
        onDrop={(e) => {
          e.preventDefault();
          if (dragged?.w.path !== w.path) return;
          const { t, w: original } = dragged;
          const destination = column(t.subject) === subject ? t.subject : subject;
          if (date !== t.date || destination !== t.subject)
            void edit(original, {
              op: "update",
              ...refOf(t),
              date,
              subject: destination,
              ...(t.daily ? { text: t.text.replace(/^(每日|每天)\s*/, "") } : {}),
            });
          drag(w)(null);
        }}
      >
        <TaskCell {...props} w={w} date={date} subject={subject} tasks={tasks} drag={drag(w)} />
      </Cell>
    );
  }
  const strip = (w: WeekPlan, daily: boolean) => (
    <section key={w.path} className="plan-strip">
      <h2>
        {daily ? "每天" : "没定日期"}
        {weeks.length > 1 && (
          <small>
            {md(w.start)}–{md(w.end)}
          </small>
        )}
      </h2>
      <TaskCell
        {...props}
        w={w}
        date={daily ? "daily" : ""}
        subject={daily ? "英语" : "数学"}
        tasks={w.tasks.filter((t) => !t.date && t.daily === daily)}
        drag={drag(w)}
      />
    </section>
  );
  return (
    <>
      {weeks.map((w) => strip(w, true))}
      <table className="plan-table" aria-label="本周任务">
        <thead>
          <tr>
            <th scope="col">日期</th>
            {columns.map((s) => (
              <th scope="col" key={s}>
                {s}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {days.map((d) => {
            const w = weeks.find((w) => covers(w, d));
            const tasks = w?.tasks.filter((t) => t.date === d) ?? [];
            const list = (s: string) => tasks.filter((t) => column(t.subject) === s);
            const span =
              tasks.some((t) => t.subject === "其他") &&
              ["数学", "408"].every(
                (s) => !list(s).length && w?.rest.some((r) => r.subject === s && r.date === d),
              );
            const today = localDay() === d;
            return (
              <tr key={d} data-date={d} tabIndex={-1} aria-current={today ? "date" : undefined}>
                <th scope="row">
                  <time dateTime={d}>
                    {weekdays[weekday(d)]} <span className="n">{md(d)}</span>
                  </time>
                  {today && <b>今天</b>}
                </th>
                {!w ? (
                  <td colSpan={columns.length} />
                ) : span ? (
                  <>
                    {cell(w, d, "其他", list("其他"), 2)}
                    {cell(w, d, "英语", list("英语"))}
                    <td className="plan-rest">
                      {["数学", "408"].map((s) => cell(w, d, s, [], 0))}
                    </td>
                  </>
                ) : (
                  columns.map((s) => cell(w, d, s, list(s)))
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
      {weeks.map((w) => strip(w, false))}
      {weeks.map((w) => (
        <section key={w.path} className="plan-review">
          <h2>
            本周复盘
            {weeks.length > 1 && (
              <small>
                {md(w.start)}–{md(w.end)}
              </small>
            )}
          </h2>
          <div>
            {(["done", "stuck", "next"] as const).map((field) => (
              <Reflection key={field} field={field} w={w} edit={edit} />
            ))}
          </div>
        </section>
      ))}
    </>
  );
}
function Reflection({
  field,
  w,
  edit,
}: {
  field: "done" | "stuck" | "next";
  w: WeekPlan;
  edit: Edit;
}) {
  const value = w.reflection?.[field] ?? "";
  const [draft, setDraft] = useState<{
    version: string;
    text: string;
    original: string;
    failed?: boolean;
  } | null>(null);
  const label = { done: "完成了什么", stuck: "卡在哪里", next: "下周怎么调" }[field];
  return (
    <label>
      {label}
      <textarea
        className="input"
        rows={4}
        value={draft?.text ?? value}
        onChange={(e) =>
          setDraft({
            version: draft?.version ?? w.version,
            text: e.target.value,
            original: draft?.original ?? value,
            failed: !!draft?.failed,
          })
        }
        onKeyDown={(e) => {
          if (e.key === "Escape") setDraft(null);
        }}
        onBlur={async () => {
          if (!draft) return;
          const version = draft.failed && value === draft.original ? w.version : draft.version;
          const ok =
            draft.text === value ||
            (await edit(w, { op: "reflect", field, text: draft.text }, version));
          setDraft((d) => (d !== draft ? d : ok ? null : { ...draft, failed: true }));
        }}
      />
    </label>
  );
}
