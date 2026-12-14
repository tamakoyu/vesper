/**
 * 今日（首页，docs/ui-sample.html + docs/m4-sample.html）：倒计时和备考阶段、继续上次、到期（错题、墨墨）、拾星、
 * 今日任务（笔记库周计划）、建议先学（分值 − 现在得分）。每一项都能一键开会话或开始做题。
 */

import { Link, useNavigate } from "@tanstack/react-router";
import type { PlanTask, TodaySummary } from "@vesper/agent";
import { useState } from "react";
import { isLanClient } from "../api.ts";
import { toggleDaily, toggleTask, usePracticeList, useToday } from "../data.ts";
import { toast } from "../motion.tsx";
import { useGoPractice } from "../practice-store.ts";
import { queryClient } from "../queries.ts";
import { useStartSession } from "../start-session.ts";
import { durationText } from "../study-timer.ts";
import { type Effort, TodayEffort, useEffort } from "./today-effort.tsx";

const PHASE: Record<string, string> = {
  diagnose: "测底",
  plan: "计划",
  teach: "讲解",
  practice: "练习",
  review: "讲题",
  settle: "结算",
};
const WEEK = "日一二三四五六";

function ago(ts: number) {
  const m = Math.round((Date.now() - ts) / 60_000);
  if (m < 1) return "刚刚";
  if (m < 60) return `${m} 分钟前`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} 小时前`;
  const d = Math.round(h / 24);
  return d < 7 ? `${d} 天前` : `${new Date(ts).getMonth() + 1} 月 ${new Date(ts).getDate()} 日`;
}

export function TodayPage() {
  const { data: t, error } = useToday();
  const effort = useEffort();
  if (error)
    return (
      <div className="stub">
        <p>{(error as Error).message}</p>
      </div>
    );
  if (!t)
    return (
      <div className="page" role="status">
        正在读取今日任务…
      </div>
    );
  return (
    <div className={isLanClient ? "page ipad-today" : "page"}>
      <div className="wrap">
        <Hero t={t} />
        {isLanClient && <ResumePractice />}
        <Strip t={t} />
        <TodayEffort query={effort} />
        {!isLanClient && <Tasks t={t} effort={effort.data} />}
        <Suggest t={t} />
      </div>
    </div>
  );
}

function ResumePractice() {
  const { data } = usePracticeList();
  const pending = data?.filter((set) => set.status === "doing");
  if (!pending?.length) return null;
  return (
    <div className="ipad-resume">
      {pending.map(({ id, title }) => (
        <Link className="btn sec" key={id} to="/practice/$id" params={{ id }}>
          继续：{title}
        </Link>
      ))}
    </div>
  );
}

function Hero({ t }: { t: TodaySummary }) {
  const d = new Date(`${t.date}T00:00:00`);
  const exam = new Date(`${t.examDate}T00:00:00`);
  const span = (s: { from: string; to: string }) =>
    Math.max(1, Date.parse(`${s.to}T00:00:00`) - Date.parse(`${s.from}T00:00:00`));
  const cur = t.stages.findIndex((s) => t.date >= s.from && t.date <= s.to);
  return (
    <div className="hero">
      <div className="days n">{Math.max(0, t.daysLeft) || 0}</div>
      <div>
        <div className="t1">{t.daysLeft > 0 ? "天后初试" : "初试已过"}</div>
        <div className="t2">
          {d.getMonth() + 1} 月 {d.getDate()} 日 周{WEEK[d.getDay()]} · 初试 {exam.getMonth() + 1}{" "}
          月 {exam.getDate()} 日
        </div>
      </div>
      <div
        className="stages"
        role="img"
        aria-label={`备考阶段：现在是${t.stages[cur]?.name ?? "准备"}`}
        style={{ gridTemplateColumns: t.stages.map((s) => `minmax(56px, ${span(s)}fr)`).join(" ") }}
      >
        {t.stages.map((s, i) => (
          <div key={s.name} className={i < cur ? "done" : i === cur ? "cur" : ""}>
            {s.name}
          </div>
        ))}
        <i className="fill" style={{ width: `${t.progress * 100}%` }} />
        <i className="now" style={{ left: `${t.progress * 100}%` }}>
          <span>今天</span>
        </i>
      </div>
    </div>
  );
}

function Strip({ t }: { t: TodaySummary }) {
  const navigate = useNavigate();
  const momoToday = t.momo && t.momo.total > 0;
  return (
    <div className="strip">
      {!isLanClient && (
        <section className="cell" aria-label="继续">
          <div className="k">
            继续上次{t.studySeconds >= 60 && ` · 今天学了 ${durationText(t.studySeconds)}`}
          </div>
          {t.last ? (
            <div className="cont">
              <button
                className="btn pri"
                type="button"
                onClick={() => navigate({ to: "/session/{-$id}", params: { id: t.last?.id } })}
              >
                <span>{t.last.title}</span>
                <span aria-hidden="true">→</span>
              </button>
              <div className="meta">
                {t.last.phase ? `${PHASE[t.last.phase] ?? t.last.phase} · ` : ""}
                {ago(t.last.updatedAt)}
              </div>
            </div>
          ) : (
            <div className="cont">
              <button
                className="btn pri"
                type="button"
                onClick={() => navigate({ to: "/session/{-$id}", params: { id: undefined } })}
              >
                <span>开一个学习会话</span>
                <span aria-hidden="true">→</span>
              </button>
            </div>
          )}
        </section>
      )}
      <section className="cell list" aria-label="到期">
        <div className="k">
          到期{isLanClient && t.studySeconds >= 60 && ` · 今天学了 ${durationText(t.studySeconds)}`}
        </div>
        <div className="row">
          <span className="a">
            <span className="n">{t.mistakes.due}</span>道错题
          </span>
          {t.mistakes.due > 0 ? (
            <button
              className="btn sec sm"
              type="button"
              onClick={() => navigate({ to: "/mistakes" })}
            >
              开始重做
            </button>
          ) : (
            <span />
          )}
          <span className="b">
            {t.mistakes.due
              ? t.mistakes.overdueDays
                ? `最早一道已过期 ${t.mistakes.overdueDays} 天`
                : "今天到期"
              : `错题本里 ${t.mistakes.total} 道`}
          </span>
        </div>
        {(t.momo || t.vocab) && (
          <div className="row">
            <span className="a">
              墨墨{" "}
              {momoToday ? (
                <>
                  <span className="n">{t.momo?.finished}</span>
                  <span className="faint n">/ {t.momo?.total}</span>
                </>
              ) : (
                <span className="faint">今天还没同步</span>
              )}
            </span>
            <span />
            <span className="b">
              {momoToday && (
                <span className="mini">
                  <i
                    style={{
                      width: `${Math.min(100, ((t.momo?.finished ?? 0) / (t.momo?.total || 1)) * 100)}%`,
                    }}
                  />
                </span>
              )}
              {t.vocab
                ? `有效词汇 ${t.vocab.effective.toLocaleString()} / ${t.vocab.target.toLocaleString()}`
                : ""}
            </span>
          </div>
        )}
      </section>
      <section className="cell" aria-label="拾星">
        <div className="k">
          拾星 · 现在去考
          {!isLanClient && (
            <Link className="btn txt sm" to="/sky">
              打开 →
            </Link>
          )}
        </div>
        {t.score ? (
          <>
            <div className="score">
              <b className="n">{t.score.total}</b>
              <small className="n">/ {t.score.max}</small>
            </div>
            {t.score.projection && (
              <div className="proj">
                考试那天约<em className="n">{Math.round(t.score.projection.value)}</em>
                <span className="faint n">
                  （{Math.round(t.score.projection.low)}–{Math.round(t.score.projection.high)}）
                </span>
              </div>
            )}
            {t.score.reviewCount > 0 && (
              <div className="proj sig">{t.score.reviewCount} 个考点记忆掉到 85% 以下</div>
            )}
          </>
        ) : (
          <div className="faint">还没有数据</div>
        )}
      </section>
    </div>
  );
}

export function minimumTasks(t: TodaySummary, keys: string[]) {
  const groups = t.plan.subjects ?? [];
  const english = groups
    .filter((s) => s.subject === "英语")
    .flatMap((s) => s.tasks)
    .find((x) => /词|墨墨/.test(x.text));
  const math = groups.filter((s) => s.subject === "数学").flatMap((s) => s.tasks)[0];
  const daily = (text: string, key: string): PlanTask => ({
    kind: "daily",
    text,
    key,
    done: keys.includes(key),
  });
  const rows = [
    english ?? { ...daily("单词", "@单词"), subject: "英语" },
    daily("重做 3 道到期错题", "@到期错题"),
  ];
  if (math) rows.push(math);
  return rows;
}

function Tasks({ t, effort }: { t: TodaySummary; effort: Effort | undefined }) {
  const startSession = useStartSession();
  const goPractice = useGoPractice();
  const [busy, setBusy] = useState(false);
  const plan = t.plan;
  const minimum = effort?.date === t.date && effort.minimum;
  const all = minimum
    ? minimumTasks(t, effort.keys)
    : (plan.subjects ?? []).flatMap((s) => s.tasks);
  async function switchPlan() {
    if (busy) return;
    setBusy(true);
    try {
      await toggleDaily(minimum ? "@完整计划" : "@保底日", true, t.date);
      await queryClient.invalidateQueries({ queryKey: ["today"] });
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const done = all.filter((x) => x.done).length;
  async function toggle(task: PlanTask, on: boolean) {
    if (busy) return;
    setBusy(true);
    try {
      if (task.kind === "daily" && task.key) await toggleDaily(task.key, on);
      else if (plan.path && task.line !== undefined && task.raw)
        await toggleTask({ path: plan.path, line: task.line, raw: task.raw, done: on });
      await queryClient.invalidateQueries({ queryKey: ["today"] });
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const row = (task: PlanTask, subject: string, key: string) => (
    <div className={`task${task.done ? " done" : ""}`} key={key}>
      <input
        type="checkbox"
        className="chk"
        checked={task.done}
        aria-label={`完成：${task.text}`}
        onChange={(e) => void toggle(task, e.target.checked)}
      />
      <div>
        <div className="tt">{task.text.replace(/\*\*/g, "")}</div>
        {task.mmdd && task.kind === "dated" && t.date.slice(5).replace("-", "/") !== task.mmdd && (
          <div className="td">{task.mmdd}</div>
        )}
      </div>
      <div className="go">
        {task.key === "@到期错题" ? (
          <Link className="btn sec sm" to="/mistakes" search={{ minimum: true }}>
            开始重做
          </Link>
        ) : (
          <>
            <button
              className="btn txt sm"
              type="button"
              onClick={() => startSession(`【学习】${subject}：${task.text.replace(/\*\*/g, "")}`)}
            >
              开会话
            </button>
            {task.practice && (
              <button
                className="btn sec sm"
                type="button"
                onClick={() =>
                  goPractice({
                    subject: task.practice?.subject ?? subject,
                    ...(task.practice?.point ? { point: task.practice.point } : {}),
                    ...(task.practice?.types ? { types: task.practice.types } : {}),
                    count: 5,
                  })
                }
              >
                做题
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
  return (
    <section className="blk" aria-label="今日任务">
      <div className="h2">
        <h2>今日任务</h2>
        {!isLanClient && (
          <Link className="btn txt sm plan-link" to="/plan" search={{ view: "week", date: t.date }}>
            本周计划 →
          </Link>
        )}
        {effort && (
          <button
            type="button"
            className="btn txt sm"
            disabled={busy}
            onClick={() => void switchPlan()}
          >
            {minimum ? "恢复完整计划" : "今天只做保底"}
          </button>
        )}
        {all.length > 0 && (
          <span className="prog">
            <b className="n">{done}</b>
            <small className="n">/ {all.length}</small>
          </span>
        )}
      </div>
      {all.length > 0 && (
        <div className="meter">
          <i style={{ width: `${(done / all.length) * 100}%` }} />
        </div>
      )}
      {minimum && (
        <div className="tsec">
          <div className="tsec-h">约 45 分钟</div>
          {all.map((task, i) => row(task, task.subject ?? "", `min-${i}`))}
        </div>
      )}
      {!minimum && !plan.found && (
        <p className="faint small">{t.planError || "计划/ 里没有覆盖今天的周计划"}</p>
      )}
      {!minimum &&
        (plan.subjects ?? []).map((s) => (
          <div className="tsec" key={s.group}>
            <div className="tsec-h">
              <b>{s.subject}</b>
              {s.rest ? (
                <span className="faint">休息</span>
              ) : (
                <span className="n">
                  {s.tasks.filter((x) => x.done).length}/{s.tasks.length}
                </span>
              )}
            </div>
            {s.tasks.map((task, i) =>
              row(task, s.subject, `${s.group}-${task.line ?? task.key ?? i}`),
            )}
          </div>
        ))}
      {!minimum && (plan.overdue?.length ?? 0) > 0 && (
        <details className="over">
          <summary>之前没完成的 {plan.overdue?.length} 项 ›</summary>
          {plan.overdue?.map((task, i) => row(task, task.subject ?? "", `over-${task.line ?? i}`))}
        </details>
      )}
      {plan.path && (
        <div className="src">
          {plan.path}
          {plan.weekday ? ` · 每日安排 · ${plan.weekday}` : ""}
        </div>
      )}
    </section>
  );
}

function Suggest({ t }: { t: TodaySummary }) {
  const startSession = useStartSession();
  const goPractice = useGoPractice();
  if (!t.suggest.length) return null;
  const max = Math.max(...t.suggest.map((s) => s.points));
  return (
    <section className="blk" aria-label="建议先学">
      <div className="h2">
        <h2>建议先学</h2>
      </div>
      <div className="sug-h">
        <span />
        <span>考点</span>
        <span>分值 · 已拿到</span>
        <span>还能拿</span>
        <span />
      </div>
      {t.suggest.map((s, i) => (
        <div className="sug" key={s.id}>
          <span className="rk n">{String(i + 1).padStart(2, "0")}</span>
          <div className="nm">
            {s.name}
            <small>
              {s.subject} · {s.chapter}
            </small>
          </div>
          <div className="bar" title={`分值 ${s.points.toFixed(1)} · 现在 ${s.score.toFixed(1)}`}>
            <s style={{ width: `${(s.points / max) * 100}%` }} />
            <i style={{ width: `${(s.score / max) * 100}%` }} />
            <small>
              {s.points.toFixed(1)} 分 · {Math.round((s.score / (s.points || 1)) * 100)}%
            </small>
          </div>
          <div className="gain n">{s.gain.toFixed(1)}</div>
          <div className="go">
            {!isLanClient && (
              <button
                className="btn txt sm"
                type="button"
                onClick={() => startSession(`【学习】${s.subject}：${s.name}（先测底）`)}
              >
                开会话
              </button>
            )}
            {(s.subject === "数学" || s.subject === "408") && (
              <button
                className="btn sec sm"
                type="button"
                onClick={() =>
                  goPractice({ subject: s.subject, point: { id: s.id, name: s.name }, count: 5 })
                }
              >
                做 5 题
              </button>
            )}
          </div>
        </div>
      ))}
    </section>
  );
}
