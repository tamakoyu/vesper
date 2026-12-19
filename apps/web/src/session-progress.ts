import { studyGoal } from "@vesper/core";
import type { ArrangementView } from "./arrangement.ts";
import { PHASE_NAMES, type Phase, type PlanView, type WidgetView } from "./session-model.ts";

type State = NonNullable<WidgetView["state"]>;
type ProgressSource = {
  phase: Phase | null;
  plan?: PlanView | null;
  scope?: WidgetView | undefined;
  card?: State | undefined;
  snapshot?: ArrangementView | undefined;
  waiting?: boolean;
  settled?: boolean;
  readOnly?: boolean;
};

export interface SessionProgress {
  stage: string;
  goal: string;
  number: string;
  label: string;
  target: "plan" | "route" | null;
  done: number;
  total: number;
  paused: boolean;
  ticks: { position: number; state: "done" | "cur" | "hold" | "todo" }[];
}

function skippedUnits(card: State) {
  return new Set([
    ...(card.arrangement?.skipped ?? []),
    ...(card.tasks ?? [])
      .filter((t) => t.status === "skipped" || t.excluded === "skip")
      .map((t) => t.unitId),
  ]);
}

function weakUnits(card: State) {
  return new Set(card.tasks?.filter((t) => t.status === "weak").map((t) => t.unitId));
}

export function weakPointsByRoute(widgets: Iterable<WidgetView>) {
  const routes = new Map<string, Set<string>>();
  for (const { state } of widgets) {
    const a = state?.arrangement;
    if (!state || !a?.routeId) continue;
    const weak = weakUnits(state);
    const skipped = skippedUnits(state);
    const points = a.units.flatMap((u) => (weak.has(u.id) && !skipped.has(u.id) ? u.pointIds : []));
    routes.set(a.routeId, new Set(points));
  }
  return routes;
}

/** 进度只跟已确认的这一份安排走。插卷期间，原卡保留着暂停时的快照。 */
function arrangementUnits(card: State, snapshot?: ArrangementView) {
  const a = card.arrangement;
  if (!a?.confirmed || a.probeOnly) return;
  const progress =
    snapshot?.arrangement?.id === a.id && snapshot.arrangement.version === a.version
      ? snapshot.progress
      : null;
  const source = progress ?? (a.paused ? a : null);
  if (!source) return;
  const skipped = skippedUnits(card);
  for (const id of source.skipped ?? []) skipped.add(id);
  const done = new Set(source.done.filter((id) => !skipped.has(id)));
  const level = a.levels[a.selected];
  const now = new Set(level.now.filter((id) => !skipped.has(id) && !done.has(id)));
  const current =
    source.active && !skipped.has(source.active) && !done.has(source.active)
      ? source.active
      : now.values().next().value;
  const weak = weakUnits(card);
  const unit = a.units.find((u) => u.id === current);
  return {
    done: done.size,
    total: done.size + now.size,
    weak: [...done].filter((id) => weak.has(id)).length,
    goal: unit ? studyGoal(unit, a) : "",
    later: level.later.length > 0,
  };
}

function planUnits(plan: PlanView) {
  const done = plan.nodes.filter((n) => n.status === "done" || n.status === "weak");
  const current =
    plan.nodes.find((n) => n.status === "doing") ?? plan.nodes.find((n) => n.status === "todo");
  return {
    done: done.length,
    total: plan.nodes.length,
    weak: done.filter((n) => n.status === "weak").length,
    goal: current?.label ?? "",
    later: false,
  };
}

export function sessionProgress({
  phase,
  plan,
  scope,
  card,
  snapshot,
  waiting,
  settled,
  readOnly,
}: ProgressSource): SessionProgress | null {
  if (readOnly) return null;
  const paused = !!card?.arrangement?.paused;
  const probing = !paused && phase === "diagnose";
  const target = probing && scope ? "route" : plan?.nodes.length ? "plan" : scope ? "route" : null;
  const units =
    probing || waiting
      ? undefined
      : card
        ? arrangementUnits(card, snapshot)
        : plan
          ? planUnits(plan)
          : undefined;
  const { done = 0, total = 0, weak = 0 } = units ?? {};
  let stage = phase ? PHASE_NAMES[phase] : "";
  let goal = units?.goal ?? "";
  const probe = scope?.state?.scope?.progress;
  if (paused) {
    stage = "批改";
    goal = "原来的学习已暂停";
  } else if (probing && probe) {
    const { asked, cap, left } = probe;
    goal = `${asked ? `第 ${asked} 题 · ` : ""}约 ${Math.max(asked, Math.min(cap, asked + left))} 题`;
  } else if (total && done === total) {
    stage = settled ? "已结算" : "待结算";
    goal = units?.later ? "这次的单元都学完了" : "这次安排的单元都学完了";
  }
  if (!stage && !total) return null;
  const number = total > 1 ? `第 ${Math.min(done + 1, total)} / ${total} 单元` : "";
  const label = [stage, goal.replace(/[。．.]+$/, ""), number, weak && `其中 ${weak} 个需巩固`]
    .filter(Boolean)
    .join("，");
  const ticks: SessionProgress["ticks"] = Array.from({ length: number ? total : 0 }, (_, i) => ({
    position: i + 1,
    state: i < done ? "done" : i === done ? (paused ? "hold" : "cur") : "todo",
  }));
  return { stage, goal, number, label, target, done, total, paused, ticks };
}
