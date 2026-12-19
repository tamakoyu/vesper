import type { FigureBlock } from "@vesper/core";
import { describe, expect, it } from "vitest";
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
  type Phase,
  phaseTrack,
  recoveredAfterDisconnect,
  type SessionView,
  solutionQuestionId,
  startLive,
  threadItems,
  visitedPhases,
  type WidgetView,
  waitingForAnswer,
} from "./session-model.ts";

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

describe("phaseTrack：阶段条按会话类型变", () => {
  const ph = (...ps: Phase[]): Item[] =>
    ps.map((phase, i) => ({ k: "phase", key: `p${i}`, mid: `m${i}`, phase, reason: "" }));

  it("还没进阶段：不显示", () => {
    expect(phaseTrack([], null)).toBeNull();
  });
  it("从测底开始：完整五格，没讲题", () => {
    expect(phaseTrack(ph("diagnose"), "diagnose")).toEqual({
      steps: ["diagnose", "plan", "teach", "practice", "settle"],
      alt: false,
    });
  });
  it("直接要练题：练习 → 结算", () => {
    expect(phaseTrack(ph("practice"), "practice")?.steps).toEqual(["practice", "settle"]);
  });
  it("从练习开始又回头讲：讲解也放进来，按主线顺序", () => {
    expect(phaseTrack(ph("practice", "teach"), "teach")?.steps).toEqual([
      "teach",
      "practice",
      "settle",
    ]);
  });
  it("学习中途发卷子：讲题岔在右边", () => {
    expect(phaseTrack(ph("teach", "review"), "review")).toEqual({
      steps: ["teach", "practice", "settle"],
      alt: true,
    });
  });
  it("一上来发卷子：讲题 → 结算；之后练了就插在中间", () => {
    expect(phaseTrack(ph("review"), "review")).toEqual({ steps: ["review", "settle"], alt: false });
    expect(phaseTrack(ph("review", "practice"), "practice")?.steps).toEqual([
      "review",
      "practice",
      "settle",
    ]);
  });
  it("流式回复里刚进的阶段（还没进时间线）也算", () => {
    expect(phaseTrack([], "review")?.steps).toEqual(["review", "settle"]);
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

it("接回原安排保留原先走过的阶段，排除插卷的批改和结算", () => {
  const steps: Item[] = [
    { k: "widget", key: "a", mid: "1", widgetId: "a" },
    { k: "phase", key: "teach", mid: "2", phase: "teach", reason: "" },
    { k: "phase", key: "practice", mid: "3", phase: "practice", reason: "" },
    { k: "widget", key: "paper", mid: "4", widgetId: "paper" },
    { k: "phase", key: "review", mid: "5", phase: "review", reason: "" },
    { k: "phase", key: "settle", mid: "6", phase: "settle", reason: "" },
    { k: "widget", key: "route", mid: "7", widgetId: "route" },
    { k: "phase", key: "teach2", mid: "8", phase: "teach", reason: "" },
  ];
  const cards = new Map(
    ["a", "paper", "route"].map((id) => [
      id,
      widget({
        id,
        kind: id === "route" ? "scope" : "arrangement",
        payload: { stem: "", purpose: "learning" },
      }),
    ]),
  );
  const current = { id: "a", mode: "learn", routeId: "route" } as Arrangement;
  expect([...visitedPhases(steps, current, cards)]).toEqual(["teach", "practice"]);
  expect([
    ...visitedPhases(steps, { id: "paper", mode: "paper-review" } as Arrangement, cards),
  ]).toEqual(["review", "settle"]);
  expect(visitedPhases(steps).has("settle")).toBe(true);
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
