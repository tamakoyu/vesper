/**
 * 计划图（plan.md 5.4）：分层排，每层一行居中；节点是按钮，宽度由文字决定（浏览器按中文实测排版），
 * 连线在排完之后量节点位置再画，所以不会出现字压线、线穿字。
 */
import { useLayoutEffect, useMemo, useRef } from "react";
import type { PlanView } from "../session-model.ts";

type Node = PlanView["nodes"][number];

/** 分层：没有前置的在第一层，其余放在所有前置的下一层（最长路径）。有环时按出现顺序兜底。 */
export function layers(nodes: Node[]): Node[][] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const depth = new Map<string, number>();
  const visit = (n: Node, stack: Set<string>): number => {
    const known = depth.get(n.id);
    if (known !== undefined) return known;
    if (stack.has(n.id)) return 0;
    stack.add(n.id);
    let d = 0;
    for (const f of n.after) {
      const p = byId.get(f);
      if (p) d = Math.max(d, visit(p, stack) + 1);
    }
    stack.delete(n.id);
    depth.set(n.id, d);
    return d;
  };
  for (const n of nodes) visit(n, new Set());
  const out: Node[][] = [];
  for (const n of nodes) {
    const d = depth.get(n.id) ?? 0;
    const row = out[d] ?? [];
    row.push(n);
    out[d] = row;
  }
  return out.filter(Boolean);
}

const STATUS_NAME: Record<Node["status"], string> = {
  todo: "未开始",
  doing: "进行中",
  done: "已完成",
  weak: "需巩固",
};
const CLS: Record<Node["status"], string> = {
  todo: "todo",
  doing: "cur",
  done: "done",
  weak: "weak",
};

export function PlanGraph({
  plan,
  onPick,
}: {
  plan: PlanView;
  /** 点节点：跳到会话里最近讲这个节点的地方（没有就不跳） */
  onPick: (messageId: string) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const svg = useRef<SVGSVGElement>(null);
  const rows = useMemo(() => layers(plan.nodes), [plan.nodes]);

  useLayoutEffect(() => {
    const el = box.current;
    const s = svg.current;
    if (!el || !s) return;
    const draw = () => {
      const base = el.getBoundingClientRect();
      const at = (id: string) => {
        const n = el.querySelector<HTMLElement>(`[data-node="${CSS.escape(id)}"]`);
        if (!n) return null;
        const r = n.getBoundingClientRect();
        return {
          x: r.left - base.left + r.width / 2,
          top: r.top - base.top,
          bottom: r.bottom - base.top,
        };
      };
      const paths: string[] = [];
      for (const n of plan.nodes)
        for (const f of n.after) {
          const a = at(f);
          const b = at(n.id);
          if (!a || !b || a.bottom >= b.top) continue;
          const my = (a.bottom + b.top) / 2;
          paths.push(
            `<path class="${n.status === "todo" ? "todo" : ""}" d="M${a.x},${a.bottom} C${a.x},${my} ${b.x},${my} ${b.x},${b.top}"/>`,
          );
        }
      s.innerHTML = paths.join("");
    };
    draw();
    const ro = new ResizeObserver(draw);
    ro.observe(el);
    return () => ro.disconnect();
  }, [plan]);

  return (
    <>
      {plan.title && <div className="plan-title">{plan.title}</div>}
      <div className="plan" ref={box}>
        <svg ref={svg} aria-hidden="true" />
        {rows.map((row) => (
          <div className="layer" key={row.map((n) => n.id).join(",")}>
            {row.map((n) => (
              <button
                key={n.id}
                type="button"
                className={`node ${CLS[n.status]}`}
                data-node={n.id}
                aria-current={n.status === "doing" ? "step" : undefined}
                aria-label={`${n.label}，${STATUS_NAME[n.status]}${n.detail ? `。${n.detail}` : ""}`}
                title={n.detail ?? undefined}
                onClick={() => n.messageId && onPick(n.messageId)}
              >
                <span className="mk" aria-hidden="true" />
                {n.label}
              </button>
            ))}
          </div>
        ))}
      </div>
      <div className="legend" aria-hidden="true">
        <span>
          <span className="node done">
            <span className="mk" />
          </span>
          已完成
        </span>
        <span>
          <span className="node cur">
            <span className="mk" />
          </span>
          <span className="sig">进行中</span>
        </span>
        <span>
          <span className="node weak">
            <span className="mk" />
          </span>
          需巩固
        </span>
        <span>
          <span className="node todo">
            <span className="mk" />
          </span>
          未开始
        </span>
      </div>
    </>
  );
}
