/**
 * 测底范围（思维导图）：主题 → 考点 → 细知识点。实线是这次主题本身的考点，虚线是做题要用到的别的考点。
 * 逐点判断与整题作答分别呈现，保留学生实际写过的步骤。
 * 连线在排完版之后量位置再画，和计划图一样，不会线穿字。
 */
import { createContext, useContext, useLayoutEffect, useRef, useState } from "react";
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
export const ScopeRetestContext = createContext<OnRetest | undefined>(undefined);

const SIGN: Record<Mark, string> = {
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
const NAME: Record<Mark, string> = {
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

function pointMark(w: WidgetView, id: string): Mark {
  const scope = w.state?.scope;
  const mark = scope?.marks?.[id];
  if (scope?.reasons?.[id]?.carried) {
    if (mark === "known" || mark === "inferred") return "prior-known";
    if (mark === "weak") return "prior-weak";
  }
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
          {SIGN[mark]} {NAME[mark]}
        </span>
      ))}
    </div>
  );
}

export function scopeCount(w: WidgetView) {
  return (w.payload.scope ?? []).reduce((n, g) => n + g.points.length, 0);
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
  return (
    <p className="scope-summary">
      核心细点 {core.length} 项{extra > 0 && ` · 相关方法与前置 ${extra} 项`}
      {core.length > 0 && (
        <>
          <br />
          核心细点进度　{Array.from(counts, ([m, n]) => `${NAME[m]} ${n}`).join(" · ")}
        </>
      )}
    </p>
  );
}

export function ScopeMap({ w, retest }: { w: WidgetView; retest?: OnRetest | undefined }) {
  const box = useRef<HTMLDivElement>(null);
  const svg = useRef<SVGSVGElement>(null);
  const groups = w.payload.scope ?? [];
  const scope = w.state?.scope;
  const context = useContext(ScopeRetestContext);
  const onRetest = retest ?? context;
  const [pending, setPending] = useState<string>();
  const saving = useRef(false);

  async function toggle(id: string, name: string, on: boolean, offerUndo = true) {
    if (!onRetest || saving.current) return;
    saving.current = true;
    setPending(id);
    try {
      if ((await onRetest(w, id, on)) && offerUndo)
        toast(`${name} · ${on ? "这次测" : "已恢复原结论"}`, {
          undoKey: `${w.id}:${id}`,
          undo: () => void toggle(id, name, !on, false),
        });
    } finally {
      saving.current = false;
      setPending(undefined);
    }
  }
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
              {g.role === "tool" && <small>相关方法或前置</small>}
            </div>
            <ul className="m-pts" data-g={gi}>
              {g.points.map((p) => {
                const m = pointMark(w, p.id);
                const historical = scope?.prior?.[p.id];
                const reason = scope?.reasons?.[p.id];
                const lastResult = scope?.auto?.[p.id];
                const requested = scope?.retest?.includes(p.id) ?? false;
                const canRetest =
                  onRetest && (m === "prior-known" || m === "prior-weak" || requested);
                const label = (
                  <>
                    <span className="mk" aria-hidden="true">
                      {SIGN[m]}
                    </span>
                    <span className="scope-point-name">{p.name}</span>
                    <small>{NAME[m]}</small>
                  </>
                );
                const why =
                  (reason?.text !== "本次作答" ? reason?.text : undefined) ??
                  (m === "likely" || requested ? historical?.why : undefined);
                return (
                  <li key={p.id} className={`m-pt ${m}`}>
                    {canRetest ? (
                      <button
                        className="scope-point scope-retest"
                        type="button"
                        aria-label={`${p.name}，${NAME[m]}，${requested ? "取消重测" : "这次测"}`}
                        aria-pressed={requested}
                        aria-busy={pending === p.id}
                        onClick={() => void toggle(p.id, p.name, !requested)}
                      >
                        {label}
                      </button>
                    ) : (
                      <span className="scope-point">{label}</span>
                    )}
                    {lastResult && !scope?.marks?.[p.id] && (
                      <small className="why">{resultNames[lastResult]}</small>
                    )}
                    {why && (
                      <span className="why">
                        {why}
                        {reason?.quote && `（作答原文「${reason.quote}」）`}
                      </span>
                    )}
                    {p.why && !why && <span className="why">{p.why}</span>}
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
