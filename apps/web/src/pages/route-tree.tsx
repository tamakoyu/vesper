/**
 * 学习路线的树状图：专题 → 考点 → 细知识点。
 * 这次学的点标着顺序号，学会了打勾，以后学的收在各自的枝上，点开能看；点一下点在「这次 / 以后」之间换。
 */
import { routeMinutesText } from "@vesper/core";
import { useState } from "react";
import type { PlanView, WidgetView } from "../session-model.ts";
import { MARK_NAME, MARK_SIGN, pointMark, usePointAction } from "./scope-map.tsx";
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
  const first = (points: Point[]) =>
    Math.min(...points.map((p) => order.get(p.id) ?? Number.POSITIVE_INFINITY));
  const rows = [...branches]
    .filter(([, b]) => b.points.length)
    .sort(([, a], [, b]) => first(a.points) - first(b.points));

  const total = route.now.length + route.later.length + details.done.length;
  const nowDone = route.now.filter((id) => learned.has(id)).length;
  const bar = [
    { key: "done", n: details.done.length + nowDone, label: "已会" },
    { key: "now", n: route.now.length - nowDone, label: "这次" },
    { key: "later", n: route.later.length, label: "以后" },
  ].filter((x) => x.n > 0);

  const leaf = (p: Point) => {
    const mark = pointMark(w, p.id);
    const where = place(p.id);
    const known = where === "done" || learned.has(p.id) || mark === "known" || mark === "inferred";
    const confirm = !scope?.marks[p.id] && details.resume?.confirm.includes(p.id);
    const status = confirm ? "学过，待确认" : mark ? MARK_NAME[mark] : "";
    const reason = scope?.reasons?.[p.id];
    const why = [
      reason && reason.text !== "本次作答" ? reason.text : undefined,
      !reason ? scope?.prior?.[p.id]?.why : undefined,
    ].find(Boolean);
    const choice = action(p.id, p.name);
    const node = known ? "✓" : mark === "weak" || mark === "prior-weak" ? "✗" : order.get(p.id);
    const inner = (
      <>
        <span className="rt-dot" aria-hidden="true">
          {node ?? (mark && mark !== "skip" ? MARK_SIGN[mark] : "")}
        </span>
        <span className="rt-name">{p.name}</span>
        {(why || status) && <small>{why ?? status}</small>}
      </>
    );
    const cls = `rt-point ${known ? "known" : (where ?? "")}${mark === "weak" || mark === "prior-weak" ? " weak" : ""}${current.has(p.id) ? " cur" : ""}`;
    return (
      <li key={p.id} className={cls} aria-current={current.has(p.id) ? "step" : undefined}>
        {choice ? (
          <button
            type="button"
            aria-label={`${p.name}，${status || (where === "later" ? "以后" : "这次")}，${choice.label}`}
            aria-pressed={choice.pressed}
            aria-busy={pending === p.id}
            title={choice.label}
            onClick={choice.run}
          >
            {inner}
          </button>
        ) : (
          <span>{inner}</span>
        )}
      </li>
    );
  };

  return (
    <div className="route-tree">
      <div className="rt-root">
        <b>{w.payload.title || "学习路线"}</b>
        <span>
          整体约 {routeMinutesText(details.totalMinutes)} · 这次 {route.now.length} 个点约{" "}
          {routeMinutesText(details.thisMinutes)}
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
          const shown = b.points
            .filter((p) => place(p.id) !== "later")
            .sort((x, y) => (order.get(x.id) ?? 0) - (order.get(y.id) ?? 0));
          const hidden = b.points.filter((p) => place(p.id) === "later");
          const open = opened.has(id);
          const ok = b.points.filter(
            (p) => place(p.id) === "done" || learned.has(p.id) || pointMark(w, p.id) === "known",
          ).length;
          return (
            <li key={id} className={`rt-branch${shown.length ? "" : " later"}`}>
              <div className={`rt-leaf${b.tool ? " tool" : ""}`}>
                <span>{b.name}</span>
                <small>
                  {ok} / {b.points.length}
                </small>
              </div>
              <ul className="rt-points">
                {shown.map(leaf)}
                {open && hidden.map(leaf)}
                {hidden.length > 0 && (
                  <li className="rt-point more">
                    <button
                      type="button"
                      aria-expanded={open}
                      onClick={() =>
                        setOpened((s) => {
                          const next = new Set(s);
                          if (!next.delete(id)) next.add(id);
                          return next;
                        })
                      }
                    >
                      <span className="rt-dot" aria-hidden="true" />
                      <span className="rt-name">{open ? "收起" : `以后 ${hidden.length} 个`}</span>
                    </button>
                  </li>
                )}
              </ul>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
