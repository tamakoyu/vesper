import type {
  Arrangement,
  ArrangementChange,
  arrangementProgress,
  completedLesson,
  studyContinuation,
  WidgetView,
} from "@vesper/agent";
import {
  displayStudyMinutes,
  estimateStudy,
  paperReviewUnits,
  quickReview,
  STUDY_DEPTHS,
  type StudyDepth,
  type StudyMode,
  type StudyUnitDraft,
  studyTargetMinutes,
} from "@vesper/core";

export type Continuation = NonNullable<ReturnType<typeof studyContinuation>>;
export interface ArrangementView {
  arrangement: Arrangement | null;
  progress: ReturnType<typeof arrangementProgress>;
  continuation?: Continuation;
  completed?: ReturnType<typeof completedLesson>;
}

export const levelNames: Record<StudyMode, [string, string, string, string]> = {
  learn: ["入门", "扎实", "深入", "综合"],
  refresh: ["快速回顾", "重点查漏", "全面复习", "综合巩固"],
  challenge: ["拆关键步骤", "独立攻题", "变式迁移", "跨章综合"],
  practice: ["基础", "标准", "强化", "混合挑战"],
  explain: ["只讲原题", "讲透同类", "再加变式", "延伸难题"],
  "paper-review": ["只批改", "重点讲错题", "全部讲评", "讲评并巩固"],
};
export function depthName(mode: StudyMode, depth: StudyDepth) {
  return levelNames[mode][STUDY_DEPTHS.indexOf(depth)];
}
export function duration(minutes: number | null, exact = false) {
  if (minutes === null) return "不限";
  const whole = displayStudyMinutes(minutes);
  const n = !exact && whole >= 60 ? Math.round(whole / 5) * 5 : whole;
  return n < 60
    ? `${n} 分钟`
    : n % 60
      ? `${Math.floor(n / 60)} 小时 ${n % 60} 分`
      : `${n / 60} 小时`;
}
export function arrangementTitle(a: Arrangement) {
  return [
    a.probeOnly ? "只做摸底" : depthName(a.mode, a.selected),
    a.mode === "paper-review" && a.selected === "intro"
      ? ""
      : duration(
          a.confirmed || a.minutes === undefined ? a.targetMinutes : a.minutes,
          quickReview(a) || (a.minutes != null && (!a.confirmed || a.minutes === a.targetMinutes)),
        ),
  ]
    .filter(Boolean)
    .join(" · ");
}
export function currentArrangement(widgets: Iterable<WidgetView>) {
  let latest: Arrangement | undefined;
  for (const w of widgets) {
    const a = w.state?.arrangement;
    if (w.status !== "expired" && a && (!latest || a.version > latest.version)) latest = a;
  }
  return latest;
}
export function continuationAction(c: Continuation) {
  if (c.widgetId && !c.pendingGrade) return { widgetId: c.widgetId };
  return {
    change: { version: c.version, resume: { arrangementId: c.arrangementId, unitId: c.unitId } },
  };
}

// 未开讲时用接口的单元、速度与四档切分。已开讲的实时用时和扩题模板由服务端补齐。
export function localPreview(a: Arrangement, patch: ArrangementChange): Arrangement | undefined {
  const selected = patch.depth ?? a.selected;
  const atDepth = <T extends StudyUnitDraft>(u: T) =>
    u.tiers ? { ...u, tier: u.tiers[selected] } : u;
  const options = {
    ...a,
    ...patch,
    selected,
    source: a.source.map(atDepth),
    units: a.units.map(atDepth),
  };
  if (
    a.confirmed ||
    (!!a.previousLesson && patch.depth !== undefined) ||
    (patch.depth !== undefined &&
      patch.depth !== a.selected &&
      (a.mode === "learn" || a.mode === "refresh") &&
      a.units.some((u) => u.tier !== undefined && !u.tiers))
  )
    return;
  const preview = (value: Arrangement) => ({
    ...value,
    targetMinutes: studyTargetMinutes(value.minutes, value.levels[selected].nowMinutes),
  });
  if (Object.keys(patch).every((k) => k === "version" || k === "depth")) return preview(options);
  const { mode, source, materials, questionCount, questionNos, unitIds } = options;
  if (questionCount && questionCount > source.length) return;
  let units = source;
  if (a.graded && questionNos)
    units = paperReviewUnits(a.graded.filter((q) => questionNos.includes(q.id)));
  if (unitIds)
    units = units
      .filter((u) => unitIds.includes(u.id))
      .map((u) => ({ ...u, optional: u.optional.filter((id) => unitIds.includes(id)) }));
  const estimate = estimateStudy({
    ...options,
    units,
    scope: {
      pointIds: source.flatMap((u) => u.pointIds),
      leaves: source.flatMap((u) => u.leaves),
      materials,
    },
  });
  return preview({ ...options, ...estimate, mode });
}

export function selection(a: Arrangement) {
  return (
    a.graded
      ?.filter(
        (q) =>
          (!a.questionNos || a.questionNos.includes(q.id)) && (a.selected === "deep" || !!q.cause),
      )
      .map((q) => q.id) ?? []
  );
}

export function groups(a: Arrangement, byCause: boolean) {
  const map = new Map<string, string[]>();
  for (const q of a.graded ?? []) {
    const key = byCause ? (q.cause?.id ?? "正确题") : q.id;
    const group = map.get(key) ?? [];
    group.push(q.id);
    map.set(key, group);
  }
  return [...map].map(([key, nos]) => ({
    label: byCause ? `${key.replace(/^[^:]+:/, "")} · ${nos.join("、")}` : `第 ${key} 题`,
    nos,
  }));
}

export function previewProblem(a: Arrangement, patch: ArrangementChange) {
  if (patch.unitIds?.length === 0) return "还没选择学习范围";
  if (patch.questionNos?.length === 0) return "还没选题";
  if (patch.minutes != null && (!Number.isSafeInteger(patch.minutes) || patch.minutes <= 0))
    return "时间须为正整数";
  const n = patch.questionCount;
  if (n !== undefined && (!Number.isSafeInteger(n) || n <= 0 || n > 500))
    return "题量须为 1 至 500 的整数";
  if (patch.unitIds) {
    const missing = a.source.find(
      (u) => patch.unitIds?.includes(u.id) && u.required.some((k) => !patch.unitIds?.includes(k)),
    );
    if (missing) return `${missing.goal}缺少必要前置`;
  }
}

export function canBegin(a: Arrangement) {
  const l = a.levels[a.selected];
  return !!(l.now.length || l.probe.count || (a.mode === "paper-review" && a.selected === "intro"));
}

// 只摸底没有待讲单元，minimumMinutes 为零。用同一估时器查找能出第一题的最短时长。
export function minimumDuration(a: Arrangement) {
  const l = a.levels[a.selected];
  if (!a.probeOnly || a.confirmed || l.probe.count || a.minutes == null)
    return displayStudyMinutes(l.minimumMinutes);
  const fits = (minutes: number | null) =>
    !!localPreview(a, { version: a.version, minutes })?.levels[a.selected].probe.count;
  if (!fits(null)) return 0;
  let lower = a.minutes,
    upper = lower + 1;
  while (!fits(upper)) upper *= 2;
  while (lower + 1 < upper) {
    const middle = Math.floor((lower + upper) / 2);
    if (fits(middle)) upper = middle;
    else lower = middle;
  }
  return upper;
}
