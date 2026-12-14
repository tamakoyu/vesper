import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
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
  targets: Record<string, number>;
  subjects: Record<string, { verified: number; unverified: number }>;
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

export function Target({ subject, targets }: { subject: string; targets: Effort["targets"] }) {
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const editing = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const target = targets[subject];
  const active = draft !== null;
  useEffect(() => {
    if (active) {
      input.current?.focus();
      input.current?.select();
    }
  }, [active]);
  if (target === undefined) return null;
  if (isLanClient) return <> / {target}</>;
  async function end(cancel: boolean, focus: boolean) {
    if (!editing.current) return;
    editing.current = false;
    setDraft(null);
    if (focus) requestAnimationFrame(() => button.current?.focus());
    if (cancel || draft === null || (draft.trim() && Number(draft) === target)) return;
    const value = Number(draft);
    if (!draft.trim() || !Number.isInteger(value) || value < 0 || value > 1440) {
      toast("目标分钟数不对");
      return;
    }
    setBusy(true);
    try {
      await api("/api/effort/targets", { method: "PUT", body: { ...targets, [subject]: value } });
      await refresh();
    } catch (e) {
      toast((e as Error).message);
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
              editing.current = true;
              setDraft(String(target));
            }
          }}
        >
          {busy ? "…" : target}
        </button>
      ) : (
        <input
          ref={input}
          className="input n effort-target"
          aria-label={`${subject}目标分钟数`}
          type="number"
          min={0}
          max={1440}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => void end(false, false)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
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
          {ready ? "看复盘" : "单词抽查"}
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

export function TodayEffort({ query }: { query: ReturnType<typeof useEffort> }) {
  const weekly = useQuery({
    queryKey: ["today", "weekly"],
    queryFn: ({ signal }) => api<Weekly>("/api/weekly", { signal }),
    ...recent,
  });
  const navigate = useNavigate();
  const [finish, setFinish] = useState("");
  const [busy, setBusy] = useState("");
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
        setFinish("");
        if (setId) await navigate({ to: "/practice/$id", params: { id: setId } });
        else if (check) toast("没有合适的出口题，这段时间未验证");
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
      <section className="blk" aria-label="今天的时间">
        <div className="h2">
          <h2>今天的时间</h2>
          <KickoffButton />
        </div>
        {query.isPending && <p role="status">正在读取时间…</p>}
        {query.error && <Retry error={query.error} retry={() => void query.refetch()} />}
        {data &&
          ["数学", "408", "英语"].map((subject) => {
            const { verified, unverified } = data.subjects[subject] ?? {
              verified: 0,
              unverified: 0,
            };
            const target = (data.targets[subject] ?? 0) * 60;
            const total = Math.max(target, verified + unverified, 1);
            const running = data.running?.subject === subject ? data.running : null;
            return (
              <div className="task effort-row" key={subject}>
                <span className="tt">{subject}</span>
                <span className="n">
                  {Math.floor(verified / 60)}
                  <Target subject={subject} targets={data.targets} /> 分钟
                </span>
                <span
                  className="mini"
                  role="img"
                  aria-label={`已验证 ${verified} 秒，未验证 ${unverified} 秒`}
                  title={`已验证 ${Math.floor(verified / 60)} 分钟，未验证 ${Math.floor(unverified / 60)} 分钟`}
                >
                  <i style={{ width: `${(100 * verified) / total}%` }} />
                  <span
                    style={{
                      width: `${(100 * unverified) / total}%`,
                      left: `${(100 * verified) / total}%`,
                    }}
                  />
                </span>
                <div className="effort-actions">
                  {busy === subject ? (
                    <span role="status">处理中…</span>
                  ) : running ? (
                    <>
                      <Clock
                        start={running.startedAt}
                        serverTime={data.serverTime}
                        received={query.dataUpdatedAt}
                      />
                      {finish === running.id ? (
                        <>
                          <button
                            className="btn sec sm"
                            type="button"
                            onClick={() => void timer(subject, true)}
                          >
                            做 2 道出口题
                          </button>
                          <button
                            className="btn txt sm"
                            type="button"
                            onClick={() => void timer(subject, false)}
                          >
                            先不测
                          </button>
                        </>
                      ) : (
                        <button
                          className="btn sec sm"
                          type="button"
                          onClick={() => setFinish(running.id)}
                        >
                          学完了
                        </button>
                      )}
                    </>
                  ) : (
                    <button
                      className="btn sec sm"
                      type="button"
                      disabled={!!busy || !!data.running}
                      onClick={() => void timer(subject)}
                    >
                      开始计时
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        {data?.pending
          .filter((s) => s.id !== weekly.data?.set?.id)
          .map((s) => (
            <Link key={s.id} to="/practice/$id" params={{ id: s.id }} className="btn txt sm">
              {s.mode === "weekly"
                ? "继续小测"
                : s.mode === "check"
                  ? `继续${s.subject}出口题`
                  : "继续起步题"}
            </Link>
          ))}
      </section>
    </>
  );
}
