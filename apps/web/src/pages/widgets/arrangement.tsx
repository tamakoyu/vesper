import type { Arrangement, ArrangementChange } from "@vesper/agent";
import {
  displayStudyMinutes,
  learnedGoal,
  lessonParts,
  quickReview,
  STUDY_DEPTHS,
  STUDY_MODES,
  studyGoal,
} from "@vesper/core";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../api.ts";
import {
  type ArrangementView,
  arrangementTitle,
  canBegin,
  depthName,
  duration,
  groups,
  localPreview,
  minimumDuration,
  previewProblem,
  selection,
} from "../../arrangement.ts";
import { InlineRich } from "../../rich-text.tsx";
import { clockText } from "../../study-timer-text.ts";
import { lessonDate } from "../follow-lesson.tsx";
import { SetupOption, SetupRow } from "../study-setup.tsx";
import "./arrangement.css";

const probes = { none: "直接复习", quick: "快速查漏", full: "全面摸底" };
const times = [30, 60, 120];
export interface ArrangementActions {
  sessionId: string;
  current: Arrangement;
  progress: ArrangementView["progress"];
  completed?: ArrangementView["completed"];
  elapsed?: number;
  busy: boolean;
  saving: boolean;
  pick?: { version: number; nos: string[] };
  choose: (nos: string[]) => void;
  submit: (change: ArrangementChange) => Promise<boolean>;
  refresh: (a: Arrangement) => void;
}

// 纯文字保留原有排版，含公式的目标与讲解正文共用 KaTeX。
function inline(text?: string) {
  return text?.includes("$") || text?.includes("\\(") || text?.includes("\\[") ? (
    <InlineRich text={text} />
  ) : (
    text
  );
}

function goal(a: Arrangement, id?: string) {
  const unit = a.units.find((u) => u.id === id);
  if (!unit) return;
  return unit.review ? `第 ${unit.review.questionIds.join("、")} 题` : studyGoal(unit, a);
}
function LessonGroups({ a }: { a: Arrangement }) {
  if (!a.previousLesson) return null;
  const level = a.levels[a.selected];
  const rows = a.units
    .filter((u) => level.now.includes(u.id) || level.later.includes(u.id))
    .map((u) => {
      const d = a.startedDepths?.[u.id] ?? a.selected;
      const part = lessonParts(u, d);
      const minutes = u.levels[d].estimatedMinutes;
      const check = u.levels[d].checkMinutes ?? 0;
      const shown = (state: "verified" | "check") =>
        STUDY_DEPTHS.slice(0, STUDY_DEPTHS.indexOf(d) + 1)
          .filter((x) => u.additions[x] && u.covered?.[x] === state)
          .map((x) => learnedGoal(u, x));
      return {
        id: u.id,
        // 学过的写成能做什么，新内容写这一档要学什么。
        part: {
          verified: shown("verified"),
          check: shown("check"),
          fresh: part.fresh,
        },
        check,
        fresh: part.fresh.length ? minutes - check : 0,
        verified: !part.fresh.length && !check ? minutes : 0,
      };
    });
  return (
    <div className="lesson-groups">
      <div className="progress-note">接着 {lessonDate(a.previousLesson)}</div>
      {a.mode === "learn" &&
        (["verified", "check", "fresh"] as const).map((key) => {
          const group = rows.filter((r) => r.part[key].length);
          if (!group.length) return null;
          const minutes = group.reduce((n, r) => n + r[key], 0);
          const label = { verified: "不再重讲", check: "先做一题，做对就过", fresh: "这次新学" }[
            key
          ];
          return (
            <div key={key}>
              <b>{label}</b>
              {minutes > 0 && (
                <span className="progress-note"> · 约 {duration(minutes, true)}</span>
              )}
              {group.map((r) => (
                <div key={r.id}>
                  <InlineRich text={r.part[key].join(" ")} />
                </div>
              ))}
            </div>
          );
        })}
    </div>
  );
}

function Preview({ a, extend }: { a: Arrangement; extend?: (n: number) => void }) {
  const level = a.levels[a.selected];
  const { now, later, questions, probe } = level;
  const reviewNos = (ids: string[]) =>
    a.units
      .filter((u) => ids.includes(u.id))
      .flatMap((u) => u.review?.questionIds ?? [])
      .sort((x, y) => x.localeCompare(y, "zh-CN", { numeric: true }))
      .join("、");
  const end = goal(a, now.at(-1));
  const next = goal(a, later[0]);
  if (a.mode === "paper-review" && a.selected === "intro") return <>批改完成</>;
  if (!canBegin(a)) {
    const min = minimumDuration(a);
    if ((!later.length && !a.probeOnly) || !min)
      return <>{a.probeOnly ? "没有可用的摸底题" : a.graded ? "还没选题" : "还没选择学习范围"}</>;
    const full = questions?.extendToMinutes;
    return (
      <div className="shortage">
        <b>时间不够</b>
        {inline(next)}至少需要 {min} 分钟
        {extend && (
          <button type="button" className="btn sec sm" onClick={() => extend(min)}>
            改为 {duration(min, true)}
          </button>
        )}
        {extend && full != null && displayStudyMinutes(full) > min && (
          <button
            type="button"
            className="btn sec sm"
            onClick={() => extend(displayStudyMinutes(full))}
          >
            延长时间做完 {a.questionCount} 道
          </button>
        )}
      </div>
    );
  }
  const detail = questions
    ? questions.later
      ? `这次 ${questions.now} 道、以后 ${questions.later} 道`
      : `这次做完 ${questions.now} 道`
    : a.probeOnly || (!end && probe.count)
      ? `这次摸底 ${probe.count} 道`
      : !end
        ? "这次学完"
        : a.graded
          ? `这次讲第 ${reviewNos(now)} 题`
          : `${probe.count ? `先测 ${probe.count} 道，` : ""}这次学到${end}`;
  const longer = questions?.extendToMinutes;
  return (
    <>
      <div className="split">
        <b>{inline(detail)}</b>
        {(end || later.length > 0) && (
          <span>
            {later.length
              ? a.graded
                ? `以后讲第 ${reviewNos(later)} 题，还要约 ${duration(level.laterMinutes)}`
                : inline(
                    `以后还要约 ${duration(level.laterMinutes)}${questions ? "" : `，从${next}开始`}`,
                  )
              : "这次学完"}
          </span>
        )}
      </div>
      {extend && longer != null && (
        <button
          type="button"
          className="btn sec sm"
          onClick={() => extend(displayStudyMinutes(longer))}
        >
          延长时间做完 {a.questionCount} 道
        </button>
      )}
    </>
  );
}

export function ArrangementWidget({
  a,
  actions,
  expired,
  direct,
}: {
  a: Arrangement;
  actions: ArrangementActions | undefined;
  expired: boolean;
  direct: boolean;
}) {
  if (direct) return null;
  if (actions?.current.id === a.id) a = actions.current;
  if (!a.confirmed && !expired && actions?.current.id === a.id)
    return <ArrangementCard key={actions.current.version} actions={actions} />;
  return (
    <section className="ctl arrangement" aria-label="已确认的学习安排">
      <div className="ctl-h">
        <b>学习安排 · {STUDY_MODES[a.mode]}</b>
        <span>{expired ? "已过期" : a.paused ? "已暂停" : "已确认"}</span>
      </div>
      <div className="ctl-b">
        <div className="chosen">
          {arrangementTitle(a)}
          {a.mode === "refresh" && !a.probeOnly && ` · ${probes[a.probe ?? "quick"]}`}
          {a.graded && a.selected !== "intro" && ` · 第 ${selection(a).join("、")} 题`}
        </div>
        <LessonGroups a={a} />
        <Preview a={a} />
      </div>
    </section>
  );
}

type Patch = (change: Partial<ArrangementChange>) => void;
function ReviewSelection({
  a,
  change,
  byCause,
  setByCause,
}: {
  a: Arrangement;
  change: Patch;
  byCause: boolean;
  setByCause: (b: boolean) => void;
}) {
  const chosen = selection(a);
  const locked = new Set(
    a.units
      .filter((u) => a.done.includes(u.id) || a.active === u.id)
      .flatMap((u) => u.review?.questionIds ?? []),
  );
  return (
    <>
      <SetupRow label="讲评范围">
        {[false, true].map((b) => (
          <SetupOption key={String(b)} selected={byCause === b} onClick={() => setByCause(b)}>
            {b ? "按错因" : "按题号"}
          </SetupOption>
        ))}
      </SetupRow>
      <fieldset className="study-setup-row study-setup-options selections" aria-label="选讲题目">
        {groups(a, byCause).map(({ label, nos }) => {
          const hits = nos.filter((no) => chosen.includes(no)).length;
          const all = hits === nos.length;
          if (nos.some((n) => locked.has(n)))
            return (
              <span className="muted" key={label}>
                ✓ {label}
              </span>
            );
          return (
            <SetupOption
              key={label}
              selected={all || (hits ? "mixed" : false)}
              onClick={() => {
                const questionNos =
                  a.graded
                    ?.filter((q) => (nos.includes(q.id) ? !all : chosen.includes(q.id)))
                    .map((q) => q.id) ?? [];
                const correct = a.graded?.some((q) => !q.cause && questionNos.includes(q.id));
                change({ questionNos, ...(correct ? { depth: "deep" } : {}) });
              }}
            >
              {label}
            </SetupOption>
          );
        })}
      </fieldset>
    </>
  );
}

function Scope({ a, change }: { a: Arrangement; change: Patch }) {
  if (!["learn", "refresh", "challenge"].includes(a.mode)) return null;
  const ids = a.source.map((u) => u.id);
  const chosen = a.unitIds ?? ids;
  return (
    <details className="scope-edit">
      <summary>范围 · {chosen.length} 项</summary>
      <div className="study-setup-options">
        {a.source.map((u) =>
          a.done.includes(u.id) || a.active === u.id ? (
            <span className="muted" key={u.id}>
              ✓ {inline(studyGoal(u, a))}
            </span>
          ) : (
            <SetupOption
              key={u.id}
              selected={chosen.includes(u.id)}
              onClick={() =>
                change({
                  unitIds: ids.filter((k) =>
                    k === u.id ? !chosen.includes(k) : chosen.includes(k),
                  ),
                })
              }
            >
              {inline(studyGoal(u, a))}
            </SetupOption>
          ),
        )}
      </div>
    </details>
  );
}

interface RemotePreview {
  patch: ArrangementChange;
  value?: Arrangement;
  error?: string;
}

// 每次选择独占计时器和信号。即便请求已经返回，过期回调也不能重置新表单。
export function schedulePreview(
  sessionId: string,
  patch: ArrangementChange,
  refresh: ArrangementActions["refresh"],
  setRemote: (result: RemotePreview) => void,
) {
  const controller = new AbortController();
  const { signal } = controller;
  const timer = setTimeout(async () => {
    try {
      const { arrangement } = await api<{ arrangement: Arrangement }>(
        `/api/sessions/${encodeURIComponent(sessionId)}/arrangement/preview`,
        { method: "POST", body: patch, signal },
      );
      if (signal.aborted) return;
      if (arrangement.version !== patch.version) {
        refresh(arrangement);
        return;
      }
      setRemote({ patch, value: arrangement });
    } catch (e) {
      if (!signal.aborted) setRemote({ patch, error: (e as Error).message });
    }
  }, 160);
  return () => {
    controller.abort();
    clearTimeout(timer);
  };
}

export function ArrangementCard({
  actions,
  close,
}: {
  actions: ArrangementActions;
  close?: () => void;
}) {
  const { current: base, sessionId, progress, busy, saving, submit, refresh, pick } = actions;
  const [patch, setPatch] = useState<ArrangementChange>({ version: base.version });
  const [byCause, setByCause] = useState(false);
  const [customInput, setCustom] = useState(false);
  const [remote, setRemote] = useState<RemotePreview>();
  const minutesInput = useRef<HTMLInputElement>(null);
  const card = useRef<HTMLElement>(null);
  const picked = useRef<ArrangementActions["pick"]>(undefined);
  const change: Patch = (delta) => setPatch((p) => ({ ...p, ...delta }));
  useEffect(() => {
    if (!pick || pick === picked.current || pick.version !== base.version) return;
    picked.current = pick;
    setByCause(false);
    const locked = base.units
      .filter((u) => base.done.includes(u.id) || base.active === u.id)
      .flatMap((u) => u.review?.questionIds ?? []);
    setPatch((p) => ({
      ...p,
      depth: "solid",
      questionNos: [...new Set([...locked, ...pick.nos])],
    }));
    card.current?.focus();
    card.current?.scrollIntoView({ block: "nearest" });
  }, [pick, base]);
  const local = useMemo(() => {
    const error = previewProblem(base, patch);
    if (error) return { error };
    try {
      return { value: localPreview(base, patch) };
    } catch (e) {
      return { error: (e as Error).message };
    }
  }, [base, patch]);
  const needsPreview = !local.error && !local.value;
  useEffect(() => {
    if (!needsPreview) return;
    return schedulePreview(sessionId, patch, refresh, setRemote);
  }, [sessionId, patch, needsPreview, refresh]);
  const result = needsPreview ? (remote?.patch === patch ? remote : undefined) : local;
  const preview = result?.value;
  const a = preview ?? { ...base, ...patch, selected: patch.depth ?? base.selected };
  const scoreOnly = a.graded && a.selected === "intro";
  const minutes =
    a.minutes === undefined
      ? displayStudyMinutes(a.levels[a.selected].nowMinutes) || a.targetMinutes
      : a.minutes;
  const custom = customInput || (minutes !== null && !times.includes(minutes));
  const setTime = (n: number | null) => {
    setCustom(n !== null && !times.includes(n));
    change({ minutes: n });
  };
  function extend(n: number) {
    setTime(n);
    requestAnimationFrame(() =>
      card.current?.querySelector<HTMLElement>(".time-options [aria-pressed=true]")?.focus(),
    );
  }
  const editing = !!close;
  const started = !!(base.active || base.done.length);
  const g = progress ?? base;
  return (
    <section
      ref={card}
      tabIndex={-1}
      className="ctl arrangement"
      aria-label="学习安排"
      aria-busy={saving || !result}
    >
      <div className="ctl-h">
        <b>学习安排 · {STUDY_MODES[a.mode]}</b>
        <span>{inline(a.title)}</span>
      </div>
      <div className="ctl-b" inert={saving}>
        {editing && (
          <div className="progress-note">
            已用 {clockText(actions.elapsed ?? Math.round(g.spent * 60))} · 已完成 {g.done.length}{" "}
            项{g.active && inline(` · 正在学${goal(base, g.active)}`)}
          </div>
        )}
        <LessonGroups a={a} />
        <div className="level-head">
          <Scope a={a} change={change} />
          {!a.probeOnly && <span>预计总用时</span>}
        </div>
        {!a.probeOnly && (
          <fieldset className="study-setup-row tiers" aria-label="学到什么程度 · 预计总用时">
            {STUDY_DEPTHS.map((d) => {
              const t = a.levels[d].minutes;
              const benefit = a.graded
                ? {
                    intro: "保留批改结果，结束本次学习",
                    solid: "从出错的第一步讲起",
                    deep: "再对照做对的题，比较解法",
                    advanced: "讲完错题，每个错因再练一道",
                  }[d]
                : (a.units.find((u) => u.additions[d])?.additions[d] ??
                  a.source.find((u) => u.additions[d])?.additions[d]);
              return (
                <button
                  className="tier"
                  type="button"
                  key={d}
                  disabled={!!a.graded && started && d === "intro"}
                  aria-pressed={a.selected === d}
                  onClick={() => {
                    if (d === a.selected) return;
                    change({
                      depth: d,
                      ...(a.graded ? { questionNos: a.graded.map((q) => q.id) } : {}),
                    });
                  }}
                >
                  <span className="tier-name">
                    <strong>{depthName(a.mode, d)}</strong>
                    {a.recommended === d && <small>推荐</small>}
                  </span>
                  <span className="benefit">{inline(benefit)}</span>
                  <span className="estimate">
                    {a.graded && d === "intro" && a.gradingWaitMs != null
                      ? `已用 ${Math.ceil(a.gradingWaitMs / 1000)} 秒`
                      : !result
                        ? "…"
                        : t
                          ? `约 ${duration(t, quickReview(a))}`
                          : "—"}
                  </span>
                </button>
              );
            })}
          </fieldset>
        )}
        <div className="study-setup-optionset">
          {a.mode === "refresh" && (
            <SetupRow label="测底方式">
              {(Object.keys(probes) as (keyof typeof probes)[]).map((p) => (
                <SetupOption
                  key={p}
                  selected={a.probe === p}
                  onClick={() => change({ probe: p, probeOnly: false })}
                >
                  {probes[p]}
                </SetupOption>
              ))}
              {a.probe === "full" && !started && (
                <SetupOption
                  selected={!!a.probeOnly}
                  onClick={() => change({ probeOnly: !a.probeOnly })}
                >
                  只做摸底
                </SetupOption>
              )}
            </SetupRow>
          )}
          {a.mode === "practice" && (
            <SetupRow label="题量">
              {[5, 10, 15].map((n) => (
                <SetupOption
                  key={n}
                  selected={n === a.questionCount}
                  onClick={() => change({ questionCount: n })}
                >
                  {n} 道
                </SetupOption>
              ))}
              <label className="quantity">
                <input
                  className="input"
                  type="number"
                  inputMode="numeric"
                  aria-label="自定题量"
                  min={1}
                  max={500}
                  required
                  value={a.questionCount || ""}
                  onChange={(e) => change({ questionCount: e.target.valueAsNumber || 0 })}
                />
                道
              </label>
            </SetupRow>
          )}
          {a.graded && !scoreOnly && (
            <ReviewSelection a={a} change={change} byCause={byCause} setByCause={setByCause} />
          )}
          {!scoreOnly && (
            <div className="time-options">
              <SetupRow label="这次多久">
                {times.map((n) => (
                  <SetupOption
                    key={n}
                    selected={!custom && minutes === n}
                    onClick={() => setTime(n)}
                  >
                    {duration(n)}
                  </SetupOption>
                ))}
                <SetupOption
                  selected={custom}
                  onClick={() => {
                    setCustom(true);
                    change({
                      minutes: minutes ?? displayStudyMinutes(a.levels[a.selected].minutes),
                    });
                    requestAnimationFrame(() => {
                      minutesInput.current?.focus();
                      minutesInput.current?.select();
                    });
                  }}
                >
                  自定
                </SetupOption>
                {custom && (
                  <label className="quantity">
                    <input
                      ref={minutesInput}
                      className="input"
                      type="number"
                      inputMode="numeric"
                      min={1}
                      required
                      aria-label="自定分钟数"
                      value={minutes || ""}
                      onChange={(e) => change({ minutes: e.target.valueAsNumber || 0 })}
                    />
                    分钟
                  </label>
                )}
                <SetupOption selected={minutes === null && !custom} onClick={() => setTime(null)}>
                  不限
                </SetupOption>
              </SetupRow>
            </div>
          )}
        </div>
      </div>
      <div className="ctl-f">
        <div className="plan-preview" aria-live="polite">
          {result?.error ? (
            <>
              {result.error}
              {needsPreview && (
                <button
                  type="button"
                  className="btn sec sm"
                  onClick={() => {
                    setRemote(undefined);
                    change({});
                  }}
                >
                  重试
                </button>
              )}
            </>
          ) : preview ? (
            <Preview a={preview} extend={extend} />
          ) : (
            "正在安排学习…"
          )}
        </div>
        <span className="sp" />
        {close && (
          <button type="button" className="btn sec" disabled={saving} onClick={close}>
            取消
          </button>
        )}
        <button
          type="button"
          className="btn pri"
          disabled={busy || saving || !preview || !canBegin(preview)}
          onClick={async () => {
            if (await submit(patch)) close?.();
          }}
        >
          {saving ? "提交中…" : editing ? "保存" : scoreOnly ? "结束批改" : "开始学习"}
        </button>
      </div>
    </section>
  );
}
