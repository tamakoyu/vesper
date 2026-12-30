import { expect, it } from "vitest";
import {
  displayStudyMinutes,
  estimateGrading,
  estimateStudy,
  type GradedStudyQuestion,
  paperReviewUnits,
  STUDY_COSTS,
  STUDY_SHARES,
  type StudyEstimateInput,
  studyBudget,
} from "./study-estimate.ts";
import { STUDY_MODES, type StudyMinutes, type StudyMode } from "./study-setup.ts";
import { STUDY_DEPTHS, type StudyUnitDraft } from "./study-units.ts";

const scope = {
  pointIds: ["代数#行列式"],
  leaves: ["代数"],
  materials: Array.from({ length: 60 }, (_, i) => `T${i}`),
};
function lesson(i: number, patch: Partial<StudyUnitDraft> = {}): StudyUnitDraft {
  return {
    id: `u${i}`,
    kind: "lesson",
    goal: `方法 ${i}`,
    pointIds: scope.pointIds,
    leaves: scope.leaves,
    materials: [`T${i}`],
    required: [],
    optional: [],
    completion: "独立说明依据",
    additions: { intro: "理解定义", solid: "独立计算", deep: "辨别易错点", advanced: "跨题型应用" },
    ...patch,
  };
}
const lessons = (n: number) => Array.from({ length: n }, (_, i) => lesson(i));
const paper: GradedStudyQuestion[] = [
  { id: "T0", type: "choice", cause: { id: "符号", kind: "calculation" } },
  { id: "T1", type: "blank", cause: { id: "符号", kind: "calculation" } },
  { id: "T2", type: "essay", cause: { id: "换元", kind: "method" } },
  { id: "T3", type: "multi", cause: null },
  { id: "T4", type: "essay", cause: { id: "边界", kind: "concept" } },
];
function input(mode: StudyMode, minutes: StudyMinutes = 30, n = 10): StudyEstimateInput {
  const units =
    mode === "paper-review"
      ? paperReviewUnits(paper)
      : lessons(n).map((u) =>
          mode === "practice"
            ? { ...u, kind: "question" as const, exercise: { type: "blank" as const } }
            : u,
        );
  return { mode, scope, minutes, recommended: "solid", units };
}

for (const mode of Object.keys(STUDY_MODES) as StudyMode[]) {
  it.each([30, 60, 120, 240, 47, null])(
    `${STUDY_MODES[mode]}四档 · %s 分，时间守恒且可重复`,
    (minutes) => {
      const args = input(mode, minutes);
      const before = structuredClone(args);
      const result = estimateStudy(args);
      expect(estimateStudy(args)).toEqual(result);
      expect(args).toEqual(before);
      expect(Object.values(STUDY_SHARES[mode]).reduce<number>((a, b) => a + b, 0)).toBe(100);
      for (const depth of STUDY_DEPTHS) {
        const level = result.levels[depth];
        const { now, later, nowMinutes, laterMinutes, wrapMinutes, probe } = level;
        const all = result.units.filter((u) => u.levels[depth].estimatedMinutes > 0);
        expect([...now, ...later].sort()).toEqual(all.map((u) => u.id).sort());
        const cost = (ids: string[]) =>
          all.reduce((n, u) => n + (ids.includes(u.id) ? u.levels[depth].estimatedMinutes : 0), 0);
        for (const u of all) {
          const { minutes, estimatedMinutes } = u.levels[depth];
          expect(Object.values(minutes).reduce((a, b) => a + b)).toBeCloseTo(estimatedMinutes, 10);
        }
        expect(nowMinutes).toBeCloseTo(cost(now) + probe.minutes + wrapMinutes, 10);
        expect(laterMinutes).toBeCloseTo(cost(later), 10);
        expect(level.minutes).toBeGreaterThanOrEqual(nowMinutes);
        const work = cost(now) + cost(later) + probe.minutes;
        const wrap = work
          ? Math.min(15, Math.max(2, (level.minutes * STUDY_SHARES[mode].wrap) / 100))
          : 0;
        expect(level.minutes).toBeCloseTo(work + wrap, 10);
        if (minutes === null) {
          expect(later).toEqual([]);
          expect(level.sessionsLeft).toBe(0);
          expect(level.minutes).toBe(nowMinutes);
        } else expect(nowMinutes).toBeLessThanOrEqual(minutes + 1e-10);
        if (mode !== "refresh") expect(probe.minutes).toBe(0);
      }
    },
  );
}

it("行列式按笔记六个完整单元，从零开场不测底，入门和扎实均能在两小时内学完", () => {
  const units = [
    "排列与符号",
    "定义与低阶计算",
    "性质与变换",
    "展开与降阶",
    "计算策略",
    "进一步题型",
  ].map((goal, i) => lesson(i, { goal, required: i ? [`u${i - 1}`] : [] }));
  const { levels, units: expanded } = estimateStudy({ ...input("learn", 120), units });
  expect(levels.intro).toMatchObject({
    minutes: 60,
    nowMinutes: 60,
    wrapMinutes: 6,
    later: [],
    probe: { count: 0 },
  });
  expect(levels.solid).toMatchObject({
    minutes: 100,
    nowMinutes: 100,
    wrapMinutes: 10,
    later: [],
    probe: { count: 0 },
  });
  expect(levels.solid.now).toEqual(units.map((u) => u.id));
  expect(levels.deep.now).toHaveLength(4);
  expect(expanded[0]?.levels.solid.content).toBe("理解定义；独立计算");
  expect(expanded[0]?.levels.advanced.content).toBe("理解定义；独立计算；辨别易错点；跨题型应用");
});

it("冷启动四档参数和原题讲解的练习边界", () => {
  for (const [mode, expected] of [
    ["learn", [9, 15, 22, 30]],
    ["challenge", [12, 20, 30, 45]],
    ["refresh", [4, 7, 11, 16]],
    ["explain", [11.5, 20, 32.5, 50]],
  ] as const) {
    const levels = estimateStudy(input(mode)).units[0]?.levels;
    expect(STUDY_DEPTHS.map((d) => levels?.[d].rawMinutes)).toEqual(expected);
    if (mode === "explain") expect(levels?.intro.minutes.practice).toBe(0);
  }
  for (const type of ["choice", "multi", "blank", "essay"] as const) {
    const [min, max] = STUDY_COSTS.practice[type];
    const { units } = estimateStudy({
      ...input("practice"),
      units: [lesson(0, { kind: "question", exercise: { type } })],
    });
    expect(units[0]?.levels.intro.minutes.practice).toBe(min);
    expect(units[0]?.levels.advanced.minutes.practice).toBe(max);
    expect(units[0]?.levels.intro.minutes.correction).toBe((min * 15) / 80);
  }
});

it("全部已会时复习做简短确认，从零保留单元且不强制小步，复杂度和个人速度各乘一次", () => {
  const units = lessons(3).map((u) => ({ ...u, tier: "known" as const, complexity: 1.25 }));
  const refresh = estimateStudy({ ...input("refresh"), units });
  expect(refresh.levels.solid).toMatchObject({
    now: ["u0", "u1", "u2"],
    later: [],
    probe: { count: 0 },
  });
  expect(refresh.levels.solid.minutes).toBeCloseTo(3 * 3.75 + STUDY_COSTS.minWrap);
  const learned = estimateStudy({ ...input("learn"), units, paceFactor: 1.3 });
  expect(learned.levels.solid.now).toHaveLength(3);
  expect(learned.units[0]?.levels.solid).toMatchObject({
    content: "应用已学内容：方法 0",
    rawMinutes: 3.75,
    estimatedMinutes: 4.875,
    minutes: { guided: 3.25, teaching: 1.625, practice: 0 },
  });
  const weak = estimateStudy({ ...input("refresh"), units: [lesson(0, { tier: "weak" })] });
  expect(weak.levels.solid.probe.count).toBe(0);
  expect(weak.levels.solid.now).toHaveLength(1);
});

it("超预算不拆分，不越过必要前置，独立小任务和只有可选前置的任务可补入", () => {
  const units = [
    lesson(1, { required: ["u0"] }),
    lesson(0, { complexity: 4 }),
    lesson(2, { optional: ["u0"] }),
    lesson(3),
  ];
  const { intro } = estimateStudy({ ...input("learn"), units }).levels;
  expect(intro.now).toEqual(["u2", "u3"]);
  expect(intro.later).toEqual(["u0", "u1"]);
  expect(intro.sessionsLeft).toBeNull();
  const short = estimateStudy({ ...input("learn", 10), units: units.slice(0, 2) }).levels.intro;
  expect(short).toMatchObject({ now: [], nowMinutes: 0, minimumMinutes: 40, wrapMinutes: 0 });
  const ample = estimateStudy({ ...input("learn", 50), units }).levels.intro;
  expect(ample.now).toEqual(["u0", "u1"]);
});

it("每次只有 27 分钟能装一整段 15 分钟，余下三段还要三次", () => {
  const { solid } = estimateStudy(input("learn", 30, 4)).levels;
  expect(solid).toMatchObject({ now: ["u0"], laterMinutes: 45, sessionsLeft: 3 });
});

it("自定时间、已用时间、进行中剩余时间和部分收尾均只扣一次", () => {
  expect(studyBudget("learn", 47, 7.1, 4.2, 1).available).toBeCloseTo(32);
  expect(studyBudget("learn", 240).wrapRemaining).toBe(15);
  expect(studyBudget("practice", 30).wrapRemaining).toBe(2);
  expect(studyBudget("learn", null).available).toBeNull();
  const plan = estimateStudy({
    ...input("learn", 47, 5),
    progress: { done: ["u0"], active: { id: "u1", remaining: 4.2 }, spent: 7.1, wrapSpent: 1 },
  });
  expect(plan.levels.solid.now).toEqual(["u1", "u2", "u3"]);
  expect(plan.levels.solid.nowMinutes).toBeCloseTo((7.1 - 1 + 4.2 + 30) / 0.9);
  expect(plan.levels.solid.later).toEqual(["u4"]);
  expect(estimateStudy({ ...input("learn"), progress: { spent: 35 } }).levels.intro.now).toEqual(
    [],
  );
});

it("未指定时长的快速查漏逐档按讲练加收尾算，不把测底本身算进基数", () => {
  const args = refreshPoints(6);
  const units = args.units.map((u, i) => (i ? u : { ...u, tier: "likely" as const }));
  const options = { ...args, units, paceFactor: 0.81 };
  const { levels } = estimateStudy(options);
  const direct = estimateStudy({ ...options, probe: "none" });
  for (const depth of STUDY_DEPTHS)
    expect(levels[depth].probe.timeLimit).toBeCloseTo(direct.levels[depth].nowMinutes * 0.15);
  expect(levels.deep.probe.count).toBe(3);
  const unlimited = estimateStudy({ ...options, minutes: null });
  expect(unlimited.levels.deep.probe.timeLimit).toBeCloseTo(8.721);
  expect(unlimited.levels.deep.probe.count).toBe(3);
});

it("复习不限时，快速查漏逐档估时，改变推荐档不改变结果", () => {
  const args = refreshPoints(10, null);
  const { levels } = estimateStudy(args);
  const advanced = estimateStudy({ ...args, recommended: "advanced" });
  for (const d of STUDY_DEPTHS) {
    expect(levels[d].probe).toEqual(advanced.levels[d].probe);
    expect(levels[d].probe.countLimit).toBe(6);
  }
  expect(STUDY_DEPTHS.map((d) => levels[d].probe.count)).toEqual([3, 4, 5, 6]);
  expect(levels.solid.probe.minutes).toBeCloseTo((4 * 8) / 3);
  expect(levels.solid.minutes).toBeCloseTo((70 + (4 * 8) / 3) / 0.9);
  expect(advanced.levels.intro.probe.minutes).toBe(6);
  expect(advanced.levels.intro.probe.timeLimit).toBeCloseTo((40 / 0.9) * 0.15);
  expect(estimateStudy({ ...args, probe: "none" }).levels.solid.probe.count).toBe(0);
});

it("快速查漏同时受题数和用时约束，按实际已用和下一题估时停止，保留讲练空间", () => {
  const args = refreshPoints(10, 60);
  expect(estimateStudy(args).levels.solid.probe).toMatchObject({
    count: 3,
    minutes: 8,
    timeLimit: 9,
  });
  const progress = { spent: 5.6, probeSpent: 5.6, probeCount: 2 };
  const { solid } = estimateStudy({ ...args, progress, probes: [3.4, 1] }).levels;
  expect(solid.probe).toMatchObject({ count: 1, minutes: 3.4 });
  expect(solid.nowMinutes).toBeCloseTo((9 + solid.now.length * 7) / 0.9);
  expect(
    estimateStudy({ ...args, progress: { ...progress, probeCount: 6 } }).levels.solid.probe.count,
  ).toBe(0);
  expect(estimateStudy({ ...args, progress: { spent: 47 } }).levels.solid.probe.count).toBe(0);
  expect(estimateStudy({ ...args, probes: [] }).levels.solid.probe.count).toBe(0);
  expect(estimateStudy({ ...input("learn"), probe: "full" }).levels.solid.probe.count).toBe(0);
});

it("全面摸底保留 H7 限制，只做摸底不排讲练", () => {
  for (const [minutes, count] of [
    [30, 4],
    [60, 8],
    [120, 16],
    [240, 30],
    [null, 40],
  ] as const) {
    const { intro } = estimateStudy({
      ...input("refresh", minutes, 50),
      probe: "full",
      probeOnly: true,
    }).levels;
    expect(intro.probe.count).toBe(count);
    expect(intro.now).toEqual([]);
    expect(intro.later).toEqual([]);
    expect(intro.minutes).toBeCloseTo(intro.probe.minutes + intro.wrapMinutes);
  }
});

it("专项只算指定的独立正式题，十题半小时先做六题，延长后能全部做完", () => {
  const args = { ...input("practice", 30, 12), questionCount: 10, paceFactor: 0.95 };
  const { solid } = estimateStudy(args).levels;
  expect(solid.questions).toMatchObject({ now: 6, later: 4 });
  expect(solid.questions?.extendToMinutes).toBeCloseTo(47.5);
  const extended = estimateStudy({
    ...args,
    minutes: displayStudyMinutes(solid.questions?.extendToMinutes ?? 0),
  });
  expect(extended.levels.solid.questions).toEqual({ now: 10, later: 0, extendToMinutes: null });
  expect(estimateStudy({ ...args, minutes: 47 }).levels.solid.questions?.later).toBe(1);
  expect(() => estimateStudy({ ...args, questionCount: 13 })).toThrow(/不足/);
});

it("专项动手和补讲分配纠错时间，复验另列并占预算，题额不变", () => {
  const q = lesson(0, {
    kind: "question",
    exercise: { type: "essay", guided: true, reteach: true, retest: "blank" },
  });
  const args = { ...input("practice", 14), units: [q], questionCount: 1 };
  const { levels, units } = estimateStudy(args);
  expect(units[0]?.levels.intro).toMatchObject({
    retestMinutes: 3,
    minutes: { teaching: 0.5, guided: 0.5, practice: 11, correction: 0.5 },
  });
  expect(levels.intro.questions).toEqual({ now: 0, later: 1, extendToMinutes: 14.5 });
  expect(levels.intro.retests).toEqual({ now: 0, later: 1 });
  expect(estimateStudy({ ...args, minutes: 15 }).levels.intro.retests).toEqual({
    now: 1,
    later: 0,
  });
  expect(estimateStudy({ ...args, minutes: 15 }).levels.intro.questions?.now).toBe(1);
});

it("判卷等待单列，同错因合并，不同错因分开。全部讲评加对照，最高档再巩固", () => {
  expect(estimateGrading(paper)).toBe(8.25);
  expect(() => estimateGrading([...paper, ...paper])).toThrow(/重复/);
  const { units, levels } = estimateStudy(input("paper-review", null));
  expect(units).toHaveLength(4);
  expect(units[0]?.review?.questionIds).toEqual(["T0", "T1"]);
  expect(levels.intro).toMatchObject({ minutes: 0, now: [], later: [] });
  expect(levels.solid.now).toEqual(["cause:符号", "cause:换元", "cause:边界"]);
  expect(levels.solid.minutes).toBeCloseTo((3 + 6.5 + 11.5) / 0.9);
  expect(levels.deep.now).toContain("correct:T3");
  expect(levels.advanced.minutes).toBeGreaterThan(levels.deep.minutes);
  expect(units[1]?.levels.advanced.minutes.practice).toBe(3.9);
  const sameCategory = paperReviewUnits([
    ...paper,
    { id: "T5", type: "choice", cause: { id: "系数", kind: "calculation" } },
  ]);
  expect(sameCategory).toHaveLength(5);
});

it("拒绝坏预算、速度和重复进度，不能让 NaN 进入切分", () => {
  for (const minutes of [0, -1, 1.5, NaN, Infinity])
    expect(() => estimateStudy(input("learn", minutes))).toThrow();
  for (const paceFactor of [0, -1, NaN, Infinity])
    expect(() => estimateStudy({ ...input("learn"), paceFactor })).toThrow();
  for (const progress of [
    { spent: 1, done: ["u1", "u1"] },
    { spent: 1, wrapSpent: 2 },
    { spent: 1, probeSpent: NaN },
    { spent: 1, active: { id: "u0", remaining: -1 } },
  ])
    expect(() => estimateStudy({ ...input("learn"), progress })).toThrow();
});

it("按同题型步数和多前置衔接估复杂度，保留个人速度校正前的原始估时", () => {
  const composite = lesson(2, {
    required: ["u0", "u1"],
    complexity: { steps: 5, typicalSteps: 4 },
    masteryFactor: 0.75,
  });
  const estimate = estimateStudy({
    ...input("challenge"),
    units: [...lessons(2), composite],
    paceFactor: 1.25,
  });
  expect(estimate.units[2]?.levels.solid).toMatchObject({
    rawMinutes: 22.5,
    estimatedMinutes: 28.125,
  });
});

it("续学不可绕过必要前置，进行中超时不再开启新单元", () => {
  const args = {
    ...input("learn"),
    units: [lesson(0), lesson(1, { required: ["u0"] }), lesson(2)],
  };
  const progress = { spent: 29, active: { id: "u1", remaining: 5 } };
  expect(() => estimateStudy({ ...args, progress })).toThrow(/前置/);
  const { intro } = estimateStudy({ ...args, progress: { ...progress, done: ["u0"] } }).levels;
  expect(intro.now).toEqual(["u1"]);
  expect(intro.later).toEqual(["u2"]);
  expect(intro.budget.available).toBe(0);
  expect(intro.nowMinutes).toBeCloseTo(34 / 0.9);
});

it("拒绝混入只批改档的讲评、材料范围外题号和缺少基础档的专项题", () => {
  const q = lesson(0, { kind: "correction", review: { questionIds: ["T0"] } });
  expect(() => estimateStudy({ ...input("paper-review"), units: [q] })).toThrow(/只批改/);
  expect(() =>
    estimateStudy({ ...input("paper-review"), units: [{ ...q, review: { questionIds: ["X"] } }] }),
  ).toThrow(/范围/);
  expect(() =>
    estimateStudy({
      ...input("practice"),
      units: [
        lesson(0, {
          kind: "question",
          exercise: { type: "choice" },
          additions: { advanced: "跨章" },
        }),
      ],
    }),
  ).toThrow(/基础档/);
});

it("仅展示时进到整分，浮点尾差不会凭空多出一分钟", () => {
  expect(displayStudyMinutes(60.00000000000001)).toBe(60);
  expect(displayStudyMinutes(60.001)).toBe(61);
  const plan = estimateStudy({ ...input("practice", 50, 10), paceFactor: 1 });
  expect(plan.levels.solid.now).toHaveLength(10);
  expect(plan.levels.solid.minutes).toBe(50);
});

it.each(["known", "likely"] as const)(
  "%s 短回顾只在高两档多计一道练习，速度和复杂度各乘一次",
  (tier) => {
    const { teaching, practice } = STUDY_SHARES.refresh;
    const units = [lesson(0, { tier, complexity: 1.5 })];
    const plan = estimateStudy({
      ...input("refresh", null),
      units,
      paceFactor: 1.2,
      probe: "none",
    });
    const levels = plan.units[0]?.levels;
    if (!levels) throw new Error("缺少复习单元");
    expect(levels.intro.rawMinutes).toBeCloseTo(STUDY_COSTS.confirmation * 1.5);
    expect(levels.solid.minutes).toEqual(levels.intro.minutes);
    for (const d of ["deep", "advanced"] as const) {
      const extra = (STUDY_COSTS.refresh[d] * practice) / (teaching + practice);
      expect(levels[d].minutes).toMatchObject({
        teaching: levels.solid.minutes.teaching,
        correction: levels.solid.minutes.correction,
      });
      expect(levels[d].minutes.practice - levels.solid.minutes.practice).toBeCloseTo(
        extra * 1.5 * 1.2,
      );
      expect(levels[d].rawMinutes).toBeCloseTo((STUDY_COSTS.confirmation + extra) * 1.5);
    }
    expect(plan.levels.advanced.minutes).toBeGreaterThan(plan.levels.deep.minutes);
    expect(plan.levels.deep.minutes).toBeGreaterThan(plan.levels.solid.minutes);
  },
);

it("只选已掌握内容时四档按 likely 复验，混合范围仍跳过已掌握点", () => {
  const known = lesson(0, { tier: "known" });
  const base = input("refresh", null);
  const all = estimateStudy({ ...base, units: [known] });
  const likely = estimateStudy({ ...base, units: [{ ...known, tier: "likely" }] });
  for (const d of STUDY_DEPTHS) {
    expect(all.levels[d].now).toEqual(["u0"]);
    expect(all.levels[d]).toEqual(likely.levels[d]);
    expect(all.units[0]?.levels[d].minutes.practice).toBeGreaterThan(0);
    expect(all.units[0]?.levels[d].minutes.teaching).toBeGreaterThan(0);
  }
  expect(known.tier).toBe("known");
  const mixed = estimateStudy({
    ...base,
    units: [known, lesson(1, { tier: "weak", required: ["u0"] })],
  });
  expect(mixed.levels.solid.now).toEqual(["u1"]);
  expect(mixed.units[0]?.levels.solid.estimatedMinutes).toBe(0);
  expect(estimateStudy({ ...base, units: [known], minutes: 1 }).levels.solid.later).toEqual(["u0"]);
});

it("全会且全面摸底按不同细点重测，受时间和已经发出的题数限制", () => {
  const base = {
    ...input("refresh", null),
    units: [lesson(0, { tier: "known" }), lesson(1, { tier: "known" })],
    probe: "full",
    probeOnly: true,
  } as const;
  for (const probeOnly of [true, false]) {
    const level = estimateStudy({ ...base, probeOnly }).levels.solid;
    expect(level.now).toEqual(probeOnly ? [] : ["u0", "u1"]);
    expect(level.probe.count).toBe(1);
    expect(level.probe.minutes).toBe(STUDY_COSTS.probe);
  }
  expect(
    estimateStudy({ ...base, progress: { spent: STUDY_COSTS.probe, probeCount: 1 } }).levels.solid
      .probe.count,
  ).toBe(0);
  expect(estimateStudy({ ...base, probe: "quick" }).levels.solid.probe.count).toBe(0);
  expect(estimateStudy({ ...base, minutes: 1 }).levels.solid.probe.count).toBe(0);
});

it("讲评单元的目标区分单题、同错因和正确题", () => {
  expect(
    paperReviewUnits(
      paper.slice(0, 4).map((q, i) => ({ ...q, id: ["2", "4", "3", "1"][i] ?? "" })),
    ).map((u) => u.goal),
  ).toEqual(["讲第 2、4 题的共同错因", "讲第 3 题的错因", "对照第 1 题的解法"]);
});

it("全面重测的题数不超过本次排入的不同细点和原有时间、题数上限", () => {
  const pointIds = Array.from({ length: 42 }, (_, i) => `代数#第${i}点`);
  const base = {
    ...input("refresh", null),
    scope: { ...scope, pointIds },
    probe: "full" as const,
    units: pointIds.map((id, i) => lesson(i, { tier: "known", pointIds: [id] })),
  };
  expect(estimateStudy({ ...base, probeOnly: true }).levels.solid.probe.count).toBe(40);
  expect(estimateStudy({ ...base, minutes: 15, probeOnly: true }).levels.solid.probe.count).toBe(2);
  const limited = estimateStudy({
    ...base,
    minutes: 15,
    progress: { spent: 0, allowedNow: ["u0"] },
  }).levels.solid;
  expect(limited.probe).toMatchObject({
    count: 1,
    retest: [pointIds[0]],
    minutes: STUDY_COSTS.probe,
  });
  expect(limited.now).toEqual(["u0"]);
});

it("每档单独判断要复习和摸底的单元，改档不推翻已开始时跳过的前置", () => {
  const tiers = { intro: "known", solid: "likely", deep: "none", advanced: "none" } as const;
  const units = [lesson(0, { tiers }), lesson(1, { tier: "weak", required: ["u0"] })];
  const base = { ...input("refresh"), units, minutes: null, probe: "full" as const };
  const result = estimateStudy(base);
  expect(result.levels.intro.now).toEqual(["u1"]);
  expect(result.levels.solid.now).toEqual(["u0", "u1"]);
  expect(result.levels.deep.probe.count).toBeGreaterThan(result.levels.intro.probe.count);
  const changed = estimateStudy({
    ...base,
    progress: { spent: 1, active: { id: "u1", remaining: 2 }, startedDepths: { u1: "intro" } },
  });
  expect(changed.levels.deep.now).toEqual(["u1", "u0"]);
});

function refreshPoints(n: number, minutes?: StudyMinutes): StudyEstimateInput {
  const pointIds = Array.from({ length: n }, (_, i) => `代数#第${i}点`);
  return {
    mode: "refresh",
    recommended: "solid",
    probe: "quick",
    scope: { ...scope, pointIds },
    units: pointIds.map((id, i) => lesson(i, { pointIds: [id] })),
    ...(minutes !== undefined ? { minutes } : {}),
  };
}

it("快速查漏不改时长和不限都按所选档讲练加收尾，选择题用专项同档估时", () => {
  const base = { ...refreshPoints(6), paceFactor: 0.81 };
  const { levels } = estimateStudy(base);
  const unlimited = estimateStudy({ ...base, minutes: null });
  const direct = estimateStudy({ ...base, probe: "none" });
  let previous = 0;
  for (const d of STUDY_DEPTHS) {
    const p = levels[d].probe;
    expect(unlimited.levels[d].probe).toEqual(p);
    expect(p.timeLimit).toBeCloseTo(direct.levels[d].nowMinutes * 0.15);
    expect(p.timeLimit).toBeGreaterThanOrEqual(previous);
    previous = p.timeLimit ?? 0;
  }
  expect(levels.deep.probe.count).toBeGreaterThanOrEqual(3);
  expect(levels.deep.probe.minutes).toBeCloseTo(3 * (2 + 4 / 3) * 0.81);
  expect(estimateStudy({ ...base, minutes: 30 }).levels.deep.probe).toMatchObject({
    count: 0,
    minutes: 0,
  });
});

it("快速查漏按不同待测细点判断三题门槛，只测或已开始时不套门槛", () => {
  const plan = (n: number, minutes: number) =>
    estimateStudy(refreshPoints(n, minutes)).levels.solid.probe;
  expect(plan(1, 30).count).toBe(1);
  expect(plan(2, 30).count).toBe(0);
  expect(plan(2, 40).count).toBe(2);
  expect(plan(3, 40).count).toBe(0);
  expect(plan(3, 60).count).toBe(3);
  const base = refreshPoints(3, 30);
  expect(
    estimateStudy({ ...base, progress: { spent: 1, probeCount: 1, probeSpent: 1 } }).levels.solid
      .probe.count,
  ).toBe(1);
  expect(estimateStudy({ ...base, probeOnly: true }).levels.solid.probe.count).toBe(1);
  expect(estimateStudy({ ...base, probe: "full", probeOnly: true }).levels.solid.probe.count).toBe(
    3,
  );
  const combined = lesson(0, { pointIds: base.scope.pointIds.slice() });
  expect(estimateStudy({ ...base, units: [combined] }).levels.solid.probe.count).toBe(0);
  expect(estimateStudy(input("refresh", 60, 3)).levels.solid.probe.count).toBe(1);
});
