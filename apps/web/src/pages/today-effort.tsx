import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import type { TimeItem } from "@vesper/agent";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { api, isLanClient } from "../api.ts";
import { toast } from "../motion.tsx";
import { queryClient } from "../queries.ts";
import { KickoffButton } from "./practice.tsx";

type Pending = { id: string; mode: "check" | "kickoff" | "weekly"; subject: string };
export interface Effort {
  date: string;
  minimum: boolean;
  keys: string[];
  serverTime: number;
  items: (TimeItem & { verified: number; unverified: number })[];
  running: { id: string; subject: string; startedAt: number } | null;
  pending: Pending[];
}
type Weekly = {
  weekStart: string;
  set: { id: string; status: string } | null;
  minutes: number | null;
  isDue: boolean;
  wordsDone: boolean;
  makeup: string | null;
  makeupWordsDone: boolean;
  isMakeup: boolean;
};
const recent = { staleTime: 0, refetchOnWindowFocus: true, refetchInterval: 60000, retry: false };
export function useEffort() {
  return useQuery({
    queryKey: ["today", "effort"],
    queryFn: ({ signal }) => api<Effort>("/api/effort/today", { signal }),
    ...recent,
  });
}
const refresh = () => queryClient.invalidateQueries({ queryKey: ["today"] });

export function elapsed(start: number, serverTime: number, received: number, now: number) {
  const seconds = Math.max(0, Math.floor((serverTime - start + now - received) / 1000));
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((v) => String(v).padStart(2, "0"))
    .join(":");
}
function Clock({
  start,
  serverTime,
  received,
}: {
  start: number;
  serverTime: number;
  received: number;
}) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    let last = Date.now();
    const tick = () => {
      const current = Date.now();
      if (Math.abs(current - last) > 3000) void refresh();
      last = current;
      setNow(current);
    };
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <span role="timer" className="n">
      {elapsed(start, serverTime, received, now)}
    </span>
  );
}

function settingsOf(items: TimeItem[]) {
  return items.map(({ name, minutes }) => ({ name, minutes }));
}

function putItems(items: TimeItem[], expected: TimeItem[]) {
  return api("/api/effort/items", { method: "PUT", body: { items, expected } });
}

// 连续点改时先读最新项目，只有本项仍是打开时的值才更新。服务端在事务内再核对整组。
let targetWrites = Promise.resolve();
function saveTarget(subject: string, original: number, value: number) {
  targetWrites = targetWrites.then(async () => {
    try {
      const expected = settingsOf((await api<Effort>("/api/effort/today")).items);
      const item = expected.find((i) => i.name === subject);
      if (item?.minutes === value) return;
      if (item?.minutes !== original) throw new Error("目标被别处改过了，请再设一次");
      await putItems(
        expected.map((i) => (i === item ? { ...i, minutes: value } : i)),
        expected,
      );
    } catch (e) {
      toast((e as Error).message);
    } finally {
      await refresh();
    }
  });
  return targetWrites;
}

function stepMinutes(
  e: KeyboardEvent<HTMLInputElement>,
  value: string,
  change: (next: string) => void,
) {
  if (e.nativeEvent.isComposing || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
  e.preventDefault();
  const next = Number(value) + (e.key === "ArrowUp" ? 5 : -5);
  change(String(Math.min(600, Math.max(0, next))));
}

export function Target({ subject, target }: { subject: string; target: number }) {
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const editing = useRef<number | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const active = draft !== null;
  useEffect(() => {
    if (active) {
      input.current?.focus();
      input.current?.select();
    }
  }, [active]);
  if (isLanClient) return <> / {target}</>;
  async function end(cancel: boolean, focus: boolean) {
    const original = editing.current;
    if (original === null) return;
    editing.current = null;
    setDraft(null);
    if (focus) requestAnimationFrame(() => button.current?.focus());
    if (cancel || draft === null || (draft.trim() && Number(draft) === original)) return;
    const value = Number(draft);
    if (!draft.trim() || !Number.isInteger(value) || value < 0 || value > 600) {
      toast("目标分钟数不对");
      return;
    }
    setBusy(true);
    try {
      await saveTarget(subject, original, value);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      {" "}
      /{" "}
      {draft === null ? (
        <button
          ref={button}
          type="button"
          className="btn txt sm n effort-target"
          aria-label={`${subject}目标 ${target} 分钟`}
          aria-disabled={busy}
          onClick={() => {
            if (!busy) {
              editing.current = target;
              setDraft(String(target));
            }
          }}
        >
          <span>{busy ? "…" : target}</span>
        </button>
      ) : (
        <input
          ref={input}
          className="input n effort-target"
          aria-label={`${subject}目标分钟数`}
          type="number"
          inputMode="numeric"
          min={0}
          max={600}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => void end(false, false)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            stepMinutes(e, draft, setDraft);
            if (e.key === "Escape" || e.key === "Enter") {
              e.preventDefault();
              void end(e.key === "Escape", true);
            }
          }}
        />
      )}
    </>
  );
}

type ItemRow = { id: number; name: string; minutes: string };

function rowsOf(items: TimeItem[]): ItemRow[] {
  return items.map(({ name, minutes }, id) => ({ id, name, minutes: String(minutes) }));
}

export function TimeEditor({ data, done }: { data: Effort; done: () => void }) {
  const base = useRef(settingsOf(data.items));
  const [rows, setRows] = useState(() => rowsOf(base.current));
  const nextId = useRef(rows.length);
  const focusName = useRef<number | null>(0);
  const [error, setError] = useState<{ id: number; message: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const running = data.running?.subject;

  function change(id: number, patch: Partial<Pick<ItemRow, "name" | "minutes">>) {
    setRows((current) => current.map((row) => (row.id === id ? { ...row, ...patch } : row)));
    setError(null);
  }
  function add() {
    if (rows.length >= 8 || saving) return;
    const id = nextId.current++;
    focusName.current = id;
    setRows([...rows, { id, name: "", minutes: "30" }]);
    setError(null);
  }
  function remove(row: ItemRow, index: number) {
    if (saving) return;
    if (running && base.current[row.id]?.name === running) {
      setError({ id: row.id, message: `请先停止「${running}」计时` });
      return;
    }
    if (rows.length === 1) {
      setError({ id: row.id, message: "至少保留一项" });
      return;
    }
    focusName.current = rows[index + 1]?.id ?? rows[index - 1]?.id ?? null;
    setRows(rows.filter((r) => r.id !== row.id));
    setError(null);
  }
  async function save() {
    if (saving) return;
    const items: TimeItem[] = [];
    for (const row of rows) {
      const { id } = row;
      const name = row.name.trim();
      if (running && base.current[id]?.name === running && name !== running)
        return setError({ id, message: `请先停止「${running}」计时` });
      if (!name) continue;
      if ([...name].length > 8) return setError({ id, message: "名字最多 8 个字" });
      if (items.some((item) => item.name === name)) return setError({ id, message: "名字重复" });
      const minutes = Number(row.minutes);
      if (!row.minutes.trim() || !Number.isInteger(minutes) || minutes < 0 || minutes > 600)
        return setError({ id, message: "分钟数应为 0–600 的整数" });
      items.push({ name, minutes });
    }
    const first = rows[0]?.id ?? 0;
    if (!items.length) return setError({ id: first, message: "至少保留一项" });
    if (JSON.stringify(items) === JSON.stringify(base.current)) return done();
    const current = settingsOf(data.items);
    if (JSON.stringify(current) !== JSON.stringify(base.current)) {
      base.current = current;
      setRows(rowsOf(current));
      nextId.current = current.length;
      return setError({ id: 0, message: "专注项目被别处改过了，请再核对一下" });
    }
    setSaving(true);
    setError(null);
    try {
      await putItems(items, base.current);
      await refresh();
      done();
    } catch (e) {
      setError({ id: first, message: (e as Error).message });
      setSaving(false);
      void refresh();
    }
  }
  return (
    <form
      className="effort-editor"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || e.nativeEvent.isComposing) return;
        e.preventDefault();
        e.stopPropagation();
        void save();
      }}
    >
      <div className="h2">
        <h2>今日专注</h2>
        <button type="submit" className="btn txt sm" aria-busy={saving}>
          {saving ? "保存中…" : "完成"}
        </button>
      </div>
      {rows.map((row, i) => (
        <div className="effort-edit-row" key={row.id}>
          <input
            className="input"
            aria-label={`第 ${i + 1} 项名字`}
            value={row.name}
            ref={(el) => {
              if (el && focusName.current === row.id) {
                focusName.current = null;
                el.focus();
              }
            }}
            readOnly={saving}
            onChange={(e) => change(row.id, { name: e.target.value })}
          />
          <input
            className="input n"
            type="number"
            inputMode="numeric"
            min={0}
            max={600}
            aria-label={`第 ${i + 1} 项分钟数`}
            value={row.minutes}
            readOnly={saving}
            onKeyDown={(e) => {
              if (!saving) stepMinutes(e, row.minutes, (minutes) => change(row.id, { minutes }));
            }}
            onChange={(e) => change(row.id, { minutes: e.target.value })}
          />
          <button
            type="button"
            className="btn txt sm"
            disabled={saving}
            aria-label={`删除第 ${i + 1} 项`}
            onClick={() => remove(row, i)}
          >
            删除
          </button>
          {error?.id === row.id && (
            <div className="err" role="alert">
              {error.message}
            </div>
          )}
        </div>
      ))}
      <button
        type="button"
        className="btn txt sm"
        disabled={saving || rows.length >= 8}
        onClick={add}
      >
        ＋ 添加项目
      </button>
    </form>
  );
}

function Retry({ error, retry }: { error: Error; retry: () => void }) {
  return (
    <div role="alert">
      {error.message}
      <button type="button" className="btn txt sm" onClick={retry}>
        重试
      </button>
    </div>
  );
}
function WeeklyRow({ weekly: w }: { weekly: Weekly }) {
  const [busy, setBusy] = useState(false);
  const navigate = useNavigate();
  const review = w.makeup ?? (w.set?.status === "submitted" ? w.weekStart : null);
  const ready = w.makeup ? w.makeupWordsDone : w.wordsDone;
  if (!w.isDue && !w.makeup && !w.set) return null;
  return (
    <div className="weekly-start">
      <b>{w.makeup || w.isMakeup ? "补上周的小测" : "周日小测"}</b>
      {review ? (
        <Link className="btn sec sm" to="/review/$week" params={{ week: review }}>
          {ready ? "看本周回顾" : "单词自测"}
        </Link>
      ) : (
        <>
          {w.minutes !== null && (
            <span className="muted">{w.minutes ? `约 ${w.minutes} 分钟` : "没有符合条件的题"}</span>
          )}
          <button
            type="button"
            className="btn pri sm"
            disabled={busy || w.minutes === 0}
            onClick={async () => {
              if (busy) return;
              setBusy(true);
              try {
                const { id } = await api<{ id: string }>("/api/weekly/start", {
                  method: "POST",
                  body: {},
                });
                await navigate({ to: "/practice/$id", params: { id } });
              } catch (e) {
                toast((e as Error).message);
                void refresh();
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? "正在组卷…" : w.set ? "继续小测" : "开始小测"}
          </button>
        </>
      )}
    </div>
  );
}

export function EffortSubject({
  item,
  data,
  received,
  busy,
  timer,
}: {
  item: Effort["items"][number];
  data: Effort;
  received: number;
  busy: string;
  timer: (subject: string, check?: boolean) => Promise<void>;
}) {
  const [finish, setFinish] = useState("");
  const action = useRef<HTMLButtonElement>(null);
  const { name: subject, minutes: target, verified, unverified } = item;
  const total = Math.max(target * 60, verified + unverified, 1);
  const running = data.running?.subject === subject ? data.running : null;
  const choosing = running?.id === finish;
  const processing = busy === subject;
  const minutes = Math.floor(verified / 60);
  const extra = unverified > 0 && unverified < 60 ? "<1" : Math.floor(unverified / 60);
  function cancelFinish(e: KeyboardEvent<HTMLButtonElement>) {
    if (choosing && e.key === "Escape" && !processing) {
      e.preventDefault();
      setFinish("");
      action.current?.focus();
    }
  }
  return (
    <section className="effort-subject" aria-label={subject}>
      <div>
        <div className="k">{subject}</div>
        <div className="effort-value">
          <span className="effort-minutes">{minutes}</span>
          <span className="n">
            <Target subject={subject} target={target} /> 分钟
          </span>
        </div>
      </div>
      <div className="effort-progress">
        <div
          className="effort-track"
          role="img"
          aria-label={`已确认 ${verified} 秒，待确认 ${unverified} 秒`}
          title={`已确认 ${minutes} 分钟，待确认 ${extra} 分钟`}
        >
          <i style={{ width: `${(100 * verified) / total}%` }} />
          <i style={{ width: `${(100 * unverified) / total}%` }} />
        </div>
        {unverified > 0 && <div className="k">另有 {extra} 分钟待确认</div>}
      </div>
      <div className="effort-actions">
        {running && !choosing && !processing && (
          <Clock start={running.startedAt} serverTime={data.serverTime} received={received} />
        )}
        <button
          ref={action}
          className={
            running && !choosing
              ? "btn sec sm"
              : running || processing
                ? "btn txt sm"
                : "btn txt sm effort-start"
          }
          type="button"
          disabled={!running && !processing && (!!busy || !!data.running)}
          aria-busy={processing}
          onKeyDown={cancelFinish}
          onClick={() => {
            if (busy) return;
            if (!running) void timer(subject);
            else if (!["数学", "408", "英语"].includes(subject)) void timer(subject, false);
            else if (choosing) void timer(subject, true);
            else {
              setFinish(running.id);
              action.current?.focus();
            }
          }}
        >
          {processing ? "处理中…" : choosing ? "做两道题确认" : running ? "结束" : "开始专注"}
        </button>
        {choosing && !processing && (
          <button
            className="btn txt sm"
            type="button"
            onKeyDown={cancelFinish}
            onClick={() => {
              action.current?.focus();
              void timer(subject, false);
            }}
          >
            先不做
          </button>
        )}
      </div>
    </section>
  );
}

export function TodayEffort({ query }: { query: ReturnType<typeof useEffort> }) {
  const weekly = useQuery({
    queryKey: ["today", "weekly"],
    queryFn: ({ signal }) => api<Weekly>("/api/weekly", { signal }),
    ...recent,
  });
  const navigate = useNavigate();
  const [busy, setBusy] = useState("");
  const [editing, setEditing] = useState(false);
  const adjust = useRef<HTMLButtonElement>(null);
  const data = query.data;
  useEffect(() => {
    function sync() {
      void refresh();
    }
    window.addEventListener("focus", sync);
    window.addEventListener("pageshow", sync);
    return () => {
      window.removeEventListener("focus", sync);
      window.removeEventListener("pageshow", sync);
    };
  }, []);
  async function timer(subject: string, check?: boolean) {
    if (busy) return;
    setBusy(subject);
    try {
      if (check === undefined)
        await api("/api/study-logs", { method: "POST", body: { subject, label: subject } });
      else if (data?.running) {
        const { setId } = await api<{ setId: string | null }>(
          `/api/study-logs/${data.running.id}/finish`,
          { method: "POST", body: { check } },
        );
        if (setId) await navigate({ to: "/practice/$id", params: { id: setId } });
        else if (check) toast("没找到合适的题，这段时间先记作待确认");
      }
    } catch (e) {
      toast((e as Error).message);
    } finally {
      await refresh();
      setBusy("");
    }
  }
  return (
    <>
      {weekly.error ? (
        <Retry error={weekly.error} retry={() => void weekly.refetch()} />
      ) : (
        weekly.data && <WeeklyRow weekly={weekly.data} />
      )}
      <section className="blk" aria-label="今日专注">
        {editing && data ? (
          <TimeEditor
            data={data}
            done={() => {
              setEditing(false);
              requestAnimationFrame(() => adjust.current?.focus());
            }}
          />
        ) : (
          <>
            <div className="h2">
              <h2>今日专注</h2>
              {data && !isLanClient && (
                <button
                  ref={adjust}
                  type="button"
                  className="btn txt sm effort-adjust"
                  onClick={async () => {
                    await targetWrites;
                    setEditing(true);
                  }}
                >
                  编辑
                </button>
              )}
              <KickoffButton />
            </div>
            {query.isPending && <p role="status">正在读取时间…</p>}
            {query.error && <Retry error={query.error} retry={() => void query.refetch()} />}
            {data && (
              <div className="effort-grid">
                {data.items.map((item) => (
                  <EffortSubject
                    key={item.name}
                    item={item}
                    data={data}
                    received={query.dataUpdatedAt}
                    busy={busy}
                    timer={timer}
                  />
                ))}
              </div>
            )}
          </>
        )}
        {data?.pending
          .filter((s) => s.id !== weekly.data?.set?.id)
          .map((s) => (
            <Link key={s.id} to="/practice/$id" params={{ id: s.id }} className="btn txt sm">
              {s.mode === "weekly"
                ? "继续小测"
                : s.mode === "check"
                  ? `继续${s.subject}确认题`
                  : "继续热身题"}
            </Link>
          ))}
      </section>
    </>
  );
}
