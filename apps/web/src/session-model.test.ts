import { describe, expect, it } from "vitest";
import {
  applyEvent,
  buildTimeline,
  type Item,
  lastContentAt,
  lastSeq,
  type SessionView,
  startLive,
  type WidgetView,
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
  phase: "practice",
  readOnly: false,
  settled: null,
  parentId: null,
  quote: null,
  branches: [],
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

  it("done / error", () => {
    const l = startLive("r", "s1", 3);
    expect(applyEvent(l, { type: "done", usage: { input: 1, output: 1 } }, null).done).toBe(true);
    expect(applyEvent(l, { type: "error", message: "坏了" }, null).error).toBe("坏了");
  });
});
