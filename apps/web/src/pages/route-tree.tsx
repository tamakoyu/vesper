/**
 * 学习路线的树状图：专题 → 考点 → 细知识点。
 * 这次学的点标着顺序号，学会了打勾，以后学的收在各自的枝上，点开能看；点一下点在「这次 / 以后」之间换。
 */

import { useState } from "react";
import { duration } from "../arrangement.ts";
import type { PlanView, WidgetView } from "../session-model.ts";
import { routeTreeOrder } from "./route-tree-order.ts";
import {
  MARK_NAME,
  MARK_SIGN,
  pointMark,
  routeTime,
  scopeCount,
  usePointAction,
} from "./scope-map.tsx";
import "../route-tree.css";

type Place = "now" | "later" | "done";
type Point = { id: string; name: string };

export function RouteTree({ w, plan }: { w: WidgetView; plan?: PlanView | null | undefined }) {
  const scope = w.state?.scope;
  const route = scope?.route;
  const details = route?.details;
  const { action, pending } = usePointAction(w);
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  if (!route || !details) return null;

  if (!scopeCount(w)) {
    const time = routeTime(w);
    return time ? (
      <div className="route-tree">
        <div className="rt-root">
          <span>{time}</span>
        </div>
      </div>
    ) : null;
  }
  const order = new Map(route.now.map((id, i) => [id, i + 1]));
  const later = new Set(route.later);
  const learned = new Set(details.completed);
  const current = new Set(
    plan?.nodes.filter((n) => n.status === "doing").flatMap((n) => n.pointIds) ?? [],
  );
  const place = (id: string): Place | undefined =>
    order.has(id)
      ? "now"
      : later.has(id)
        ? "later"
        : details.done.includes(id)
          ? "done"
          : undefined;

  // 同一个考点的本身和工具点合成一枝；枝按里面最先学的点排，没有这次的排最后
  const branches = new Map<string, { name: string; tool: boolean; points: Point[] }>();
  for (const g of w.payload.scope ?? []) {
    const branch = branches.get(g.leaf) ?? { name: g.name, tool: true, points: [] };
    branch.tool &&= g.role === "tool";
    for (const p of g.points)
      if (place(p.id) && !branch.points.some((x) => x.id === p.id)) branch.points.push(p);
    branches.set(g.leaf, branch);
  }
  const sorting = routeTreeOrder(route.now, route.later);
  const rows = [...branches]
    .filter(([, b]) => b.points.length)
    .sort(([, a], [, b]) => sorting.branches(a, b));

  const total = route.now.length + route.later.length + details.done.length;
  const nowDone = route.now.filter((id) => learned.has(id)).length;
  const bar = [
    { key: "done", n: details.done.length + nowDone, label: "已会" },
    { key: "now", n: route.now.length - nowDone, label: "这次" },
    { key: "later", n: route.later.length, label: "以后" },
  ].filter((x) => x.n > 0);

  const leaf = (p: Point, branchId: string) => {
    const mark = pointMark(w, p.id);
    const where = place(p.id);
    const known = where === "done" || learned.has(p.id) || mark === "known" || mark === "inferred";
    const confirm = !scope?.marks[p.id] && details.resume?.confirm.includes(p.id);
    const status = confirm ? "学过，待确认" : mark ? MARK_NAME[mark] : "";
    const location = known ? "已会" : where === "later" ? "以后" : "这次";
    const reason = scope?.reasons?.[p.id];
    const why = [
      reason && reason.text !== "本次作答" ? reason.text : undefined,
      !reason ? scope?.prior?.[p.id]?.why : undefined,
    ].find(Boolean);
    const choice = action(p.id, p.name);
    const node = known ? "✓" : mark === "weak" || mark === "prior-weak" ? "✗" : order.get(p.id);
    // 树上只写名字；结论看圆点，依据在悬停提示里
    const hint = [status, why].filter(Boolean).join(" · ");
    const inner = (
      <>
        <span className="rt-dot" aria-hidden="true">
          {node ?? (mark && mark !== "skip" ? MARK_SIGN[mark] : "")}
        </span>
        <span className="rt-name">{p.name}</span>
      </>
    );
    const cls = `rt-point ${known ? "known" : (where ?? "")}${mark === "weak" || mark === "prior-weak" ? " weak" : ""}${current.has(p.id) ? " cur" : ""}`;
    return (
      <li
        key={p.id}
        className={cls}
        aria-current={current.has(p.id) ? "step" : undefined}
        aria-label={choice ? undefined : [p.name, location, status].filter(Boolean).join("，")}
      >
        {choice ? (
          <button
            type="button"
            aria-label={[p.name, location, status, choice.label].filter(Boolean).join("，")}
            aria-pressed={choice.pressed}
            aria-busy={pending === p.id}
            aria-disabled={!!pending || undefined}
            title={[hint, choice.label].filter(Boolean).join("\n")}
            onClick={() => {
              if (pending) return;
              if (where === "now" && choice.label === "移到以后")
                setOpened((prev) => new Set([...prev, branchId]));
              choice.run();
            }}
          >
            {inner}
          </button>
        ) : (
          <span title={hint || undefined}>{inner}</span>
        )}
      </li>
    );
  };

  return (
    <div className="route-tree">
      <div className="rt-root">
        <b>{w.payload.title || "学习路线"}</b>
        <span>
          整体约 {duration(details.totalMinutes)} ·{" "}
          {details.budget === null
            ? `共 ${total} 个点`
            : `这次${route.now.length ? ` ${route.now.length} 个点` : ""}约 ${duration(details.thisMinutes)}`}
          {details.share > 0 && ` · 占近年真题分 ${Math.round(details.share * 100)}%`}
          {details.sessionsLeft > 0 && ` · 大概再 ${details.sessionsLeft} 次`}
        </span>
        <span
          className="rt-bar"
          role="img"
          aria-label={`共 ${total} 个点，${bar.map((x) => `${x.label} ${x.n}`).join("，")}`}
        >
          {bar.map((x) => (
            <i key={x.key} className={x.key} style={{ flexGrow: x.n }} />
          ))}
        </span>
        <span className="rt-counts" aria-hidden="true">
          {bar.map((x) => (
            <span key={x.key} className={x.key}>
              {x.label} {x.n}
            </span>
          ))}
        </span>
      </div>
      <ul className="rt-branches">
        {rows.map(([id, b]) => {
          const hidden = b.points.filter((p) => place(p.id) === "later").length;
          const open = opened.has(id);
          const visible = b.points
            .filter((p) => open || place(p.id) !== "later")
            .sort(sorting.points);
          const ok = b.points.filter((p) => {
            const mark = pointMark(w, p.id);
            return (
              place(p.id) === "done" || learned.has(p.id) || mark === "known" || mark === "inferred"
            );
          }).length;
          const pointRows = visible.map((p) => leaf(p, id));
          if (hidden > 0) {
            const firstLater = visible.findIndex((point) => place(point.id) === "later");
            pointRows.splice(
              firstLater < 0 ? pointRows.length : firstLater,
              0,
              <li key="later-toggle" className="rt-point more">
                <button
                  type="button"
                  aria-expanded={open}
                  aria-label={
                    open ? `收起${b.name}的以后项` : `展开${b.name}的以后项，共 ${hidden} 个`
                  }
                  onClick={() =>
                    setOpened((s) => {
                      const next = new Set(s);
                      if (!next.delete(id)) next.add(id);
                      return next;
                    })
                  }
                >
                  <span className="rt-dot" aria-hidden="true" />
                  <span className="rt-name">{open ? "收起" : `以后 ${hidden} 个`}</span>
                </button>
              </li>,
            );
          }
          return (
            <li key={id} className={`rt-branch${hidden === b.points.length ? " later" : ""}`}>
              <div className={`rt-leaf${b.tool ? " tool" : ""}`}>
                <span>{b.name}</span>
                <small>
                  {ok} / {b.points.length}
                </small>
              </div>
              <ul className="rt-points">{pointRows}</ul>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
