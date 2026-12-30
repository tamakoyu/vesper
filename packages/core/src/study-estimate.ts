import type { StudyDepth, StudyMinutes, StudyMode, StudySetupV2 } from "./study-setup.ts";
import {
  lessonParts,
  STUDY_DEPTHS,
  type StudyErrorKind,
  type StudyQuestionType,
  type StudyUnit,
  type StudyUnitDraft,
  type StudyUnitLevel,
  type StudyUnitScope,
  studyComplexity,
  studyLevels,
  tierAt,
  validateStudyUnits,
} from "./study-units.ts";

/** 设计第 4 节。比例只分配初始工作，不在单元总时长之外再加讲练。 */
export const STUDY_SHARES = {
  learn: { probe: 0, teaching: 60, practice: 30, wrap: 10, grading: 0 },
  refresh: { probe: 15, teaching: 30, practice: 45, wrap: 10, grading: 0 },
  challenge: { probe: 0, teaching: 30, practice: 60, wrap: 10, grading: 0 },
  practice: { probe: 0, teaching: 15, practice: 80, wrap: 5, grading: 0 },
  explain: { probe: 0, teaching: 70, practice: 20, wrap: 10, grading: 0 },
  "paper-review": { probe: 0, teaching: 50, practice: 30, wrap: 10, grading: 10 },
} as const;

export const STUDY_COSTS = {
  learn: { intro: 9, solid: 15, deep: 22, advanced: 30 },
  refresh: { intro: 4, solid: 7, deep: 11, advanced: 16 },
  challenge: { intro: 12, solid: 20, deep: 30, advanced: 45 },
  practice: { choice: [2, 4], multi: [2, 4], blank: [3, 6], essay: [8, 18] },
  explain: { intro: [8, 15], solid: [15, 25], deep: [25, 40], advanced: [40, 60] },
  grading: { choice: [0.5, 1], multi: [0.5, 1], blank: [0.5, 1], essay: [2, 4] },
  review: { calculation: [2, 4], reading: [2, 4], method: [5, 8], concept: [8, 15] },
  confirmation: 3,
  probe: 2.5,
  quickCount: 6,
  minWrap: 2,
  maxWrap: 15,
} as const;

const midpoint = ([min, max]: readonly [number, number]) => (min + max) / 2;

export interface StudyPaperQuestion {
  /** 卷内唯一的材料位置。 */
  id: string;
  type: StudyQuestionType;
}

/** 判卷发生在安排之前。等待单独记录，绝不进入学习预算和速度样本。 */
export function estimateGrading(questions: readonly StudyPaperQuestion[]) {
  const ids = new Set<string>();
  let waitingMinutes = 0;
  for (const q of questions) {
    if (!q.id.trim() || ids.has(q.id)) throw new Error(`判卷题号为空或重复：${q.id}`);
    ids.add(q.id);
    waitingMinutes += midpoint(STUDY_COSTS.grading[q.type]);
  }
  return waitingMinutes;
}

export interface GradedStudyQuestion extends StudyPaperQuestion {
  /** 正确题为 null。同类错误还要按具体错因 id 区分。 */
  cause: { id: string; kind: StudyErrorKind } | null;
  pointIds?: string[];
  leaves?: string[];
}

/** 批改后再按实际错因成组，同一错因只讲一次，正确题在全部讲评时对照。 */
export function paperReviewUnits(rows: readonly GradedStudyQuestion[]): StudyUnitDraft[] {
  const groups = new Map<string, GradedStudyQuestion[]>();
  for (const row of rows) {
    if (row.cause && !row.cause.id.trim()) throw new Error("缺少错因 id");
    const key = row.cause ? `cause:${row.cause.id}` : `correct:${row.id}`;
    const group = groups.get(key) ?? [];
    if (group.length && group[0]?.cause?.kind !== row.cause?.kind)
      throw new Error(`错因类型不一致：${key}`);
    group.push(row);
    groups.set(key, group);
  }
  return Array.from(groups, ([id, group]) => {
    const questionIds = group.map((q) => q.id);
    const error = group[0]?.cause?.kind;
    const goal = error
      ? `讲第 ${questionIds.join("、")} 题的${questionIds.length > 1 ? "共同" : ""}错因`
      : `对照第 ${questionIds[0]} 题的解法`;
    return {
      id,
      kind: "correction",
      goal,
      pointIds: [...new Set(group.flatMap((q) => q.pointIds ?? []))],
      leaves: [...new Set(group.flatMap((q) => q.leaves ?? []))],
      materials: questionIds,
      required: [],
      optional: [],
      additions: error
        ? { solid: goal, deep: "对照正确步骤", advanced: "换题巩固同一方法" }
        : { deep: goal, advanced: "归纳可复用的步骤" },
      completion: error ? "能独立改正出错步骤" : "能说明解法依据",
      review: { questionIds, ...(error ? { error } : {}) },
    };
  });
}

/** 安排按四档、实际题按难度 1–5，在同一题型区间内等距取值。 */
export function exerciseCost(type: StudyQuestionType, depth: StudyDepth | number) {
  const [min, max] = STUDY_COSTS.practice[type];
  const position =
    typeof depth === "number"
      ? (depth - 1) / 4
      : STUDY_DEPTHS.indexOf(depth) / (STUDY_DEPTHS.length - 1);
  return min + (max - min) * position;
}

function unitLevel(
  mode: StudyMode,
  u: StudyUnitDraft,
  depth: StudyDepth,
  content: string,
  pace: number,
  tier: StudyUnitDraft["tier"],
): StudyUnitLevel {
  const { teaching, practice } = STUDY_SHARES[mode];
  const minutes = { teaching: 0, guided: 0, practice: 0, correction: 0 };
  let retest = 0;
  let checkMinutes = 0;
  let mastery = u.masteryFactor ?? 1;
  if (
    !content ||
    (mode === "refresh" && tier === "known") ||
    (mode === "paper-review" && u.review && !u.review.error && depth !== "deep")
  ) {
    return { content: "", minutes, retestMinutes: 0, rawMinutes: 0, estimatedMinutes: 0 };
  }
  switch (mode) {
    case "learn":
    case "refresh":
    case "challenge":
    case "explain": {
      const base =
        mode === "explain" ? midpoint(STUDY_COSTS.explain[depth]) : STUDY_COSTS[mode][depth];
      if (mode === "learn" && u.covered) {
        const { verified, check, fresh } = lessonParts(u, depth);
        // 各档冷启动时长是累计值。只计未讲的增量，待验证的部分合用一道正式题。
        let prior = 0;
        let extra = 0;
        for (const d of STUDY_DEPTHS) {
          if (u.additions[d]) {
            if (!u.covered[d]) extra += STUDY_COSTS.learn[d] - prior;
            prior = STUDY_COSTS.learn[d];
          }
          if (d === depth) break;
        }
        checkMinutes = check.length ? 5 : 0;
        minutes.practice =
          extra / 3 + checkMinutes + (!extra && !checkMinutes ? STUDY_COSTS.confirmation : 0);
        minutes.guided = (extra * 2) / 9;
        minutes.teaching = (extra * 4) / 9;
        content = [
          verified.length && "已独立做对的直接用，不重讲",
          check.length && `先用一道正式题验证，做对就过，卡住只补那一步：${check.join("；")}`,
          fresh.length && `新学：${fresh.join("；")}`,
          !extra && !check.length && "直接做一道应用题",
        ]
          .filter(Boolean)
          .join("。");
        break;
      }
      if (mode === "learn" && tier === "known") {
        // 保留原估时，给衔接或应用留出时间。
        mastery = STUDY_COSTS.confirmation / base;
        minutes.teaching = base / 3;
        minutes.guided = base - minutes.teaching;
        content = `应用已学内容：${u.goal}`;
        break;
      }
      // 简短回顾与复验共用确认时间。高两档各多一道独立题，只加该档的练习份额。
      const brief = mode === "refresh" && tier === "likely";
      const lesson = brief ? STUDY_COSTS.confirmation : base;
      const onlyOriginal = mode === "explain" && depth === "intro";
      minutes.practice = onlyOriginal ? 0 : (lesson * practice) / (teaching + practice);
      const explanation = lesson - minutes.practice;
      if (brief && (depth === "deep" || depth === "advanced"))
        minutes.practice += (base * practice) / (teaching + practice);
      if (mode === "learn") minutes.guided = explanation / 3;
      if (mode === "challenge" || mode === "refresh") minutes.correction = explanation / 2;
      minutes.teaching = explanation - minutes.guided - minutes.correction;
      break;
    }
    case "practice": {
      if (!u.exercise || u.kind !== "question") throw new Error(`${u.id} 缺少独立正式题`);
      const { type, guided, reteach, retest: check } = u.exercise;
      const solve = exerciseCost(type, depth);
      const feedback = (solve * teaching) / practice;
      const part = feedback / (1 + Number(!!guided) + Number(!!reteach));
      minutes.correction = part;
      if (guided) minutes.guided = part;
      if (reteach) minutes.teaching = part;
      if (check) retest = exerciseCost(check, depth);
      minutes.practice = solve + retest;
      break;
    }
    case "paper-review": {
      if (!u.review) throw new Error(`${u.id} 缺少讲评题号`);
      const error = u.review.error;
      if (!error) minutes.teaching = STUDY_COSTS.confirmation;
      else {
        minutes.correction = midpoint(STUDY_COSTS.review[error]);
        if (depth === "advanced") minutes.practice = (minutes.correction * practice) / teaching;
      }
      break;
    }
  }
  const factor = studyComplexity(u) * mastery;
  const rawMinutes =
    (minutes.teaching + minutes.guided + minutes.practice + minutes.correction) * factor;
  if (!Number.isFinite(rawMinutes * pace) || rawMinutes * pace <= 0)
    throw new Error(`${u.id} 估时不合法`);
  for (const key of Object.keys(minutes) as (keyof typeof minutes)[]) minutes[key] *= factor * pace;
  return {
    content,
    minutes,
    retestMinutes: retest * factor * pace,
    ...(checkMinutes ? { checkMinutes: checkMinutes * factor * pace } : {}),
    rawMinutes,
    estimatedMinutes: rawMinutes * pace,
  };
}

function expandUnit(
  u: StudyUnitDraft,
  mode: StudyMode,
  pace: number,
  confirm: Record<StudyDepth, boolean>,
): StudyUnit {
  if (mode === "practice" && !u.additions.intro) throw new Error(`${u.id} 专项正式题缺少基础档`);
  if (mode === "paper-review" && u.additions.intro) throw new Error("只批改档不能排入讲评");
  const parts: string[] = [];
  const levels = studyLevels((depth) => {
    const addition = u.additions[depth];
    if (addition) parts.push(addition);
    return unitLevel(
      mode,
      u,
      depth,
      parts.join("；") || (confirm[depth] ? u.goal : ""),
      pace,
      confirm[depth] ? "likely" : tierAt(u, depth),
    );
  });
  return { ...u, levels };
}

export interface StudyEstimateInput
  extends Pick<StudySetupV2, "probe" | "probeOnly" | "questionCount"> {
  mode: StudyMode;
  recommended: StudyDepth;
  /** 缺省按各档估时，null 表示不限。 */
  minutes?: StudyMinutes;
  scope: StudyUnitScope;
  /** 专项每个单元一题，批改讲评传 paperReviewUnits 的结果。 */
  units: readonly StudyUnitDraft[];
  paceFactor?: number;
  /** 接下来各道待测题的原始估时，空列表表示结束诊断。 */
  probes?: readonly number[];
  progress?: {
    /** 有效时间，已包含已用测底、收尾与正在进行的任务。 */
    spent: number;
    /** 明确限定练习量时，自动重排不得从以后补入。 */
    allowedNow?: readonly string[];
    /** 自动重排按已确认目标装单元，快速查漏仍按原选择算。 */
    targetMinutes?: number;
    wrapSpent?: number;
    probeSpent?: number;
    probeCount?: number;
    /** 刚进测底、还未发首题时也不能再套开场门槛。 */
    diagnosing?: boolean;
    /** 测底中改时长，首道待测题按当前可用最短题型预留，未乘速度。 */
    nextProbeMinutes?: Record<StudyDepth, number>;
    done?: readonly string[];
    startedDepths?: Readonly<Record<string, StudyDepth>>;
    /** 续学时重排跳过的前置，不撤销此前已经开始的后续单元。 */
    reopened?: readonly string[];
    active?: { id: string; remaining: number };
  };
}

function nonnegative(n: number) {
  if (!Number.isFinite(n) || n < 0) throw new Error("用时必须是有限非负数");
  return n;
}

function wrap(mode: StudyMode, target: number) {
  return Math.min(
    STUDY_COSTS.maxWrap,
    Math.max(STUDY_COSTS.minWrap, (target * STUDY_SHARES[mode].wrap) / 100),
  );
}

/** 反解最短时长，保证延长到该时长时仍装得下收尾。 */
function finish(mode: StudyMode, work: number, wrapSpent: number) {
  if (!work) return 0;
  const net = work - wrapSpent;
  const target = net / (1 - STUDY_SHARES[mode].wrap / 100);
  return net + Math.max(wrapSpent, wrap(mode, target));
}

export function studyBudget(
  mode: StudyMode,
  target: StudyMinutes,
  spent = 0,
  active = 0,
  wrapSpent = 0,
) {
  nonnegative(spent);
  nonnegative(active);
  if (nonnegative(wrapSpent) > spent) throw new Error("已用收尾超出有效时间");
  if (target === null) return { wrapRemaining: null, remaining: null, available: null };
  const wrapRemaining = Math.max(0, wrap(mode, nonnegative(target)) - wrapSpent);
  const remaining = Math.max(0, target - spent - wrapRemaining);
  return { wrapRemaining, remaining, available: Math.max(0, remaining - active) };
}

// 浮点加法误差不能让恰好装满的最后一个单元被挤出去。
function fits(cost: number, budget: number) {
  return cost <= budget || cost - budget <= Number.EPSILON * Math.max(1, cost, budget) * 16;
}

/** 仅供展示和回填自定时长。向上取整，避免延长后仍装不下最后一题。 */
export function displayStudyMinutes(minutes: number) {
  const integer = Math.floor(nonnegative(minutes));
  return integer > 0 && fits(minutes, integer) ? integer : Math.ceil(minutes);
}

/** 选择的时长是上限，计时目标按本次实际排入的内容计算。 */
export function studyTargetMinutes(minutes: StudyMinutes | undefined, nowMinutes: number) {
  if (minutes === null || !nowMinutes) return minutes ?? null;
  return Math.min(minutes ?? Infinity, displayStudyMinutes(nowMinutes));
}

interface Task {
  id: string;
  required: string[];
  cost: number;
}

const sum = (tasks: Task[]) => tasks.reduce((n, t) => n + t.cost, 0);

function pack(tasks: Task[], available: number, allowed?: ReadonlySet<string>) {
  const now: Task[] = [];
  const later: Task[] = [];
  const deferred = new Set<string>();
  let used = 0;
  for (const task of tasks) {
    if (
      (allowed && !allowed.has(task.id)) ||
      task.required.some((id) => deferred.has(id)) ||
      !fits(used + task.cost, available)
    ) {
      deferred.add(task.id);
      later.push(task);
    } else {
      now.push(task);
      used += task.cost;
    }
  }
  return { now, later, used };
}

/** 沿用相同时长逐次装完整单元。null 表示存在整节课也放不下的单元。 */
function sessionsAfter(tasks: Task[], mode: StudyMode, target: StudyMinutes) {
  const capacity = studyBudget(mode, target).available ?? Infinity;
  let count = 0;
  let pending = tasks;
  while (pending.length) {
    const { now, later } = pack(pending, capacity);
    if (!now.length) return null;
    pending = later;
    count++;
  }
  return count;
}

function fullCap(minutes: StudyMinutes) {
  // H7 diagnosticCap 与限时路线的 1/3 测底预算。
  if (minutes === null) return 40;
  const base = minutes < 60 ? 6 : minutes < 120 ? 12 : minutes < 240 ? 20 : 30;
  return Math.min(base, Math.floor(minutes / 3 / STUDY_COSTS.probe));
}

export function quickReview(input: Pick<StudySetupV2, "mode" | "probe" | "probeOnly">) {
  return input.mode === "refresh" && (input.probe ?? "quick") === "quick" && !input.probeOnly;
}

function diagnosis(
  input: StudyEstimateInput,
  depth: StudyDepth,
  quickBase: number,
  available: number,
  unknown: number,
) {
  const { mode, probe = "quick", minutes = null, progress, paceFactor = 1 } = input;
  const none = { count: 0, minutes: 0, countLimit: 0, timeLimit: 0 };
  if (mode !== "refresh" || probe === "none" || progress?.active || progress?.done?.length)
    return none;
  const quick = probe === "quick";
  const adaptive = quickReview(input);
  const countLimit = quick ? STUDY_COSTS.quickCount : fullCap(minutes);
  const timeLimit = quick
    ? (quickBase * STUDY_SHARES.refresh.probe) / 100
    : minutes === null
      ? null
      : minutes / 3;
  const time = Math.min(available, (timeLimit ?? Infinity) - (progress?.probeSpent ?? 0));
  const limit = Math.min(
    unknown,
    countLimit - (progress?.probeCount ?? 0),
    input.probes?.length ?? Infinity,
  );
  let count = 0;
  let used = 0;
  const estimate = adaptive ? exerciseCost("choice", depth) : STUDY_COSTS.probe;
  const first = adaptive ? (progress?.nextProbeMinutes?.[depth] ?? estimate) : estimate;
  while (count < limit) {
    const next = (input.probes?.[count] ?? (count ? estimate : first)) * paceFactor;
    if (!(nonnegative(next) > 0)) throw new Error("测底题用时必须大于零");
    if (!fits(used + next, time)) break;
    used += next;
    count++;
  }
  if (adaptive && !progress?.diagnosing && !progress?.probeCount && count < Math.min(3, unknown))
    return { count: 0, minutes: 0, countLimit, timeLimit };
  return { count, minutes: used, countLimit, timeLimit };
}

function splitLevel(
  input: StudyEstimateInput,
  units: StudyUnit[],
  depth: StudyDepth,
  retestKnown: boolean,
) {
  const { mode, progress } = input;
  const target = progress?.targetMinutes ?? input.minutes ?? null;
  const spent = progress?.spent ?? 0;
  const wrapSpent = progress?.wrapSpent ?? 0;
  const active = progress?.active;
  const done = new Set(progress?.done);
  const budget = studyBudget(mode, target, spent, active?.remaining, wrapSpent);
  const pending = units.filter(
    (u) => u.levels[depth].estimatedMinutes > 0 && !done.has(u.id) && u.id !== active?.id,
  );
  const tasks = input.probeOnly
    ? []
    : pending.map((u) => ({
        id: u.id,
        required: u.required,
        cost: u.levels[depth].estimatedMinutes,
      }));
  const capacity = budget.available ?? Infinity;
  // 不为测底挤掉最后一个能开讲的完整单元。
  const ids = new Set(tasks.map((t) => t.id));
  const ready = tasks.filter((t) => !t.required.some((id) => ids.has(id)));
  const minimum = ready.length ? Math.min(...ready.map((t) => t.cost)) : 0;
  const allowed = progress?.allowedNow ? new Set(progress.allowedNow) : undefined;
  const issued = progress?.probeCount ?? 0;
  const points = (list: StudyUnit[]) => [...new Set(list.flatMap((u) => u.pointIds))];
  // 同一个细点可能拆成多个讲练单元。明确重测时每点一道，不重复占预算。
  const candidates = retestKnown ? points(pending) : undefined;
  const unknown = pending.filter((u) => (tierAt(u, depth) ?? "none") === "none");
  const limit = candidates
    ? candidates.length - issued
    : quickReview(input)
      ? points(unknown).length - issued
      : unknown.length;
  // 不限和未改时长均按本档讲练加一次收尾，不把测底本身算进基数。
  const quickBase =
    input.minutes ??
    finish(
      mode,
      pending.reduce((n, u) => n + u.levels[depth].estimatedMinutes, 0),
      0,
    );
  const schedule = (count: number) => {
    const probe = diagnosis(input, depth, quickBase, capacity - minimum, count);
    return { probe, ...pack(tasks, capacity - probe.minutes, allowed) };
  };
  let plan = schedule(limit);
  let retest = candidates;
  // 讲练和测底共用本次路线。若预留测底后有点排到了以后，逐题退回预算再装入完整单元。
  if (candidates && !input.probeOnly) {
    while (plan.probe.count) {
      const included = new Set(plan.now.map((t) => t.id));
      retest = points(pending.filter((u) => included.has(u.id)));
      if (retest.length >= plan.probe.count + issued) break;
      plan = schedule(plan.probe.count - 1);
    }
  }
  const { now, later, used } = plan;
  const probe = { ...plan.probe, ...(retest && plan.probe.count ? { retest } : {}) };
  const started = spent + (active?.remaining ?? 0) + probe.minutes;
  const nowWork = started + used;
  // 本次和整份安排分别按一次收尾估时。以后只列净工作量，不再叠加收尾或测底。
  const nowMinutes = finish(mode, nowWork, wrapSpent);
  const laterMinutes = sum(later);
  const minutes = finish(mode, nowWork + laterMinutes, wrapSpent);
  const nowIds = [...(active ? [active.id] : []), ...now.map((t) => t.id)];
  const laterIds = later.map((t) => t.id);
  const retests = new Set(units.filter((u) => u.exercise?.retest).map((u) => u.id));
  return {
    minutes,
    now: nowIds,
    later: laterIds,
    nowMinutes,
    laterMinutes,
    probe,
    budget,
    wrapMinutes: nowMinutes - nowWork,
    minimumMinutes: finish(mode, started + minimum, wrapSpent),
    sessionsLeft: sessionsAfter(later, mode, target),
    ...(mode === "practice"
      ? {
          questions: {
            now: nowIds.length,
            later: laterIds.length,
            extendToMinutes: later.length ? minutes : null,
          },
          retests: {
            now: nowIds.filter((id) => retests.has(id)).length,
            later: laterIds.filter((id) => retests.has(id)).length,
          },
        }
      : {}),
  };
}

/** 同一份草稿一次展开四档。时间均为分钟，展示或回填整数分钟时才向上取整。 */
export function estimateStudy(input: StudyEstimateInput) {
  const { mode, scope, minutes, progress, questionCount, paceFactor = 1 } = input;
  if (minutes != null && (!Number.isSafeInteger(minutes) || minutes <= 0))
    throw new Error("本次时长必须是正整数或不限");
  if (!Number.isFinite(paceFactor) || paceFactor <= 0) throw new Error("个人速度系数不合法");
  if (input.probeOnly && (mode !== "refresh" || input.probe === "none"))
    throw new Error("只做摸底需要开启复习测底");
  const ordered = validateStudyUnits(input.units, scope);
  if (
    questionCount !== undefined &&
    (mode !== "practice" ||
      !Number.isSafeInteger(questionCount) ||
      questionCount <= 0 ||
      questionCount > ordered.length)
  )
    throw new Error("专项题量不合法或正式题不足");
  // 主动复习且所选范围全会时，按 likely 的短回顾和复验计时。保留原始掌握证据。
  const confirmKnown = studyLevels(
    (d) => mode === "refresh" && ordered.every((u) => tierAt(u, d) === "known"),
  );
  const units = ordered
    .slice(0, questionCount)
    .map((u) => expandUnit(u, mode, paceFactor, confirmKnown));
  const {
    done = [],
    active,
    probeCount = 0,
    probeSpent = 0,
    wrapSpent = 0,
    spent = 0,
  } = progress ?? {};
  if (
    nonnegative(probeSpent) + wrapSpent > spent ||
    !Number.isSafeInteger(probeCount) ||
    probeCount < 0
  )
    throw new Error("已用测底、收尾或题数不合法");
  const byId = new Map(units.map((u) => [u.id, u]));
  const started = [...done, ...(active ? [active.id] : [])];
  if (started.some((id) => !byId.has(id)) || new Set(started).size !== started.length)
    throw new Error("进度单元重复或超出范围");
  const completed = new Set(done);
  for (const unit of units) {
    if (unit.id !== active?.id && !completed.has(unit.id)) continue;
    for (const id of unit.required) {
      // 改档后前置可能重新待学，已经按旧档开始的单元仍保留。
      const prerequisite = byId.get(id);
      const depth = progress?.startedDepths?.[unit.id] ?? input.recommended;
      if (
        !completed.has(id) &&
        !progress?.reopened?.includes(id) &&
        !(mode === "refresh" && prerequisite && tierAt(prerequisite, depth) === "known")
      )
        throw new Error(`${unit.id} 进度缺少已完成前置：${id}`);
    }
  }
  return {
    mode,
    recommended: input.recommended,
    units,
    levels: studyLevels((depth) =>
      splitLevel(input, units, depth, confirmKnown[depth] && input.probe === "full"),
    ),
  };
}
