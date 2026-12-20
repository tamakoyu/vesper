import type { FigureBlock } from "@vesper/core";
import { describe, expect, it } from "vitest";
import { fixture } from "./arrangement-fixture.ts";
import {
  type Arrangement,
  applyEvent,
  arrangementFlags,
  buildTimeline,
  canRetry,
  type Item,
  lastContentAt,
  lastSeq,
  PHASE_NAMES,
  recoveredAfterDisconnect,
  type SessionView,
  solutionQuestionId,
  startLive,
  threadItems,
  type WidgetView,
  waitingForAnswer,
} from "./session-model.ts";
import { sessionProgress } from "./session-progress.ts";

const widget = (over: Partial<WidgetView> = {}): WidgetView => ({
  id: "w1",
  kind: "choice",
  messageId: "a1",
  questionId: "q1",
  payload: { stem: "题干", options: [{ key: "A", text: "1" }] },
  state: null,
  status: "open",
  eventId: null,
  ...over,
});

const view: SessionView = {
  id: "s1",
  title: "二重积分",
  subject: "数学",
  setup: null,
  phase: "practice",
  readOnly: false,
  settled: null,
  parentId: null,
  quote: null,
  branches: [],
  marks: [],
  plan: null,
  widgets: [widget()],
  messages: [
    {
      id: "u1",
      seq: 0,
      role: "user",
      phase: null,
      createdAt: 0,
      parts: [{ type: "text", text: "讲二重积分" }],
    },
    {
      id: "a1",
      seq: 1,
      role: "assistant",
      phase: "teach",
      createdAt: 0,
      parts: [
        { type: "reasoning", text: "想一想" },
        { type: "text", text: "先讲极坐标。" },
        {
          type: "tool_call",
          id: "c1",
          name: "set_phase",
          input: { phase: "practice", reason: "做题" },
          summary: "进入练习",
        },
        {
          type: "tool_call",
          id: "c2",
          name: "open_question",
          input: { point: "二重积分" },
          summary: "从题库取了一道题",
        },
      ],
    },
    {
      id: "t1",
      seq: 2,
      role: "tool",
      phase: "practice",
      createdAt: 0,
      parts: [
        { type: "tool_result", id: "c1", name: "set_phase", output: "已进入练习阶段" },
        { type: "tool_result", id: "c2", name: "open_question", output: "已出给学生" },
      ],
    },
    {
      id: "u2",
      seq: 3,
      role: "user",
      phase: "practice",
      createdAt: 0,
      parts: [{ type: "answer", widgetId: "w1", text: "【作答】选了 A" }],
    },
  ],
};

const kinds = (items: Item[]) => items.map((x) => x.k);

describe("buildTimeline", () => {
  it("流式和重读保持图块在两段正文之间，也保留只读会话中的图", () => {
    const block: FigureBlock = {
      type: "figure",
      figure: { type: "plot", x: [-1, 1], elements: [{ type: "func", expr: "x^2" }] },
      caption: "看抛物线的顶点。",
    };
    let live = startLive("request", "s1", -1);
    live = applyEvent(live, { type: "text", delta: "先看图。" }, null);
    live = applyEvent(
      live,
      { type: "tool", id: "c1", name: "bank_search", summary: "查了题库", status: "done" },
      null,
    );
    live = applyEvent(live, { ...block, messageId: "a1" }, null);
    live = applyEvent(live, { type: "text", delta: "顶点在原点。" }, null);
    const archived = buildTimeline({
      ...view,
      readOnly: true,
      widgets: [],
      messages: [
        {
          id: "a1",
          seq: 0,
          role: "assistant",
          phase: null,
          createdAt: 0,
          parts: [
            { type: "text", text: "先看图。" },
            { type: "tool_call", id: "c1", name: "bank_search", summary: "查了题库", input: {} },
            block,
          ],
        },
        {
          id: "a2",
          seq: 1,
          role: "assistant",
          phase: null,
          createdAt: 1,
          parts: [{ type: "text", text: "顶点在原点。" }],
        },
        {
          id: "u2",
          seq: 2,
          role: "user",
          phase: null,
          createdAt: 2,
          parts: [{ type: "answer", widgetId: "w1", text: "【作答】继续" }],
        },
        {
          id: "a3",
          seq: 3,
          role: "assistant",
          phase: null,
          createdAt: 3,
          parts: [{ type: "text", text: "这是另一个回合。" }],
        },
      ],
    });
    expect(kinds(live.items)).toEqual(["ai", "tool", "figure", "ai"]);
    const streamed = threadItems(live.items);
    expect(streamed).toHaveLength(1);
    expect(streamed[0]).toMatchObject({
      k: "reply",
      parts: [
        { k: "ai", text: "先看图。" },
        { k: "tool", name: "bank_search" },
        { k: "figure", figure: block.figure, caption: block.caption },
        { k: "ai", text: "顶点在原点。" },
      ],
    });
    const history = threadItems(archived);
    expect(history).toHaveLength(2);
    expect(history[0]).toMatchObject({
      k: "reply",
      parts: [
        { mid: "a1", text: "先看图。" },
        { mid: "a1", k: "tool", name: "bank_search" },
        { mid: "a1", caption: block.caption },
        { mid: "a2", text: "顶点在原点。" },
      ],
    });
    expect(history[1]).toMatchObject({ k: "reply", parts: [{ mid: "a3" }] });
  });

  it("按顺序排：气泡、回复、阶段切换、工具、控件；作答不显示成气泡", () => {
    const items = buildTimeline(view);
    expect(kinds(items)).toEqual(["user", "ai", "phase", "tool", "widget"]);
    expect(items[0]).toMatchObject({ text: "讲二重积分", images: [], files: [] });
    expect(items[2]).toMatchObject({ phase: "practice", reason: "做题" });
    expect(items[3]).toMatchObject({
      summary: "从题库取了一道题",
      output: "已出给学生",
      status: "done",
    });
    expect(items[4]).toMatchObject({ widgetId: "w1", mid: "a1" });
  });

  it("没写讲解就出、被引擎退回的出题调用不显示；别的没成功照常显示", () => {
    const call = (id: string) => ({
      type: "tool_call" as const,
      id,
      name: "open_question",
      input: {},
      summary: "从题库取了一道题",
    });
    const items = buildTimeline({
      ...view,
      widgets: [],
      messages: [
        {
          id: "a9",
          seq: 0,
          role: "assistant",
          phase: null,
          createdAt: 0,
          parts: [call("h"), call("e")],
        },
        {
          id: "t9",
          seq: 1,
          role: "tool",
          phase: null,
          createdAt: 0,
          parts: [
            {
              type: "tool_result",
              id: "h",
              name: "open_question",
              output: "【先讲解】这个控件没有出给学生",
              isError: true,
            },
            {
              type: "tool_result",
              id: "e",
              name: "open_question",
              output: "题库里没有这道题",
              isError: true,
            },
          ],
        },
      ],
    });
    expect(items.filter((x) => x.k === "tool")).toEqual([
      expect.objectContaining({ id: "e", status: "error" }),
    ]);
  });

  it("并入主线的支线结论单独成一项", () => {
    const v: SessionView = {
      ...view,
      messages: [
        ...view.messages,
        {
          id: "u3",
          seq: 4,
          role: "user",
          phase: "practice",
          createdAt: 0,
          parts: [{ type: "quote", branchId: "b1", quote: "多出来的 r", text: "是雅可比行列式" }],
        },
      ],
    };
    expect(buildTimeline(v).at(-1)).toEqual({
      k: "quote",
      key: "u3:q",
      mid: "u3",
      branchId: "b1",
      quote: "多出来的 r",
      text: "是雅可比行列式",
    });
  });

  it("LearnHarness 导入的旧工具行：出题类不单独显示，其余换成中文说明", () => {
    const call = (id: string, name: string) => ({
      type: "tool_call" as const,
      id,
      name,
      input: {},
      summary: "",
    });
    const v: SessionView = {
      ...view,
      messages: [
        {
          id: "o1",
          seq: 0,
          role: "assistant",
          phase: null,
          createdAt: 0,
          parts: [
            call("a", "quiz"),
            call("b", "kaoyan_bank_get"),
            call("c", "probe_done"),
            call("d", "mystery"),
          ],
        },
      ],
      widgets: [],
    };
    expect(
      buildTimeline(v)
        .filter((i) => i.k === "tool")
        .map((i) => (i as { summary: string }).summary),
    ).toEqual(["看了题目详情", "摸底小结", "mystery"]);
  });

  it("只发了照片也是一条学生消息", () => {
    const v: SessionView = {
      ...view,
      messages: [
        {
          id: "p1",
          seq: 0,
          role: "user",
          phase: null,
          createdAt: 0,
          parts: [{ type: "image", path: "uploads/a.jpg", mime: "image/jpeg" }],
        },
      ],
      widgets: [],
    };
    expect(buildTimeline(v)).toEqual([
      {
        k: "user",
        key: "p1",
        mid: "p1",
        text: "",
        images: [{ path: "uploads/a.jpg", mime: "image/jpeg" }],
        files: [],
      },
    ]);
  });

  it("点「结算」显示成进入结算的分隔线；确认结算的记录不算新内容", () => {
    const v: SessionView = {
      ...view,
      messages: [
        ...view.messages,
        {
          id: "u9",
          seq: 3.5,
          role: "user",
          phase: "practice",
          createdAt: 50,
          parts: [{ type: "text", text: "再讲一遍" }],
        },
        {
          id: "c1",
          seq: 4,
          role: "user",
          phase: "practice",
          createdAt: 60,
          parts: [{ type: "command", name: "settle", text: "【结算】" }],
        },
        {
          id: "t9",
          seq: 6,
          role: "tool",
          phase: "settle",
          createdAt: 80,
          parts: [{ type: "tool_result", id: "x", name: "settle", output: "已给学生" }],
        },
        {
          id: "c2",
          seq: 5,
          role: "user",
          phase: "settle",
          createdAt: 90,
          parts: [{ type: "command", name: "settled", text: "【结算】学生确认了" }],
        },
      ],
    };
    expect(buildTimeline(v).at(-1)).toEqual({
      k: "phase",
      key: "c1:c",
      mid: "c1",
      phase: "settle",
      reason: "你点了「结算」",
    });
    expect(lastContentAt(v)).toBe(50);
  });

  it("结算后整理笔记不算新内容，接着再问才算", () => {
    const draft: SessionView = {
      ...view,
      widgets: [...view.widgets, widget({ id: "n1", kind: "note", messageId: "n" })],
      messages: [
        ...view.messages,
        {
          id: "n",
          seq: 4,
          role: "assistant",
          phase: "settle",
          createdAt: 100,
          parts: [{ type: "text", text: "整理好了 1 篇笔记草稿" }],
        },
        {
          id: "nw",
          seq: 5,
          role: "user",
          phase: "settle",
          createdAt: 110,
          parts: [{ type: "command", name: "notes-written", text: "【整理到笔记】已经写进笔记库" }],
        },
      ],
    };
    expect(lastContentAt(draft)).toBe(lastContentAt(view));
    const asked: SessionView = {
      ...draft,
      messages: [
        ...draft.messages,
        {
          id: "u9",
          seq: 6,
          role: "user",
          phase: "settle",
          createdAt: 120,
          parts: [{ type: "text", text: "再讲一遍" }],
        },
      ],
    };
    expect(lastContentAt(asked)).toBe(120);
  });

  it("maxSeq 之后的消息不要", () => {
    expect(kinds(buildTimeline(view, 0))).toEqual(["user"]);
  });

  it("lastSeq", () => {
    expect(lastSeq(view)).toBe(3);
    expect(lastSeq(undefined)).toBe(-1);
  });
});

describe("applyEvent", () => {
  it("文字接在同一条回复后面；工具调用之后另起一条", () => {
    let l = startLive("r", "s1", 3, "再来一道");
    l = applyEvent(l, { type: "text", delta: "好，" }, "practice");
    l = applyEvent(l, { type: "text", delta: "换一道。" }, "practice");
    l = applyEvent(
      l,
      { type: "tool", id: "c3", name: "bank_search", summary: "在题库里找", status: "running" },
      "practice",
    );
    l = applyEvent(
      l,
      { type: "tool", id: "c3", name: "bank_search", summary: "在题库里找", status: "done" },
      "practice",
    );
    l = applyEvent(l, { type: "text", delta: "这道：" }, "practice");
    expect(kinds(l.items)).toEqual(["ai", "tool", "ai"]);
    expect(l.items[0]).toMatchObject({ text: "好，换一道。", phase: "practice" });
    expect(l.items[1]).toMatchObject({ status: "done" });
  });

  it("set_phase / 出题工具不单列；阶段事件变成分隔线并改当前阶段", () => {
    let l = startLive("r", "s1", 3);
    l = applyEvent(
      l,
      { type: "tool", id: "c", name: "set_phase", summary: "进入讲解", status: "running" },
      "practice",
    );
    l = applyEvent(l, { type: "phase", phase: "teach", reason: "先讲一下" }, "practice");
    l = applyEvent(l, { type: "text", delta: "我们" }, "practice");
    expect(kinds(l.items)).toEqual(["phase", "ai"]);
    expect(l.phase).toBe("teach");
    expect(l.items[1]).toMatchObject({ phase: "teach" });
  });

  it("新控件接在后面；已有控件的作答 / 判分只更新状态", () => {
    let l = startLive("r", "s1", 3);
    l = applyEvent(
      l,
      {
        type: "widget",
        widget: widget({ state: { choice: ["A"], result: "correct" }, status: "answered" }),
      },
      "practice",
    );
    expect(l.items).toEqual([]);
    expect(l.widgets.w1?.state?.result).toBe("correct");
    l = applyEvent(
      l,
      { type: "widget", widget: widget({ id: "w2", messageId: "a9" }) },
      "practice",
    );
    expect(l.items).toMatchObject([{ k: "widget", widgetId: "w2", mid: "a9" }]);
  });

  it("初次画出带历史结论的导图，后续进度更新只改原控件", () => {
    const scope = widget({ kind: "scope", state: { scope: { marks: { p1: "known" } } } });
    const proposed = applyEvent(
      startLive("r", "s1", 3),
      { type: "widget", widget: scope },
      "diagnose",
    );
    expect(proposed.items).toMatchObject([{ k: "widget", widgetId: scope.id }]);
    const progress = { asked: 1, answered: 1, cap: 12, left: 1, decided: 1, total: 2 };
    const update = { ...scope, state: { scope: { marks: { p1: "known" as const }, progress } } };
    const replaced = applyEvent(
      proposed,
      { type: "widget", widget: update, update: true },
      "diagnose",
    );
    expect(replaced.items).toBe(proposed.items);
    expect(replaced.widgets[scope.id]?.state?.scope?.progress).toEqual(progress);
  });

  it("done / error", () => {
    const l = startLive("r", "s1", 3);
    expect(
      applyEvent(
        l,
        { type: "done", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } },
        null,
      ).done,
    ).toBe(true);
    expect(applyEvent(l, { type: "error", message: "坏了" }, null).error).toBe("坏了");
  });
});

describe("会话进度", () => {
  const a = { ...fixture(), confirmed: true };
  a.levels.solid.now = ["u0", "u1", "u1"];
  a.levels.solid.later = ["u2"];
  const progress = { done: ["u0", "u0"], active: "", skipped: [] as string[], used: 0, spent: 0 };
  const study = { card: { arrangement: a }, snapshot: { arrangement: a, progress } };
  const plan = {
    id: "p",
    title: "旧计划",
    nodes: (["todo", "done", "doing", "weak"] as const).map((status, i) => ({
      id: String(i),
      label: `节点${i}`,
      pointIds: [],
      status,
      detail: null,
      after: [],
      messageId: null,
    })),
  };
  const scope = widget({
    kind: "scope",
    state: {
      scope: {
        marks: {},
        progress: { asked: 5, answered: 4, cap: 8, left: 6, decided: 2, total: 9 },
      },
    },
  });

  it("单元名自带句号时，提示文字不叠标点", () => {
    const nodes = plan.nodes.map((n) => ({ ...n, label: "判断符号。" }));
    const p = sessionProgress({ phase: "teach", plan: { ...plan, nodes } });
    expect(p?.label).toBe("讲解，判断符号，第 3 / 4 单元，其中 1 个需巩固");
    expect(p?.goal).toBe("判断符号。");
  });
  it("没阶段不占行，存档即使有计划图也不显示", () => {
    expect(sessionProgress({ phase: null })).toBeNull();
    expect(sessionProgress({ phase: "practice", readOnly: true, plan })).toBeNull();
  });
  it("测底以已问题数和上限为准，有计划图也优先开路线", () => {
    expect(sessionProgress({ ...study, phase: "diagnose", scope, plan })).toMatchObject({
      label: "测底，第 5 题 · 约 8 题",
      total: 0,
      number: "",
      target: "route",
    });
    expect(sessionProgress({ phase: "diagnose" })?.label).toBe("测底");
  });
  it("直接练习、回头讲、从批改切练习均只显示真实阶段，流式阶段不等历史落库", () => {
    for (const phase of ["practice", "teach", "review", "practice", "settle"] as const) {
      expect(sessionProgress({ phase })).toMatchObject({
        label: PHASE_NAMES[phase],
        total: 0,
        target: null,
      });
    }
    expect(sessionProgress({ phase: "teach", scope })).toMatchObject({
      target: "route",
      label: "讲解",
    });
  });
  it("旧计划优先进行中，弱项算学完，未开始时取首个待学节点", () => {
    expect(sessionProgress({ phase: "practice", plan, scope })).toMatchObject({
      label: "练习，节点2，第 3 / 4 单元，其中 1 个需巩固",
      done: 2,
      target: "plan",
    });
    expect(
      sessionProgress({ phase: "teach", plan: { ...plan, nodes: plan.nodes.slice(0, 2) } })?.goal,
    ).toBe("节点0");
    expect(
      sessionProgress({ phase: "teach", plan: { ...plan, nodes: plan.nodes.slice(1, 2) } })?.stage,
    ).toBe("待结算");
  });
  it("讲练往返只换阶段，临时加单元只增加一格，done 和 now 都去重", () => {
    for (const phase of ["teach", "practice", "teach"] as const) {
      expect(sessionProgress({ ...study, phase })).toMatchObject({
        label: `${PHASE_NAMES[phase]}，阶段1，第 2 / 2 单元`,
        done: 1,
        total: 2,
      });
    }
    const added = structuredClone(study);
    added.card.arrangement.levels.solid.now.push("u2");
    added.snapshot.progress.active = "u2";
    expect(sessionProgress({ ...study, phase: "practice" })?.ticks.map((t) => t.state)).toEqual([
      "done",
      "cur",
    ]);
    expect(sessionProgress({ ...added, phase: "practice" })?.ticks.map((t) => t.state)).toEqual([
      "done",
      "cur",
      "todo",
    ]);
    expect(sessionProgress({ ...added, phase: "teach" })).toMatchObject({
      label: "讲解，阶段2，第 2 / 3 单元",
      done: 1,
      total: 3,
    });
  });
  it("跳过从两侧剔除，单单元保留目标，跳过的不算弱项", () => {
    const skipped = structuredClone(study);
    skipped.snapshot.progress.skipped.push("u0");
    const card: NonNullable<WidgetView["state"]> = {
      arrangement: a,
      tasks: [
        {
          unitId: "u0",
          status: "weak",
          sessionId: "s",
          arrangementVersion: 3,
          baseSeconds: 0,
          actualSeconds: 0,
          answerIds: [],
        },
      ],
    };
    expect(sessionProgress({ ...skipped, card, phase: "teach" })).toMatchObject({
      number: "",
      label: "讲解，阶段1",
      done: 0,
      total: 1,
    });
    expect(sessionProgress({ ...study, card, phase: "teach" })).toMatchObject({
      label: "讲解，阶段1，第 2 / 2 单元，其中 1 个需巩固",
      done: 1,
    });
  });
  it("只算本次，已学完不越界，结算后不再显示待结算", () => {
    const finished = structuredClone(study);
    finished.snapshot.progress.done.push("u1");
    expect(sessionProgress({ ...finished, phase: "settle" })).toMatchObject({
      stage: "待结算",
      goal: "这次的单元都学完了",
      number: "第 2 / 2 单元",
      done: 2,
      total: 2,
    });
    finished.card.arrangement.levels.solid.later = [];
    expect(sessionProgress({ ...finished, phase: "practice" })?.stage).toBe("待结算");
    expect(sessionProgress({ ...finished, phase: "settle", settled: true })?.stage).toBe("已结算");
  });
  it("未确认、重连等待和版本乱序都不拿旧计划或空进度冒充首单元", () => {
    const source = { phase: "teach", plan, ...study } as const;
    for (const snapshot of [
      undefined,
      { arrangement: a, progress: null },
      { arrangement: { ...a, version: 2 }, progress },
      { arrangement: { ...a, id: "paper" }, progress },
    ]) {
      expect(sessionProgress({ ...source, snapshot })?.label).toBe("讲解");
    }
    expect(sessionProgress({ ...source, card: { arrangement: fixture() } })?.label).toBe("讲解");
    expect(sessionProgress({ phase: "plan", plan, waiting: true })?.label).toBe("计划");
  });
});

describe("canRetry", () => {
  it("接口、连接中途断了给重试；要去设置改的、自己停的、重试也没用的不给", () => {
    for (const e of [
      "接口连接中途断了，点「重试」接着回（terminated）",
      "连不上接口，检查网络或接口地址（fetch failed）",
      "电脑连接已断开，请重试",
      "模型没有返回",
      "请求太频繁，稍后再试（429）",
    ])
      expect(canRetry(e), e).toBe(true);
    for (const e of [
      "还没选主模型。去「设置 → 模型」登录或填 API Key，再选一个主模型。",
      "Key 不对或已失效（401）",
      "账户余额或额度不够（402）",
      "已停止",
      "这一回合已经回完了，不用重试",
      "会话正在处理消息",
    ])
      expect(canRetry(e), e).toBe(false);
  });
});

describe("会话题目看答案入口", () => {
  it("答完、有题目 ID、判分结束才出现，跳过和不会也能看", () => {
    for (const state of [
      null,
      { skipped: true },
      { unknown: true },
      { result: "correct" as const },
    ]) {
      expect(solutionQuestionId(widget({ status: "answered", state }))).toBe("q1");
    }
    expect(solutionQuestionId(widget({ status: "answered", state: { pending: true } }))).toBeNull();
    expect(solutionQuestionId(widget({ status: "answered", questionId: null }))).toBeNull();
    expect(solutionQuestionId(widget({ status: "answered", questionId: "" }))).toBeNull();
    expect(solutionQuestionId(widget({ status: "open" }))).toBeNull();
    expect(solutionQuestionId(widget({ status: "expired" }))).toBeNull();
  });
});

it("新主线声明能力，只有选了批改讲评且只有附件时标记试卷", () => {
  const setup = { version: 2, mode: "paper-review" } as const;
  expect(arrangementFlags(undefined, false, "", setup)).toEqual({
    supportsArrangement: true,
    paperForReview: true,
  });
  expect(arrangementFlags(undefined, false, "有文字", setup)).toEqual({
    supportsArrangement: true,
  });
  expect(arrangementFlags(undefined, false, "", { version: 2, mode: "learn" })).toEqual({
    supportsArrangement: true,
  });
  expect(arrangementFlags(undefined, true, "", setup)).toEqual({});
  expect(arrangementFlags("s", false, "", setup)).toEqual({});
  expect(PHASE_NAMES.review).toBe("批改");
});
it("批改、安排带初始状态，推送顺序和重连后的记录一致，不重复出卡", () => {
  let live = startLive("r", "s1", 0);
  const widgets = [
    widget({ id: "z-grade", kind: "grading", state: { rows: [] } }),
    widget({ id: "a-card", kind: "arrangement", state: {} }),
  ];
  for (const w of [...widgets, ...widgets])
    live = applyEvent(live, { type: "widget", widget: w }, null);
  expect(live.items.map((x) => x.k === "widget" && x.widgetId)).toEqual(["z-grade", "a-card"]);
  const dropped = applyEvent(live, { type: "error", message: "电脑连接已断开，请重试" }, null);
  expect(recoveredAfterDisconnect(dropped, view)).toBe(false);
  expect(recoveredAfterDisconnect(dropped, { ...view, widgets })).toBe(true);
  expect(
    buildTimeline({ ...view, widgets }).flatMap((i) => (i.k === "widget" ? [i.widgetId] : [])),
  ).toEqual(["z-grade", "a-card"]);
});

it("中途插卷冻结原来的单元，插卷的批改和结算不改变接回后的位置", () => {
  const a = { ...fixture(), confirmed: true, done: ["u0"], active: "u1" };
  a.levels.solid.now = ["u1", "u2"];
  const paused: Arrangement = {
    ...a,
    paused: { phase: "teach", timer: null, setup: { version: 2 } },
  };
  const paper = { ...fixture("paper-review"), confirmed: true, id: "paper" };
  for (const phase of ["review", "settle"] as const) {
    expect(
      sessionProgress({
        phase,
        card: { arrangement: paused },
        snapshot: { arrangement: paper, progress: null },
      }),
    ).toMatchObject({
      label: "批改，原来的学习已暂停，第 2 / 3 单元",
      paused: true,
      done: 1,
      total: 3,
    });
  }
  expect(
    sessionProgress({
      phase: "teach",
      card: { arrangement: a },
      snapshot: {
        arrangement: a,
        progress: {
          done: a.done,
          active: a.active,
          used: 0,
          spent: 0,
          skipped: [],
        },
      },
    }),
  ).toMatchObject({ label: "讲解，阶段1，第 2 / 3 单元", paused: false, done: 1, total: 3 });
});

it("旧安排不能让断线中的新回合丢掉重试入口", () => {
  const dropped = applyEvent(
    startLive("r", "s1", 1),
    { type: "error", message: "电脑连接已断开，请重试" },
    null,
  );
  const prior = widget({ kind: "arrangement", status: "answered" });
  expect(recoveredAfterDisconnect(dropped, { ...view, widgets: [prior] })).toBe(false);
});

it("题卡和继续控件已落库，断线重连后显示本回合新控件", () => {
  const dropped = applyEvent(
    startLive("r", "s1", 0),
    { type: "error", message: "电脑连接已断开，请重试" },
    null,
  );
  for (const fresh of [
    widget(),
    widget({ kind: "confirm", payload: { stem: "接着学", continueStudy: true } }),
  ]) {
    expect(
      recoveredAfterDisconnect(dropped, {
        ...view,
        widgets: [widget({ id: "old", kind: "arrangement", status: "answered" }), fresh],
      }),
    ).toBe(true);
  }
  expect(
    recoveredAfterDisconnect(dropped, { ...view, widgets: [widget({ kind: "grading" })] }),
  ).toBe(false);
});

it("插卷暂停但还没有批改表时，原题不可答也不能挡住补充材料", () => {
  const original = widget({ payload: { stem: "原题", arrangementId: "base" } });
  const a = { id: "base", confirmed: true, paused: { phase: "teach" } } as Arrangement;
  expect(waitingForAnswer([original], a)).toBe(false);
  expect(waitingForAnswer([original, widget({ kind: "confirm", questionId: null })], a)).toBe(true);
  expect(waitingForAnswer([original], { id: "base", confirmed: true } as Arrangement)).toBe(true);
  expect(waitingForAnswer([original], { id: "paper", confirmed: true } as Arrangement)).toBe(false);
});
