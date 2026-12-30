import type { Arrangement, SessionView, WidgetView } from "@vesper/agent";
import { paperReviewUnits, STUDY_MODES, type StudyMode } from "@vesper/core";
import { renderToStaticMarkup as html } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { api } from "./api.ts";
import {
  type Continuation,
  canBegin,
  continuationAction,
  currentArrangement,
  duration,
  groups,
  levelNames,
  localPreview,
  minimumDuration,
  previewProblem,
  selection,
} from "./arrangement.ts";
import { fixture } from "./arrangement-fixture.ts";
import type { Conversation } from "./conversation.ts";
import { toast } from "./motion.tsx";
import { Closing, observeQuestion, useArrangement } from "./pages/session-arrangement.tsx";
import {
  type ArrangementActions,
  ArrangementCard,
  ArrangementWidget,
  schedulePreview,
} from "./pages/widgets/arrangement.tsx";
import { sessionProgress } from "./session-progress.ts";

vi.mock("./api.ts", () => ({
  api: vi.fn(),
  socket: { isConnected: () => true, onConnection: vi.fn() },
}));
const snapshot = vi.hoisted(() => vi.fn());
vi.mock("@tanstack/react-query", () => ({ useQuery: () => ({ data: snapshot() }) }));
vi.mock("./queries.ts", () => ({
  queryClient: { invalidateQueries: vi.fn(), setQueryData: vi.fn() },
}));
vi.mock("./motion.tsx", () => ({ toast: vi.fn() }));

function render(current: Arrangement, edit = false, elapsed?: number) {
  const actions: ArrangementActions = {
    sessionId: "s",
    ...(elapsed === undefined ? {} : { elapsed }),
    current,
    busy: false,
    saving: false,
    submit: vi.fn(),
    choose: vi.fn(),
    progress: null,
    refresh: vi.fn(),
  };
  return html(
    edit ? (
      <ArrangementCard actions={actions} close={vi.fn()} />
    ) : (
      <ArrangementWidget a={current} actions={actions} expired={false} direct={false} />
    ),
  );
}
it.each(Object.keys(STUDY_MODES) as StudyMode[])("四档、推荐和时长 %s", (mode) => {
  const a = fixture(mode);
  const content = render(a);
  expect(content).toContain(STUDY_MODES[mode]);
  expect(content.match(/class="tier"/g)).toHaveLength(4);
  for (const label of levelNames[mode]) expect(content).toContain(label);
  expect(content).toContain("推荐");
  expect(content).toContain("这次多久");
  expect(content).toContain("开始学习");
  expect(content).toContain('aria-pressed="true"');
  expect(sessionProgress({ phase: null, card: { arrangement: a } })).toBeNull();
  const arrangement = { ...a, confirmed: true };
  const now = arrangement.levels[arrangement.selected].now;
  const progress = { done: [] as string[], active: "", skipped: [], spent: 0, used: 0 };
  const source = { card: { arrangement }, snapshot: { arrangement, progress } };
  const phase =
    mode === "paper-review"
      ? "review"
      : mode === "challenge" || mode === "practice"
        ? "practice"
        : "teach";
  const start = sessionProgress({ ...source, phase });
  expect(start?.total).toBe(now.length);
  expect(start?.goal).toBe(a.units.find((u) => u.id === now[0])?.goal ?? "");
  expect(start?.stage).toBe(phase === "review" ? "批改" : phase === "practice" ? "练习" : "讲解");
  progress.done = [...now];
  expect(sessionProgress({ ...source, phase: "settle" })?.stage).toBe(
    now.length ? "待结算" : "结算",
  );
});

it("复习切到深入并改选快速查漏，未指定时长与不限预览一致", () => {
  const a = fixture("refresh");
  delete a.minutes;
  const patch = { version: 3, depth: "deep", probe: "quick" } as const;
  expect(localPreview(a, patch)?.levels.deep.probe.count).toBe(0);
  expect(localPreview(a, { ...patch, minutes: null })?.levels.deep.probe.count).toBe(0);
  const first = a.source[0];
  if (!first) throw new Error("缺少合成单元");
  a.source = Array.from({ length: 6 }, (_, i) => ({
    ...first,
    id: `u${i}`,
    goal: `阶段${i}`,
    pointIds: [`代数#点${i}`],
    leaves: ["代数"],
  }));
  const selected = localPreview(a, patch);
  if (!selected) throw new Error("缺少预览");
  expect(selected.levels.deep.probe.count).toBe(3);
  expect(selected.targetMinutes).toBe(85);
  expect(render({ ...selected, confirmed: true })).toContain("先测 3 道");
  const small = localPreview(a, { ...patch, minutes: 30 });
  if (!small) throw new Error("缺少预览");
  expect(render({ ...small, confirmed: true })).not.toMatch(/先测|摸底 \d+ 道/);
  const paced = localPreview({ ...a, paceFactor: 0.81 }, patch);
  if (!paced) throw new Error("缺少预览");
  expect(paced.targetMinutes).toBe(69);
  expect(render({ ...paced, confirmed: true })).toContain("1 小时 9 分");
  expect(render(paced)).toContain("约 1 小时 9 分");
  expect(localPreview(a, { ...patch, minutes: null })?.levels.deep.probe.count).toBe(3);
  expect(localPreview(a, { ...patch, minutes: 30 })?.levels.deep.probe.count).toBe(0);
});

it("切档、改时间和范围即时重排，过短有一键时长，确认后只读", () => {
  const a = fixture();
  expect(localPreview(a, { version: 3, depth: "intro" })?.levels).toBe(a.levels);
  const short = localPreview(a, { version: 3, depth: "advanced", minutes: 1 });
  if (!short) throw new Error();
  expect(canBegin(short)).toBe(false);
  expect(render(short)).toContain("时间不够");
  expect(render(short)).toContain("改为 34 分钟");
  expect(render(short)).toMatch(/disabled=""[^>]*>开始学习/);
  const fit = localPreview(short, { version: 3, minutes: 34, unitIds: ["u2"] });
  expect(fit?.levels.advanced.now).toEqual(["u2"]);
  const confirmed = { ...a, confirmed: true, minutes: 120, targetMinutes: 60, spent: 3.5 };
  expect(render(confirmed)).toContain("扎实 · 1 小时");
  expect(render(confirmed)).toContain("已确认");
  expect(render(confirmed)).not.toContain("<button");
  expect(render(confirmed, true)).toContain("已用 3:30");
  expect(render(confirmed, true)).toContain("保存");
  expect(localPreview(confirmed, { version: 3, minutes: 17 })).toBeUndefined();
  expect(previewProblem(a, { version: 3, unitIds: [] })).toContain("范围");
});
it("专项题量、时间不足和延长", () => {
  const a = fixture("practice");
  expect(render(a)).toContain("这次 5 道、以后 5 道");
  expect(render(a)).toContain("延长时间做完 10 道");
  expect(
    localPreview(a, {
      version: 3,
      minutes: Math.ceil(a.levels.solid.questions?.extendToMinutes ?? 0),
    })?.levels.solid.now,
  ).toHaveLength(10);
  expect(localPreview(a, { version: 3, questionCount: 5 })?.levels.solid.now).toHaveLength(5);
  expect(localPreview(a, { version: 3, questionCount: 15 })).toBeUndefined();
  expect(previewProblem(a, { version: 3, questionCount: 501 })).toContain("500");
});
it("复习、讲解与讲评的可选阶段", () => {
  const a = fixture("refresh");
  const only = localPreview(a, { version: 3, probe: "full", probeOnly: true });
  if (!only) throw new Error();
  expect(render(only)).toContain("只做摸底");
  expect(render(only)).not.toContain("预计总用时");
  const previewStage = (a: Arrangement, phase: SessionView["phase"]) =>
    sessionProgress({ phase, card: { arrangement: a } })?.label;
  expect(previewStage(only, "diagnose")).toBe("测底");
  expect(previewStage(only, "settle")).toBe("结算");
  expect(previewStage({ ...a, probe: "none" }, "teach")).toBe("讲解");
  expect(previewStage(fixture("explain"), "practice")).toBe("练习");
  const g = fixture("paper-review");
  expect(previewStage(g, "review")).toBe("批改");
  expect(previewStage(g, "settle")).toBe("结算");
  expect(groups(g, true)[1]).toEqual({ label: "漏负号 · 2、3", nos: ["2", "3"] });
  expect(selection(g)).toEqual(["2", "3"]);
  expect(
    localPreview(g, { version: 3, questionNos: ["2"] })?.units[0]?.review?.questionIds,
  ).toEqual(["2"]);
  expect(render({ ...g, selected: "intro" })).toContain("结束批改");
});
it("续学定位未答题，待判题由原版本接回", () => {
  const c: Continuation = {
    sessionId: "s",
    arrangementId: "a",
    unitId: "u",
    widgetId: "q",
    version: 7,
    depth: "intro",
    mode: "practice",
    completed: [],
    independent: [],
    weak: [],
    units: [],
    remainingMinutes: 10,
  };
  expect(continuationAction(c)).toEqual({ widgetId: "q" });
  expect(continuationAction({ ...c, pendingGrade: true })).toEqual({
    change: { version: 7, resume: { arrangementId: "a", unitId: "u" } },
  });
});
const card = (a: Arrangement, status: WidgetView["status"] = "open"): WidgetView => ({
  id: a.id,
  kind: "arrangement",
  messageId: "m",
  questionId: null,
  eventId: null,
  status,
  state: { arrangement: a },
  payload: { stem: a.title },
});
type Controller = ReturnType<typeof useArrangement>;
function Session({
  widgets,
  phase,
  observe,
  view,
}: {
  view: Partial<SessionView>;
  widgets: WidgetView[];
  phase: string;
  observe: (value: Controller) => void;
}) {
  const output = useArrangement(
    "s",
    {
      widgets: new Map(widgets.map((w) => [w.id, w])),
      view: { id: "s", messages: [], ...view },
      phase,
      busy: false,
      readOnly: false,
    } as unknown as Conversation,
    { current: true },
  );
  observe(output);
  return (
    <>
      {output.controls}
      {output.bar}
    </>
  );
}
function controller(widgets: WidgetView[], phase = "teach", view: Partial<SessionView> = {}) {
  let model: Controller | undefined;
  const content = html(
    <Session
      view={view}
      widgets={widgets}
      phase={phase}
      observe={(value) => {
        model = value;
      }}
    />,
  );
  if (!model) throw new Error();
  return { content, ...model };
}
beforeEach(() => vi.clearAllMocks());
it("同版本连点只提交一次，冲突换最新安排并提示", async () => {
  const a = fixture();
  const { actions } = controller([card(a)]);
  const latest = { ...a, version: 4, confirmed: true };
  vi.mocked(api).mockResolvedValueOnce({ applied: false, arrangement: latest });
  const change = { version: 3, minutes: 60 };
  const result = await Promise.all([actions?.submit(change), actions?.submit(change)]);
  expect(api).toHaveBeenCalledExactlyOnceWith("/api/sessions/s/arrangement", {
    method: "POST",
    body: change,
  });
  expect(result).toEqual([false, false]);
  expect(toast).toHaveBeenCalledWith(expect.stringContaining("已刷新"));
  expect(controller([card(latest)]).content).toContain("扎实");
});
it("插卷时标出暂停，收尾接回原进度，忽略过期的讲评", async () => {
  const a = {
    ...fixture(),
    confirmed: true,
    paused: { setup: { version: 2 as const }, phase: "teach" as const, timer: null },
  };
  const paper = {
    ...fixture("paper-review"),
    version: 5,
    id: "paper",
    previousId: a.id,
    confirmed: true,
  };
  // 全对或只批改时可能仅有被暂停的原安排。
  expect(controller([card(a)], "settle").content).toContain("接回原进度");
  const widgets = [card(a), card(paper)];
  expect(controller(widgets, "review").content).toContain("已暂停");
  const { actions, content, progressCard } = controller(widgets, "settle");
  expect(progressCard?.arrangement).toBe(a);
  expect(content).toContain("接回原进度");
  vi.mocked(api).mockResolvedValueOnce({ applied: true, arrangement: a });
  await actions?.submit({ version: 5, restore: true });
  expect(api).toHaveBeenCalledWith("/api/sessions/s/arrangement", {
    method: "POST",
    body: { version: 5, restore: true },
  });
  expect(currentArrangement([card(a), card(paper, "expired")])).toBe(a);
});
it("结算分开显示未判、分数未知和待复验，无数据不出表", () => {
  const stats = {
    issued: 0,
    seconds: 0,
    accuracy: null,
    unjudgedNos: [],
    scoreUnknownNos: [],
    frequent: [],
    pendingNos: [],
  };
  const report = { kind: "summary", stats } as unknown as NonNullable<SessionView["closing"]>;
  expect(html(<Closing report={report} />)).toBe("");
  const content = html(
    <Closing
      report={{
        ...report,
        stats: { ...report.stats, unjudgedNos: ["2"], scoreUnknownNos: ["1"], pendingNos: ["3"] },
      }}
    />,
  );
  expect(content).toContain("未确定 · 第 2 题");
  expect(content).toContain("得分未知 · 第 1 题");
  expect(content).toContain("待复验 · 第 3 题");
  expect(content).not.toContain("0%");
});

it("仅测底也能从时间不足回填可开始的最短时间", () => {
  const a = localPreview(fixture("refresh"), {
    version: 3,
    minutes: 1,
    probeOnly: true,
    probe: "full",
  });
  if (!a) throw new Error();
  expect(canBegin(a)).toBe(false);
  const min = minimumDuration(a);
  expect(render(a)).toContain("时间不够");
  expect(localPreview(a, { version: 3, minutes: min })?.levels.solid.probe.count).toBeGreaterThan(
    0,
  );
  expect(localPreview(a, { version: 3, minutes: min - 1 })?.levels.solid.probe.count).toBe(0);
});
it("防抖、乱序响应和预览期间的版本冲突", async () => {
  vi.useFakeTimers();
  try {
    const a = fixture();
    const update = vi.fn(),
      refresh = vi.fn();
    const schedule = (minutes: number) =>
      schedulePreview("s", { version: 3, minutes }, refresh, update);
    schedule(10)();
    let resolve!: (result: { arrangement: Arrangement }) => void;
    const old = new Promise<{ arrangement: Arrangement }>((done) => {
      resolve = done;
    });
    vi.mocked(api).mockReturnValueOnce(old).mockResolvedValueOnce({ arrangement: a });
    const cancel = schedule(15);
    await vi.advanceTimersByTimeAsync(160);
    expect(api).toHaveBeenCalledTimes(1);
    cancel();
    schedule(30);
    await vi.advanceTimersByTimeAsync(160);
    resolve({ arrangement: { ...a, version: 4 } });
    await vi.advanceTimersByTimeAsync(1);
    expect(update).toHaveBeenCalledExactlyOnceWith({
      patch: { version: 3, minutes: 30 },
      value: a,
    });
    expect(refresh).not.toHaveBeenCalled();
    vi.mocked(api).mockResolvedValueOnce({ arrangement: { ...a, version: 5 } });
    schedule(45);
    await vi.advanceTimersByTimeAsync(160);
    expect(refresh).toHaveBeenCalledWith({ ...a, version: 5 });
    expect(update).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it("无复习单元时禁止开始，已完成的单元不能充当本次内容", () => {
  const a = fixture("refresh");
  const empty = {
    ...a,
    levels: {
      ...a.levels,
      solid: {
        ...a.levels.solid,
        now: [],
        later: [],
        minutes: 0,
        probe: { ...a.levels.solid.probe, count: 0 },
      },
    },
  };
  expect(render(empty)).toMatch(/disabled=""[^>]*>开始学习/);
  expect(render(empty)).not.toContain("这次学完");
  expect(canBegin({ ...empty, done: ["u1"] })).toBe(false);
});
it("新流程等安排时显示科目和所选情况，无选择时也不露出旧设置", () => {
  const messages: SessionView["messages"] = [
    {
      id: "m",
      role: "user",
      seq: 0,
      createdAt: 0,
      phase: null,
      parts: [{ type: "command", name: "study-arrangement-v1", text: "" }],
    },
  ];
  const pending = { messages, subject: "数学", setupV2: { version: 2, mode: "practice" } } as const;
  const chosen = controller([], "plan", pending);
  expect(chosen.content).toContain("数学 · 专项练习");
  expect(chosen.content).not.toContain("button");
  const auto = controller([], "plan", { ...pending, setupV2: { version: 2 } });
  expect(auto.bar).toBeTruthy();
  expect(auto.content).not.toMatch(/智能判断|button/);
  expect(controller([], "plan", { ...pending, messages: [] }).bar).toBeFalsy();
});
it("刚出未答题时不默认挂回跳行，普通续学标清整个安排用时", () => {
  const a = { ...fixture(), confirmed: true };
  const c = { units: [{ goal: "二阶行列式" }], remainingMinutes: 147 };
  snapshot.mockReturnValueOnce({ arrangement: a, continuation: { ...c, widgetId: "q" } });
  expect(controller([card(a)]).content).not.toContain("回到未答题");
  snapshot.mockReturnValueOnce({ arrangement: a, continuation: c });
  expect(controller([card(a)], "settle").content).toContain("整个安排还要约 2 小时 25 分");
});
it("按题号列出本次和以后讲评内容，错因分组不改变显示次序", () => {
  const a = fixture("paper-review");
  const graded = ["2", "10", "4", "3"].map((id) => ({
    id,
    type: "blank" as const,
    cause: { id: ["2", "4"].includes(id) ? "同因" : id, kind: "calculation" as const },
  }));
  const source = paperReviewUnits(graded);
  const b = localPreview(
    { ...a, graded, source, materials: graded.map((q) => q.id) },
    { version: 3, minutes: null },
  );
  if (!b) throw new Error();
  expect(render(b)).toContain("这次讲第 2、3、4、10 题");
  const level = b.levels.solid;
  const split = {
    ...b,
    levels: {
      ...b.levels,
      solid: { ...level, now: level.now.slice(0, 1), later: level.now.slice(1), laterMinutes: 6 },
    },
  };
  expect(render(split)).toContain("这次讲第 2、4 题");
  expect(render(split)).toContain("以后讲第 3、10 题");
});
it("一小时及以上估时按五分钟显示，手填的上限保持原值", () => {
  expect(duration(147)).toBe("2 小时 25 分");
  expect(duration(148)).toBe("2 小时 30 分");
  expect(duration(59)).toBe("59 分钟");
  expect(render({ ...fixture(), minutes: 147 })).toContain('value="147"');
});
it("修改时优先显示当前计时器而非上一次落库的时间", () => {
  expect(render({ ...fixture("paper-review"), confirmed: true, spent: 1 / 60 }, true, 6)).toContain(
    "已用 0:06",
  );
});
it("专项全部排下时不写以后 0 道，收尾不写零项", () => {
  const a = localPreview(fixture("practice"), { version: 3, minutes: null });
  if (!a) throw new Error();
  expect(render(a)).toContain("这次做完 10 道");
  expect(render(a)).not.toContain("以后 0 道");
  const stats = {
    issued: 3,
    answered: 3,
    skipped: 0,
    accuracy: null,
    unjudgedNos: [],
    scoreUnknownNos: [],
    frequent: [],
    pendingNos: [],
  };
  const report = { kind: "probe", stats } as unknown as NonNullable<SessionView["closing"]>;
  const result = html(<Closing report={report} />);
  expect(result).toContain("已答 3 / 3 道");
  expect(result).not.toMatch(/跳过 0|缺口 0|未测 0/);
});

it("缩小到全部已掌握的范围，恢复四档短回顾和复验，可选择纯摸底", () => {
  const a = fixture("refresh");
  const source = a.source.map((u, i) => ({
    ...u,
    pointIds: ["代数#行列式"],
    leaves: ["代数"],
    tier: i === 1 ? ("known" as const) : ("none" as const),
  }));
  const preview = localPreview(
    { ...a, source },
    { version: 3, unitIds: ["u1"], probe: "full", minutes: 30 },
  );
  if (!preview) throw new Error();
  expect(Object.values(preview.levels).every((l) => l.minutes > 0 && l.now.includes("u1"))).toBe(
    true,
  );
  expect(render(preview)).not.toMatch(/disabled=""[^>]*>只做摸底/);
  expect(render(preview)).not.toMatch(/disabled=""[^>]*>开始学习/);
  const only = localPreview(preview, { version: 3, probeOnly: true });
  if (!only) throw new Error();
  expect(canBegin(only)).toBe(true);
  expect(only.levels.solid.probe.count).toBe(1);
});

it("未答题移出消息区才提供回跳，返回可见区域移除，切换时停止观察", () => {
  const root = {};
  const el = { closest: vi.fn(() => root) };
  let visible!: (show: boolean) => void;
  const observe = vi.fn(),
    disconnect = vi.fn(),
    update = vi.fn();
  vi.stubGlobal("document", { getElementById: (id: string) => (id === "widget-q" ? el : null) });
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe = observe;
      disconnect = disconnect;
      constructor(
        callback: (entries: { isIntersecting: boolean }[]) => void,
        options: { root: unknown },
      ) {
        expect(options.root).toBe(root);
        visible = (show) => callback([{ isIntersecting: show }]);
      }
    },
  );
  try {
    const stop = observeQuestion("q", update);
    expect(el.closest).toHaveBeenCalledWith(".msgs");
    expect(observe).toHaveBeenCalledWith(el);
    visible(true);
    visible(false);
    visible(true);
    expect(update.mock.calls).toEqual([[undefined], ["q"], [undefined]]);
    stop?.();
    expect(disconnect).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("直接开始隐藏卡片，仍可从顶栏修改安排", () => {
  const a = { ...fixture(), confirmed: true };
  const item = card(a, "answered");
  const { actions, content } = controller([
    { ...item, payload: { ...item.payload, direct: true } },
  ]);
  expect(content).toContain("扎实");
  expect(html(<ArrangementWidget a={a} actions={actions} expired={false} direct />)).toBe("");
});

it("接着学的安排按所选档显示三组和来源，保留时长、范围与开始操作", () => {
  const a = fixture();
  a.previousLesson = {
    sessionId: "old",
    title: "定积分",
    subject: "数学",
    pointIds: ["p"],
    at: new Date(2026, 0, 10).getTime(),
    depth: "intro",
    next: "solid",
  };
  // 空组不显示。学过的写单元目标，不写备课用的档位说明。
  expect(render(a)).not.toContain("不再重讲");
  const [first, second] = a.units;
  if (first) first.covered = { intro: "verified" };
  if (second) second.covered = { intro: "check" };
  const content = render(a);
  const groups = content.slice(0, content.indexOf("预计总用时"));
  expect(groups).not.toContain("暂无");
  for (const label of [
    "接着 1 月 10 日的入门课",
    "不再重讲",
    "先做一题，做对就过",
    "这次新学",
    "这次多久",
    "范围",
    "开始学习",
  ])
    expect(content).toContain(label);
});
