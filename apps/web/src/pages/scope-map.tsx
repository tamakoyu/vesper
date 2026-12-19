/**
 * 测底范围（思维导图）：主题 → 考点 → 细知识点。实线是这次主题本身的考点，虚线是做题要用到的别的考点。
 * 逐点判断与整题作答分别呈现，保留学生实际写过的步骤。
 * 连线在排完版之后量位置再画，和计划图一样，不会线穿字。
 */

import { createContext, useContext, useLayoutEffect, useRef, useState } from "react";
import { duration } from "../arrangement.ts";
import { toast } from "../motion.tsx";
import type { WidgetView } from "../session-model.ts";

type Mark =
  | "known"
  | "inferred"
  | "weak"
  | "skip"
  | "hinted"
  | "partial"
  | "uncertain"
  | "prior-known"
  | "prior-weak"
  | "likely"
  | "retest"
  | "";

type OnRetest = (w: WidgetView, pointId: string, on: boolean) => Promise<boolean>;
type OnMove = (w: WidgetView, pointId: string, to: "now" | "later" | null) => Promise<boolean>;
export const ScopeActionsContext = createContext<
  | { retest: OnRetest; move: OnMove; weakByRoute?: ReadonlyMap<string, ReadonlySet<string>> }
  | undefined
>(undefined);

export const MARK_SIGN: Record<Mark, string> = {
  "": "○",
  known: "✓",
  inferred: "✓",
  weak: "✗",
  skip: "—",
  hinted: "△",
  partial: "◐",
  uncertain: "?",
  "prior-known": "✓",
  "prior-weak": "✗",
  likely: "◒",
  retest: "↻",
};
export const MARK_NAME: Record<Mark, string> = {
  "": "待测",
  known: "会",
  inferred: "推断会",
  weak: "不会",
  skip: "这次没测",
  hinted: "提示后会",
  partial: "部分掌握",
  uncertain: "待验证",
  "prior-known": "已会",
  "prior-weak": "已知不会",
  likely: "大概会",
  retest: "这次测",
};

export function pointMark(w: WidgetView, id: string): Mark {
  const scope = w.state?.scope;
  const mark = scope?.marks?.[id];
  if (scope?.reasons?.[id]?.carried) {
    if (mark === "known" || mark === "inferred") return "prior-known";
    if (mark === "weak") return "prior-weak";
  }
  if (scope?.route?.details?.completed.includes(id)) return "known";
  if (mark) return mark;
  if (scope?.retest?.includes(id)) return "retest";
  if (scope?.prior?.[id]?.tier === "likely") return "likely";
  return !scope?.progress && scope?.auto?.[id] ? "uncertain" : "";
}

export function ScopeLegend() {
  const keys = [
    "",
    "known",
    "inferred",
    "weak",
    "partial",
    "hinted",
    "uncertain",
    "skip",
    "likely",
  ] as const;
  return (
    <div className="m-legend" aria-hidden="true">
      {keys.map((mark) => (
        <span key={mark}>
          {MARK_SIGN[mark]} {MARK_NAME[mark]}
        </span>
      ))}
    </div>
  );
}

export function scopeCount(w: WidgetView) {
  return (w.payload.scope ?? []).reduce((n, g) => n + g.points.length, 0);
}

export function hasScopeContent(w: WidgetView) {
  return w.payload.purpose !== "learning" || scopeCount(w) > 0 || !!routeTime(w);
}

export function routeTime(w: WidgetView) {
  const d = w.state?.scope?.route?.details;
  if (!d) return "";
  return [
    d.totalMinutes > 0 && `整体约 ${duration(d.totalMinutes)}`,
    d.thisMinutes > 0 && d.thisMinutes !== d.totalMinutes && `这次约 ${duration(d.thisMinutes)}`,
  ]
    .filter(Boolean)
    .join(" · ");
}

export function ScopeSummary({ w }: { w: WidgetView }) {
  const groups = w.payload.scope ?? [];
  const core = groups.filter((g) => g.role === "core").flatMap((g) => g.points);
  const extra = scopeCount(w) - core.length;
  const counts = new Map<Mark, number>();
  for (const p of core) {
    const mark = pointMark(w, p.id);
    counts.set(mark, (counts.get(mark) ?? 0) + 1);
  }
  const route = w.state?.scope?.route;
  const details = route?.details;
  if (details && !scopeCount(w)) {
    const time = routeTime(w);
    return time ? <p className="scope-summary">{time}</p> : null;
  }
  if (details && route)
    return (
      <p className="scope-summary">
        整体约 {duration(details.totalMinutes)} · 这次
        {route.now.length > 0 && ` ${route.now.length} 个点`}约 {duration(details.thisMinutes)} ·
        占近年真题分 {Math.round(details.share * 100)}%
        {(route.later.length > 0 || details.assumedTime) && (
          <>
            <br />
            {route.later.length > 0 &&
              `以后 ${route.later.length} 个点约 ${duration(details.laterMinutes)} · 大概再 ${details.sessionsLeft} 次`}
            {route.later.length > 0 && details.assumedTime && " · "}
            {details.assumedTime && "按 1 小时排，可改学习设置"}
          </>
        )}
      </p>
    );
  return (
    <p className="scope-summary">
      核心细点 {core.length} 项{extra > 0 && ` · 相关方法与前置 ${extra} 项`}
      {core.length > 0 && (
        <>
          <br />
          核心细点进度　{Array.from(counts, ([m, n]) => `${MARK_NAME[m]} ${n}`).join(" · ")}
        </>
      )}
    </p>
  );
}

export function usePointAction(w: WidgetView) {
  const actions = useContext(ScopeActionsContext);
  const [pending, setPending] = useState<string>();
  const busy = useRef(false);
  const route = w.state?.scope?.route;
  const retests = w.state?.scope?.retest ?? [];
  function action(id: string, name: string) {
    if (!actions) return;
    const destination =
      route?.details?.budget != null
        ? route.now.includes(id)
          ? "later"
          : route.later.includes(id)
            ? "now"
            : undefined
        : undefined;
    if (destination) {
      const previous = route?.pins[id] ?? null;
      return {
        label: destination === "now" ? "移到这次" : "移到以后",
        run: () =>
          void apply(
            id,
            name,
            destination === "now" ? "这次" : "以后",
            () => actions.move(w, id, destination),
            () => actions.move(w, id, previous),
          ),
      };
    }
    const requested = retests.includes(id);
    if (!requested && !w.state?.scope?.reasons?.[id]?.carried) return;
    return {
      label: requested ? "取消重测" : "这次测",
      pressed: requested,
      run: () =>
        void apply(
          id,
          name,
          requested ? "已恢复原结论" : "这次测",
          () => actions.retest(w, id, !requested),
          () => actions.retest(w, id, requested),
        ),
    };
  }
  async function apply(
    id: string,
    name: string,
    result: string,
    save: () => Promise<boolean>,
    undo: () => Promise<boolean>,
  ) {
    if (busy.current) return;
    busy.current = true;
    setPending(id);
    try {
      if (await save())
        toast(`${name} · ${result}`, { undoKey: `${w.id}:${id}`, undo: () => void undo() });
    } finally {
      busy.current = false;
      setPending(undefined);
    }
  }
  return { action, pending, weakPoints: actions?.weakByRoute?.get(w.id) };
}

/** names：只写知识点名字（右栏），结论看符号，依据不列 */
export function ScopeMap({ w, names = false }: { w: WidgetView; names?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const svg = useRef<SVGSVGElement>(null);
  const groups = w.payload.scope ?? [];
  const scope = w.state?.scope;
  const { action, pending } = usePointAction(w);
  const resultNames = {
    correct: "整题答对",
    wrong: "整题答错",
    partial: "整题部分对",
    hinted: "提示后答对",
    careless: "整题粗心错",
  };

  useLayoutEffect(() => {
    const el = box.current;
    const s = svg.current;
    if (!el || !s) return;
    const draw = () => {
      const base = el.getBoundingClientRect();
      const root = el.querySelector(".m-root")?.getBoundingClientRect();
      if (!root) return;
      const paths: string[] = [];
      const curve = (x1: number, y1: number, x2: number, y2: number, cls: string) => {
        const m = (x1 + x2) / 2;
        paths.push(`<path class="${cls}" d="M${x1},${y1} C${m},${y1} ${m},${y2} ${x2},${y2}"/>`);
      };
      for (const g of el.querySelectorAll<HTMLElement>(".m-g")) {
        const r = g.getBoundingClientRect();
        const cls = g.classList.contains("aux") ? "aux" : "";
        curve(
          root.right - base.left,
          root.top + root.height / 2 - base.top,
          r.left - base.left,
          r.top + r.height / 2 - base.top,
          cls,
        );
        for (const p of el.querySelectorAll<HTMLElement>(`[data-g="${g.dataset.g}"] .mk`)) {
          const q = p.getBoundingClientRect();
          curve(
            r.right - base.left,
            r.top + r.height / 2 - base.top,
            q.left - base.left - 4,
            q.top + q.height / 2 - base.top,
            cls,
          );
        }
      }
      s.innerHTML = paths.join("");
    };
    draw();
    const ro = new ResizeObserver(draw);
    ro.observe(el);
    return () => ro.disconnect();
  });

  return (
    <div className="mind" ref={box}>
      <svg ref={svg} aria-hidden="true" />
      <div className="m-root">{w.payload.title || "测底范围"}</div>
      <div className="m-groups">
        {groups.map((g, gi) => (
          <div className="m-group" key={`${g.role}:${g.leaf}`}>
            <div className={`m-g${g.role === "tool" ? " aux" : ""}`} data-g={gi}>
              {g.name}
              {g.role === "tool" && !names && <small>相关方法或前置</small>}
            </div>
            <ul className="m-pts" data-g={gi}>
              {g.points.map((p) => {
                const m = pointMark(w, p.id);
                const historical = scope?.prior?.[p.id];
                const reason = scope?.reasons?.[p.id];
                const lastResult = scope?.auto?.[p.id];
                const requested = scope?.retest?.includes(p.id) ?? false;
                const choice = action(p.id, p.name);
                const label = (
                  <>
                    <span className="mk" aria-hidden="true">
                      {MARK_SIGN[m]}
                    </span>
                    <span className="scope-point-name">{p.name}</span>
                    {!names && <small>{MARK_NAME[m]}</small>}
                  </>
                );
                const why =
                  (reason?.text !== "本次作答" ? reason?.text : undefined) ??
                  (m === "likely" || requested ? historical?.why : undefined);
                return (
                  <li key={p.id} className={`m-pt ${m}`}>
                    {choice ? (
                      <button
                        className="scope-point scope-retest"
                        type="button"
                        aria-label={`${p.name}，${MARK_NAME[m]}，${choice.label}`}
                        aria-pressed={choice.pressed}
                        aria-busy={pending === p.id}
                        onClick={choice.run}
                      >
                        {label}
                      </button>
                    ) : (
                      <span className="scope-point">{label}</span>
                    )}
                    {!names && lastResult && !scope?.marks?.[p.id] && (
                      <small className="why">{resultNames[lastResult]}</small>
                    )}
                    {!names && why && (
                      <span className="why">
                        {why}
                        {reason?.quote && `（作答原文「${reason.quote}」）`}
                      </span>
                    )}
                    {!names && p.why && !why && <span className="why">{p.why}</span>}
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </div>
    </div>
  );
}
