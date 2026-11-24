/**
 * 测底范围（思维导图）：主题 → 考点 → 细知识点。实线是这次主题本身的考点，虚线是做题要用到的别的考点。
 * 逐点判断与整题作答分别呈现，保留学生实际写过的步骤。
 * 连线在排完版之后量位置再画，和计划图一样，不会线穿字。
 */
import { useLayoutEffect, useRef } from "react";
import type { WidgetView } from "../session-model.ts";

type Mark = "known" | "inferred" | "weak" | "skip" | "hinted" | "partial" | "uncertain" | "";

const SIGN: Record<Mark, string> = {
  "": "○",
  known: "✓",
  inferred: "✓",
  weak: "✗",
  skip: "—",
  hinted: "△",
  partial: "◐",
  uncertain: "?",
};
const NAME: Record<Mark, string> = {
  "": "待测",
  known: "会",
  inferred: "推断会",
  weak: "不会",
  skip: "这次不测",
  hinted: "提示后会",
  partial: "部分掌握",
  uncertain: "待验证",
};

export function scopeCount(w: WidgetView) {
  return (w.payload.scope ?? []).reduce((n, g) => n + g.points.length, 0);
}

export function ScopeSummary({ w }: { w: WidgetView }) {
  const groups = w.payload.scope ?? [];
  const core = groups.filter((g) => g.role === "core").flatMap((g) => g.points);
  const extra = scopeCount(w) - core.length;
  const counts = new Map<Mark, number>();
  for (const p of core) {
    const mark: Mark =
      w.state?.scope?.marks[p.id] ?? (w.state?.scope?.auto?.[p.id] ? "uncertain" : "");
    counts.set(mark, (counts.get(mark) ?? 0) + 1);
  }
  return (
    <p className="scope-summary">
      核心细点 {core.length} 项{extra > 0 && ` · 相关方法与前置 ${extra} 项`}
      {w.status === "answered" && (
        <>
          <br />
          核心细点进度　{Array.from(counts, ([m, n]) => `${NAME[m]} ${n}`).join(" · ")}
        </>
      )}
    </p>
  );
}

export function ScopeMap({ w }: { w: WidgetView }) {
  const box = useRef<HTMLDivElement>(null);
  const svg = useRef<SVGSVGElement>(null);
  const groups = w.payload.scope ?? [];
  const marks = w.state?.scope?.marks ?? {};
  const resultNames = {
    correct: "整题答对",
    wrong: "整题答错",
    partial: "整题部分对",
    hinted: "提示后答对",
    careless: "整题粗心错",
  };
  const markOf = (id: string): Mark => marks[id] ?? (w.state?.scope?.auto?.[id] ? "uncertain" : "");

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
                const m = markOf(p.id);
                const lastResult = w.state?.scope?.auto?.[p.id];
                return (
                  <li key={p.id} className={`m-pt ${m}`}>
                    <span className="mk" role="img" aria-label={NAME[m]}>
                      {SIGN[m]}
                    </span>
                    <span>{p.name}</span>
                    {m && <small>{NAME[m]}</small>}
                    {lastResult && <small>{resultNames[lastResult]}</small>}
                    {w.state?.scope?.reasons?.[p.id]?.text && (
                      <span className="why">
                        {w.state.scope.reasons[p.id]?.text}
                        {w.state.scope.reasons[p.id]?.quote &&
                          `（作答原文「${w.state.scope.reasons[p.id]?.quote}」）`}
                      </span>
                    )}
                    {p.why && <span className="why">{p.why}</span>}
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
