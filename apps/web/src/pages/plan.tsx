import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import type { PlanEdit, WeekPlan, WeekTask } from "@vesper/agent";
import { briefTask, localDay } from "@vesper/core";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { api } from "../api.ts";
import { toggleDaily } from "../data.ts";
import { prefersReduced, toast } from "../motion.tsx";
import { planWrites } from "../plan-writes.ts";
import { queryClient } from "../queries.ts";

type View = "week" | "month";
type Search = { view?: View; date?: string };
type Data = { submitted?: boolean; weeks: WeekPlan[]; dailyDone: { date: string; key: string }[] };
type Edit = (w: WeekPlan, e: PlanEdit, version?: string) => Promise<WeekPlan | undefined>;
const subjects = ["数学", "408", "英语", "其他", "政治"];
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

function focusDay(row: HTMLElement | null | undefined) {
  row?.focus({ preventScroll: true });
  row?.scrollIntoView({
    block: "center",
    behavior: prefersReduced() ? "instant" : "smooth",
  });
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
    focusDay(row);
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
    const { path } = w;
    const result = await write(() =>
      planWrites.run(async () => {
        const own = planWrites.rebase(path, version, e);
        const saved = await api<{ week: WeekPlan; undo: string }>("/api/plan/edit", {
          method: "POST",
          body: { path, edits: [own.edit], version: own.version },
          // 后面的写入在排队，不能一直等。
          timeoutMs: 15000,
          action: "保存计划",
        });
        planWrites.record(path, own.version, saved.week);
        return saved;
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
      undo: () =>
        void write(() =>
          planWrites.run(async () => {
            const from = planWrites.latest(path, week.version)?.version ?? week.version;
            const restored = await api<{ week?: WeekPlan }>("/api/plan/undo", {
              method: "POST",
              body: { undo },
              timeoutMs: 15000,
              action: "撤销",
            });
            if (restored.week) planWrites.record(path, from, restored.week);
          }),
        ),
    });
    return week;
  };
  const create = () =>
    void write(() => api("/api/plan/week", { method: "POST", body: { start: from } }));
  const move = (n: number) => go(view, weekly ? shift(date, n * 7) : changeMonth(date, n));
  const unit = weekly ? "周" : "月";
  const footer =
    weekFooter ??
    (query.data?.submitted && (
      <Link className="plan-review-link" to="/review/$week" params={{ week: from }}>
        看本周回顾 <span aria-hidden="true">→</span>
      </Link>
    ));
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
              {weeks.length ? (
                <WeekTable
                  key={from}
                  weekFooter={footer}
                  weeks={weeks}
                  days={days}
                  done={done}
                  edit={edit}
                  toggle={(t, d) =>
                    void write(() => toggleDaily(dailyKey(t), !done.has(dailyId(t, d)), d))
                  }
                />
              ) : (
                footer
              )}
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
function dayPlan(weeks: WeekPlan[], date: string, done: Set<string>) {
  const w = weeks.find((w) => covers(w, date));
  const tasks = w
    ? [...w.tasks.filter((t) => t.date === date), ...w.tasks.filter((t) => t.daily)]
    : [];
  const checked = (t: WeekTask) => (t.daily ? done.has(dailyId(t, date)) : t.done);
  return { w, date, tasks, checked, count: tasks.filter(checked).length };
}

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
        <span key={s}>{s.slice(1)}</span>
      ))}
      {days.map((d) => {
        const { w, tasks, count, checked } = dayPlan(weeks, d, done);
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
            {tasks.slice(0, 3).map((t) => (
              <span key={t.line} className="plan-brief" title={t.text} data-done={checked(t)}>
                {briefTask(t.text)}
              </span>
            ))}
            {tasks.length > 3 && <span className="plan-more">还有 {tasks.length - 3} 项</span>}
          </button>
        );
      })}
    </div>
  );
}

function Checkmark({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r="8" fill="var(--signal-fill)" />
      <path
        d="m4.4 8.2 2.4 2.5 4.9-5.5"
        fill="none"
        stroke="var(--raised)"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function SegmentRing({ count, total }: { count: number; total: number }) {
  if (total && count === total) return <Checkmark size={22} />;
  const step = 1 / Math.max(1, total);
  const gap = total > 1 ? Math.min(0.035, step / 4) : 0;
  const angles = Array.from({ length: total || 1 }, (_, i) => (i * step + gap) * 360 - 90);
  return (
    <svg width="22" height="22" viewBox="0 0 22 22" fill="none" aria-hidden="true">
      {angles.map((angle, i) => (
        <circle
          key={angle}
          cx="11"
          cy="11"
          r="9.75"
          pathLength="1"
          transform={`rotate(${angle} 11 11)`}
          stroke={i < count ? "var(--signal-fill)" : "var(--rule2)"}
          strokeWidth={total ? Math.min(2.5, 22 * step) : 1.25}
          strokeLinecap="round"
          strokeDasharray={`${step - 2 * gap} 1`}
        />
      ))}
    </svg>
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

type EditorProps = {
  w: WeekPlan;
  days: string[];
  edit: Edit;
  draft: Draft;
  setDraft: (draft: Draft) => void;
  close: (focus: boolean) => void;
};

function TaskEditor({ w, days, edit, draft, setDraft, close }: EditorProps) {
  const saving = useRef(false);
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    input.current?.focus();
  }, []);
  async function save(enter: boolean, remove = false) {
    if (saving.current) return;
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
    if (!next) {
      saving.current = false;
      setDraft({ ...draft, failed: true });
      input.current?.focus();
      return;
    }
    // 存好后编辑框要等下一次渲染才撤下，这期间失焦不能再存一次。
    if (!task && enter) {
      saving.current = false;
      setDraft({ text: "", date: draft.date, subject, version: next.version });
      input.current?.focus();
    } else close(enter);
  }
  return (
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
        rows={1}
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
          <option value="">待安排</option>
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
}

type TableProps = Grid & {
  edit: Edit;
  toggle: (t: WeekTask, d: string) => void;
  weekFooter?: ReactNode;
};
type DayProps = Pick<TableProps, "days" | "edit" | "toggle"> & {
  w: WeekPlan;
  date: string;
  tasks: WeekTask[];
  checked: (t: WeekTask) => boolean;
  drag: (t: WeekTask | null) => void;
};

function TaskText({ text }: { text: string }) {
  const note = text.match(/(?:（[^（）]*）|\([^()]*\))$/)?.[0];
  return note ? (
    <>
      {text.slice(0, -note.length)}
      <span className="faint">{note}</span>
    </>
  ) : (
    text
  );
}

function DayTasks({ w, days, date, tasks, checked, edit, toggle, drag }: DayProps) {
  const add = useRef<HTMLButtonElement>(null);
  const [drafts, setDrafts] = useState(() => new Map<string, Draft>());
  const setDraft = (id: string, next: Draft | null) =>
    setDrafts((previous) => {
      const copy = new Map(previous);
      if (next) copy.set(id, next);
      else copy.delete(id);
      return copy;
    });

  // 行号或原文变了也保留同一个编辑框。不同任务的失焦保存互不覆盖。
  const rows = new Map<string, WeekTask | undefined>();
  for (const t of tasks) rows.set(`${t.line}|${t.raw}`, t);
  for (const id of drafts.keys()) if (!rows.has(id)) rows.set(id, undefined);
  return (
    <div className="plan-tasks">
      {date && !rows.size && <span className="plan-rest">休息</span>}
      {Array.from(rows, ([id, t]) => {
        const draft = drafts.get(id);
        if (draft)
          return (
            <TaskEditor
              key={id}
              w={w}
              days={days}
              edit={edit}
              draft={draft}
              setDraft={(next) => setDraft(id, next)}
              close={(focus) => {
                setDraft(id, null);
                if (!focus) return;
                requestAnimationFrame(() => {
                  // 编辑框撤下后焦点落空才接管。已经在写别处的不抢。
                  if (document.activeElement === document.body) add.current?.focus();
                });
              }}
            />
          );
        if (!t) return null;
        const complete = checked(t);
        return (
          <div key={t.line} className="plan-task" data-done={complete}>
            <label className="plan-tick">
              <input
                type="checkbox"
                aria-label={`${t.daily ? `${md(date)} ` : ""}完成 ${t.text}`}
                checked={complete}
                onChange={() =>
                  t.daily
                    ? toggle(t, date)
                    : void edit(w, { op: "update", ...refOf(t), done: !t.done })
                }
              />
              {complete ? (
                <Checkmark size={16} />
              ) : (
                <svg width="16" height="16" aria-hidden="true">
                  <circle
                    cx="8"
                    cy="8"
                    r="7.25"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.25"
                  />
                </svg>
              )}
            </label>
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
              onClick={() =>
                setDraft(id, {
                  task: t,
                  text: t.text,
                  date: dateOf(t),
                  subject: t.subject,
                  version: w.version,
                })
              }
            >
              <TaskText text={t.text} />
            </button>
            <span className="plan-subject">{t.subject}</span>
          </div>
        );
      })}
      {!drafts.has("add") && (
        <button
          className="plan-add"
          type="button"
          ref={add}
          aria-label={`添加${date ? md(date) : "待安排"}任务`}
          onClick={() => setDraft("add", { text: "", date, subject: "数学", version: w.version })}
        >
          ＋ 添加
        </button>
      )}
    </div>
  );
}

export function WeekTable({ weeks, days, done, edit, toggle, weekFooter }: TableProps) {
  const [dragged, setDragged] = useState<{ w: WeekPlan; t: WeekTask; from: string } | null>(null);
  const [over, setOver] = useState("");
  const plans = days.map((date) => dayPlan(weeks, date, done));
  const list = useRef<HTMLDivElement>(null);
  const drag = (w: WeekPlan, from: string) => (t: WeekTask | null) => {
    setDragged(t ? { w, t, from } : null);
    setOver("");
  };
  const range = (w: WeekPlan) =>
    weeks.length > 1 && (
      <small>
        {md(w.start)}–{md(w.end)}
      </small>
    );
  const today = localDay();
  return (
    <div className="plan-week" ref={list}>
      <div className="plan-progress">
        {plans.map(({ date, tasks, count }, i) => (
          <button
            key={date}
            type="button"
            aria-label={`${md(date)} ${weekdays[i]}，完成 ${count} 项，共 ${tasks.length} 项`}
            aria-current={today === date ? "date" : undefined}
            onClick={() => focusDay(list.current?.querySelector(`[data-date="${date}"]`))}
          >
            {weekdays[i]?.slice(1)}
            <SegmentRing count={count} total={tasks.length} />
          </button>
        ))}
      </div>
      {plans.map(({ w, date, tasks, checked }, i) => (
        <section
          key={date}
          className="plan-day"
          data-date={date}
          tabIndex={-1}
          aria-label={`${md(date)} ${weekdays[i]}`}
          aria-current={today === date ? "date" : undefined}
          data-over={over === date}
          onDragOver={(e) => {
            if (!dragged || dragged.w.path !== w?.path || dragged.from === date) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = "move";
            setOver(date);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver("");
          }}
          onDrop={(e) => {
            e.preventDefault();
            if (!dragged || dragged.w.path !== w?.path || dragged.from === date) return;
            const { t, w: original } = dragged;
            void edit(original, {
              op: "update",
              ...refOf(t),
              date,
              ...(t.daily ? { text: t.text.replace(/^(每日|每天)\s*/, "") } : {}),
            });
            setDragged(null);
            setOver("");
          }}
        >
          <time dateTime={date}>
            <span className="n">{day(date)}</span>
            {today === date ? "今天" : weekdays[i]}
          </time>
          {w ? (
            <DayTasks
              key={w.path}
              w={w}
              days={days}
              date={date}
              tasks={tasks}
              checked={checked}
              edit={edit}
              toggle={toggle}
              drag={drag(w, date)}
            />
          ) : (
            <span className="plan-rest">休息</span>
          )}
        </section>
      ))}
      {/* 没有不定日期的任务时整段不显示；要改成不定日期，在编辑时的日期下拉里选 */}
      {weeks
        .filter((w) => w.tasks.some((t) => !t.date && !t.daily))
        .map((w) => (
          <section key={w.path} className="plan-day">
            <h2>待安排{range(w)}</h2>
            <DayTasks
              w={w}
              days={days}
              date=""
              tasks={w.tasks.filter((t) => !t.date && !t.daily)}
              checked={(t) => t.done}
              edit={edit}
              toggle={toggle}
              drag={drag(w, "")}
            />
          </section>
        ))}
      {weeks.map((w, i) => (
        <section key={w.path} className="plan-review">
          <h2>本周回顾{range(w)}</h2>
          {i === 0 && weekFooter}
          <div className="plan-fields">
            {(["done", "stuck", "next"] as const).map((field) => (
              <Reflection key={field} field={field} w={w} edit={edit} />
            ))}
          </div>
        </section>
      ))}
    </div>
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
  const saving = useRef<typeof draft>(null);
  const label = { done: "完成了什么", stuck: "卡在哪里", next: "下周怎么调" }[field];
  return (
    <label>
      {label}
      <textarea
        aria-label={label}
        rows={1}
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
          if (!draft || saving.current === draft) return;
          saving.current = draft;
          const version = draft.failed && value === draft.original ? w.version : draft.version;
          const ok =
            draft.text === value ||
            (await edit(w, { op: "reflect", field, text: draft.text }, version));
          if (saving.current === draft) saving.current = null;
          setDraft((d) => (d !== draft ? d : ok ? null : { ...draft, failed: true }));
        }}
      />
      {!(draft?.text ?? value) && (
        <span className="plan-dash" aria-hidden="true">
          —
        </span>
      )}
    </label>
  );
}
