import {
  PROBE_MINUTES,
  pointMinutes,
  ROUTE_WRAP_UP,
  type StudyDepth,
  type StudyKind,
  type StudyTier,
} from "@vesper/core";

export interface RouteImportance {
  /** 近年分值用于给学生看的占比。 */
  recent: number;
  /** 近十年真题分值双倍，早年真题仍有排序权重。 */
  score: number;
  needed: number;
  tested: boolean;
}

export interface RouteInput {
  purpose?: "learning" | "diagnosis";
  /** 考纲顺序。 */
  points: readonly string[];
  tiers: Readonly<Record<string, StudyTier>>;
  importance: Readonly<Record<string, RouteImportance>>;
  prereqs: Readonly<Record<string, readonly string[]>>;
  kind: StudyKind;
  depth: StudyDepth;
  minutes: number | null;
  /** 上次学过、这次应先确认的点。 */
  lastBatch: readonly string[];
  pins: Readonly<Record<string, RouteDestination>>;
  /** 本次已经测过、讲过或在测的点。 */
  locked?: readonly string[];
  assessed?: readonly string[];
  spent?: number;
  /** 测完后保留当时的批次。学习设置变化时重新切分。 */
  frozen?: boolean;
  factor?: number;
}

export type RouteDestination = "now" | "later";

export function isSplitRoute(kind: StudyKind, minutes: number | null) {
  return minutes !== null && (kind === "chapter-study" || kind === "chapter-review");
}

export function buildRoute(input: RouteInput) {
  const { tiers, importance, prereqs, kind, depth, minutes, pins } = input;
  const learning = input.purpose === "learning";
  const split = isSplitRoute(kind, minutes);
  const budget = split ? minutes : null;
  const locked = new Set(input.locked);
  const assessed = new Set(input.assessed);
  const confirm = new Set(input.lastBatch);
  const spent = input.spent ?? 0;
  const factor = input.factor ?? 1;
  const points = [...new Set(input.points)].filter(
    (id) =>
      learning ||
      depth !== "intro" ||
      kind === "topic" ||
      kind === "question" ||
      importance[id]?.tested ||
      locked.has(id),
  );
  const done = points.filter((id) => !learning && tiers[id] === "known" && !locked.has(id));
  const doneSet = new Set(done);
  const order = new Map(points.map((id, i) => [id, i]));
  const tier = (id: string) => tiers[id] ?? "none";
  const lesson = (id: string) =>
    pointMinutes(learning && tier(id) === "known" ? "likely" : tier(id), kind, depth, factor);
  const cost = (id: string) =>
    lesson(id) +
    (!learning &&
    !assessed.has(id) &&
    (tier(id) === "none" || (tier(id) === "weak" && confirm.has(id)))
      ? PROBE_MINUTES * factor
      : 0);
  const compare = (a: string, b: string) => {
    if (learning) return (order.get(a) ?? 0) - (order.get(b) ?? 0);
    const x = importance[a];
    const y = importance[b];
    return (
      Number(confirm.has(b)) - Number(confirm.has(a)) ||
      Number(!!y?.tested) - Number(!!x?.tested) ||
      Number(tier(a) === "likely") - Number(tier(b) === "likely") ||
      (y?.score ?? 0) - (x?.score ?? 0) ||
      (y?.needed ?? 0) - (x?.needed ?? 0) ||
      (order.get(a) ?? 0) - (order.get(b) ?? 0)
    );
  };
  const queue: string[] = [];
  const queued = new Set(done);
  const visiting = new Set<string>();
  function enqueue(id: string) {
    if (queued.has(id) || visiting.has(id) || !order.has(id)) return;
    visiting.add(id);
    for (const prereq of [...new Set(prereqs[id])].sort(compare)) enqueue(prereq);
    visiting.delete(id);
    queued.add(id);
    queue.push(id);
  }
  for (const id of points.filter((id) => !doneSet.has(id)).sort(compare)) enqueue(id);

  const picked = new Set<string>();
  let thisMinutes = spent;
  function pick(id: string) {
    if (picked.has(id)) return;
    picked.add(id);
    thisMinutes += cost(id);
  }
  if (budget === null) {
    for (const id of queue) pick(id);
  } else {
    // 手动移入和已开始的点先占预算；手动延后优先于自动保留。
    function pickPinned(id: string) {
      if (picked.has(id) || !order.has(id) || doneSet.has(id) || pins[id] === "later") return;
      pick(id);
      for (const dependency of prereqs[id] ?? []) pickPinned(dependency);
    }
    for (const id of queue) {
      if (pins[id] === "now") pickPinned(id);
      else if (locked.has(id) && pins[id] !== "later") pick(id);
    }
    if (!input.frozen)
      for (const id of queue) {
        if (
          picked.has(id) ||
          pins[id] === "later" ||
          prereqs[id]?.some((p) => pins[p] === "later" && !doneSet.has(p))
        )
          continue;
        if (thisMinutes + cost(id) > budget) break;
        pick(id);
      }
  }

  const now = queue.filter((id) => picked.has(id));
  const later = queue.filter((id) => !picked.has(id));
  const laterWork = later.reduce((total, id) => total + cost(id), 0);
  const laterMinutes = later.reduce((total, id) => total + lesson(id), 0) * ROUTE_WRAP_UP;
  const totalMinutes = queue.reduce((total, id) => total + lesson(id), 0) * ROUTE_WRAP_UP;
  const recent = points.reduce((total, id) => total + (importance[id]?.recent ?? 0), 0);
  const covered = now.reduce((total, id) => total + (importance[id]?.recent ?? 0), 0);
  return {
    ...(learning ? { compressible: queue.filter((id) => tier(id) === "known") } : {}),
    totalMinutes,
    budget,
    queue,
    now,
    later,
    done,
    share: recent ? covered / recent : 0,
    sessionsLeft: budget ? Math.ceil(laterWork / budget) : 0,
    thisMinutes,
    laterMinutes,
    teachingMinutes: now.reduce((total, id) => total + lesson(id), 0),
  };
}
