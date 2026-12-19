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

export function RouteTree({
  w,
  plan,
  sidebar = false,
}: {
  w: WidgetView;
  plan?: PlanView | null | undefined;
  sidebar?: boolean;
}) {
  const scope = w.state?.scope;
  const route = scope?.route;
  const details = route?.details;
  const { action, pending, weakPoints } = usePointAction(w);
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
  // 安排路线的 done 会与 now 重叠。整棵树按点归类，弱项即使出现在 completed 里也不打勾。
  const now = [...new Set(route.now)];
  const order = new Map(now.map((id, i) => [id, i + 1]));
  const prior = new Set(details.done);
  const later = new Set(route.later.filter((id) => !order.has(id) && !prior.has(id)));
  const all = new Set([...now, ...prior, ...later]);
  const weakIds = new Set(weakPoints);
  if (!w.payload.arrangementVersion) {
    for (const node of plan?.nodes ?? []) {
      if (node.status === "weak") for (const id of node.pointIds) weakIds.add(id);
    }
  }
  const learned = new Set<string>();
  for (const id of all) {
    const mark = pointMark(w, id);
    if (
      !weakIds.has(id) &&
      (prior.has(id) || mark === "known" || mark === "inferred" || mark === "prior-known")
    )
      learned.add(id);
  }
  const current = new Set(
    plan?.nodes.filter((n) => n.status === "doing").flatMap((n) => n.pointIds) ?? [],
  );
  const place = (id: string): Place | undefined =>
    order.has(id) ? "now" : later.has(id) ? "later" : prior.has(id) ? "done" : undefined;

  // 同一个考点的本身和工具点合成一枝；枝按里面最先学的点排，没有这次的排最后
  const branches = new Map<string, { name: string; tool: boolean; points: Point[] }>();
  const seen = new Set<string>();
  for (const g of w.payload.scope ?? []) {
    const branch = branches.get(g.leaf) ?? { name: g.name, tool: true, points: [] };
    branch.tool &&= g.role === "tool";
    for (const p of g.points)
      if (place(p.id) && !seen.has(p.id)) {
        branch.points.push(p);
        seen.add(p.id);
      }
    branches.set(g.leaf, branch);
  }
  const sorting = routeTreeOrder(now, [...later]);
  const rows = [...branches]
    .filter(([, b]) => b.points.length)
    .sort(([, a], [, b]) => sorting.branches(a, b));

  const total = all.size;
  const thisTime = details.budget === null ? [...all] : now;
  const completed = new Set(details.completed);
  const thisDone = thisTime.filter((id) => completed.has(id) && !weakIds.has(id)).length;
  const remainingLater = [...later].filter((id) => !learned.has(id)).length;
  const bar = [
    { key: "done", n: learned.size, label: "已会" },
    { key: "now", n: total - learned.size - remainingLater, label: "这次" },
    { key: "later", n: remainingLater, label: "以后" },
  ].filter((x) => x.n > 0);

  const leaf = (p: Point, branchId: string) => {
    const weak = weakIds.has(p.id);
    const mark = weak ? "weak" : pointMark(w, p.id);
    const where = place(p.id);
    const known = learned.has(p.id);
    const confirm = !scope?.marks[p.id] && details.resume?.confirm.includes(p.id);
    const status = weak ? "需巩固" : confirm ? "学过，待确认" : mark ? MARK_NAME[mark] : "";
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
          {sidebar && thisTime.length
            ? `这次 ${thisDone} / ${thisTime.length} 个点`
            : details.budget === null
              ? `共 ${total} 个点`
              : `这次${now.length ? ` ${now.length} 个点` : ""}`}
          {details.budget !== null && `约 ${duration(details.thisMinutes)}`}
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
          const ok = b.points.filter((p) => learned.has(p.id)).length;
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
