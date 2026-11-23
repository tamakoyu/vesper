/**
 * 测底范围（思维导图）：主题 → 考点 → 细知识点。实线是这次主题本身的考点，虚线是做题要用到的别的考点。
 * 每个点的结论：模型标的（scope_mark）优先，没标的看这次会话里做对 / 做错过考到它的题。
 * 连线在排完版之后量位置再画，和计划图一样，不会线穿字。
 */
import { useLayoutEffect, useRef } from "react";
import type { WidgetView } from "../session-model.ts";

type Mark = "known" | "inferred" | "weak" | "skip" | "";

const SIGN: Record<Mark, string> = { "": "○", known: "✓", inferred: "✓", weak: "✗", skip: "—" };
const NAME: Record<Mark, string> = {
  "": "待测",
  known: "会",
  inferred: "推断会",
  weak: "不会",
  skip: "这次不测",
};

export function scopeCount(w: WidgetView) {
  return (w.payload.scope ?? []).reduce((n, g) => n + g.points.length, 0);
}

export function ScopeMap({ w }: { w: WidgetView }) {
  const box = useRef<HTMLDivElement>(null);
  const svg = useRef<SVGSVGElement>(null);
  const groups = w.payload.scope ?? [];
  const marks = w.state?.scope?.marks ?? {};
  const auto = w.state?.scope?.auto ?? {};
  const markOf = (id: string): Mark =>
    marks[id] ?? (auto[id] === "ok" ? "known" : auto[id] === "bad" ? "weak" : "");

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
              {g.role === "tool" && <small>要用到</small>}
            </div>
            <ul className="m-pts" data-g={gi}>
              {g.points.map((p) => {
                const m = markOf(p.id);
                return (
                  <li key={p.id} className={`m-pt ${m}`}>
                    <span className="mk" role="img" aria-label={NAME[m]}>
                      {SIGN[m]}
                    </span>
                    <span>{p.name}</span>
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
