// @vitest-environment jsdom
import type { SessionView, WidgetView } from "@vesper/agent";
import type { FigureBlock } from "@vesper/core";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { fixture } from "./arrangement-fixture.ts";
import type { Conversation } from "./conversation.ts";
import { Thread, useStickToBottom } from "./pages/timeline.tsx";
import { RichText } from "./rich-text.tsx";
import { applyEvent, buildTimeline, startLive } from "./session-model.ts";

vi.mock("./api.ts", () => ({
  isLanClient: false,
  socket: { on: vi.fn(), onConnection: vi.fn(), isConnected: () => true },
}));
vi.mock("./settings-dialog.tsx", () => ({ openSettings: vi.fn() }));
vi.mock("./data.ts", () => ({ useQuestion: vi.fn() }));
vi.mock("./paper-channel.ts", () => ({ useWidgetPaper: vi.fn() }));
vi.mock("./rich-text.tsx", () => ({
  InlineRich: ({ text }: { text: string }) => text,
  RichText: vi.fn(() => null),
}));

const base = {
  messageId: "m",
  questionId: null,
  eventId: null,
  status: "open",
  payload: { stem: "小测" },
  state: null,
} as const;
const current = fixture("refresh");
const card: WidgetView = { ...base, id: "a", kind: "arrangement", state: { arrangement: current } };
const blank: WidgetView = { ...base, id: "b", kind: "blank" };
const grade: WidgetView = {
  ...base,
  id: "g",
  kind: "grading",
  payload: {
    stem: "小测",
    paper: { arranged: true },
    rows: [{ no: "1", point: "求导", answer: "1", correct: "2", maxScore: 5, questionId: "q" }],
  },
  state: {
    rows: [{ result: "partial", score: null, eventId: "e" }],
    gradingSummary: { known: 0, total: 5, unknown: 1, causes: {} },
  },
} as WidgetView;
const extras = { onViewAnswer: vi.fn() };
const actions = {
  sessionId: "s",
  canAnswer: true,
  arrangement: { current, progress: null, choose: vi.fn() },
};
function conversation(widgets: WidgetView[], saved = false) {
  const view = {
    messages: [
      { id: "u", seq: 1, role: "user", parts: [{ type: "text", text: "试试" }] },
      { id: "m", seq: 2, role: "assistant", parts: [] },
    ],
    widgets,
  } as SessionView;
  let stream = startLive("r", "s", 0, "试试");
  if (widgets.includes(grade))
    stream = applyEvent(stream, { type: "phase", phase: "review", reason: "批改提交的作答" }, null);
  for (const widget of widgets) stream = applyEvent(stream, { type: "widget", widget }, null);
  const history = buildTimeline(view, saved ? 2 : 0);
  return {
    history,
    items: saved ? history : stream.items,
    live: saved ? undefined : stream,
    widgets: new Map(widgets.map((w) => [w.id, w])),
    act: actions,
    busy: !saved,
  } as unknown as Conversation;
}
function mount() {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  return {
    host,
    render: (node: React.ReactNode) => flushSync(() => root.render(node)),
    close: () => root.unmount(),
  };
}
afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
it("安排进度按事件更新，重看和重试沿用起始时间，出卡或结束移除", () => {
  vi.useFakeTimers();
  const { host, render, close } = mount();
  try {
    const conv = conversation([]);
    const progress = {
      stage: "plan",
      units: 8,
      points: 17,
      startedAt: Date.now() - 62000,
      retry: false,
    } as const;
    const event = { type: "arrangement_progress", progress } as const;
    let live = applyEvent(startLive("r", "s", 0), event, null);
    const show = () => render(<Thread conv={{ ...conv, live }} extras={extras} />);
    const text = () => host.querySelector(".arrangement-progress")?.textContent;
    show();
    flushSync(() => vi.advanceTimersByTime(1000));
    expect(text()).toContain("17 个知识点");
    expect(text()).toContain("已生成 8 项");
    expect(text()).not.toMatch(/%|已读取相关笔记/);
    expect(host.querySelector(".caret")).toBeNull();
    expect(host.querySelector('[role="timer"]')?.textContent).toBe("1:03");
    live = applyEvent(
      live,
      {
        type: "tool",
        name: "notes_read",
        id: "x",
        summary: "读取笔记",
        status: "done",
        note: { status: "hit", query, sources: [source] },
      },
      null,
    );
    live = applyEvent(live, { ...event, progress: { ...progress, units: 0, retry: true } }, null);
    show();
    flushSync(() => vi.advanceTimersByTime(1000));
    expect(text()).toContain("已读取相关笔记");
    expect(text()).toContain("重新规划教学单元");
    expect(text()).not.toContain("已生成");
    expect(text()).toContain("1:04");
    live = applyEvent(live, { ...event, progress: { ...progress, stage: "check" as const } }, null);
    show();
    expect(text()).toContain("正在核对安排和估时");
    for (const end of [
      { type: "done", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } },
      { type: "error", message: "已停止" },
      { type: "phase", phase: "review", reason: "批改" },
    ] as const)
      expect(applyEvent(live, end, null).arrangementProgress).toBeUndefined();
    live = applyEvent(live, { type: "widget", widget: card }, null);
    show();
    expect(text()).toBeUndefined();
  } finally {
    close();
    vi.useRealTimers();
  }
});
it.each([card, blank, grade])("流式 $kind 归档保留节点、焦点和未提交的内容", (widget) => {
  const { host, render, close } = mount();
  const show = (saved: boolean) =>
    render(<Thread conv={conversation([widget], saved)} extras={extras} />);
  show(false);
  if (widget === grade) flushSync(() => host.querySelector<HTMLButtonElement>(".res-btn")?.click());
  const control = () =>
    widget === card
      ? [...host.querySelectorAll("button")].find((b) => b.textContent === "直接复习")
      : host.querySelector<HTMLInputElement>("input");
  const node = control();
  if (!node) throw new Error(host.innerHTML);
  node.focus();
  if (node instanceof HTMLInputElement) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(node, "2");
    flushSync(() => node.dispatchEvent(new Event("input", { bubbles: true })));
  } else flushSync(() => node.click());
  const value = () =>
    node instanceof HTMLInputElement ? node.value : node.getAttribute("aria-pressed");
  expect(value()).toBe(widget === card ? "true" : "2");
  show(true);
  expect(control() === node).toBe(true);
  expect(document.activeElement === node).toBe(true);
  expect(value()).toBe(widget === card ? "true" : "2");
  close();
});
it.each(["主线", "支线"])("%s 追加流式文字不重绘历史回复，学生气泡和光标位置不变", (kind) => {
  const { host, render, close } = mount();
  const conv = conversation([]);
  const history = applyEvent(
    startLive("old", "s", 0),
    { type: "text", delta: "已归档" },
    null,
  ).items;
  let live = startLive("r", "s", 1, "试试");
  const branch = kind === "主线" ? { branchesFrom: () => [], openBranch: vi.fn() } : {};
  const show = () =>
    render(<Thread conv={{ ...conv, history, live }} extras={{ ...branch, ...extras }} />);
  vi.mocked(RichText).mockClear();
  show();
  expect(host.children[1]?.textContent).toBe("试试");
  expect(host.lastElementChild?.querySelector(".caret")).toBeTruthy();
  for (const delta of ["甲", "乙"]) {
    live = applyEvent(live, { type: "text", delta }, null);
    show();
  }
  expect(vi.mocked(RichText).mock.calls.map(([props]) => props.text)).toEqual([
    "已归档",
    "甲",
    "甲乙",
  ]);
  close();
});
it("讲完一段去画图、出题时写明在做什么和等了多久，出字后收起", () => {
  vi.useFakeTimers();
  const { host, render, close } = mount();
  try {
    const conv = conversation([]);
    let live = applyEvent(startLive("r", "s", 0), { type: "text", delta: "先看左图。" }, null);
    const show = () => render(<Thread conv={{ ...conv, live }} extras={extras} />);
    const text = () => host.querySelector(".working")?.textContent;
    show();
    expect(text()).toBeUndefined();
    const startedAt = Date.now();
    live = applyEvent(live, { type: "working", tool: "draw_figure", startedAt }, null);
    show();
    expect(text()).toBe("正在画图");
    flushSync(() => vi.advanceTimersByTime(15000));
    expect(text()).toBe("正在画图 · 已等 15 秒");
    flushSync(() => vi.advanceTimersByTime(15000));
    expect(text()).toBe("正在画图，比平时久，还在等模型 · 已等 30 秒");
    for (const status of ["running", "done"] as const)
      live = applyEvent(
        live,
        { type: "tool", id: "t", name: "set_phase", summary: "", status },
        null,
      );
    show();
    flushSync(() => vi.advanceTimersByTime(1000));
    expect(text()).toBe("正在想");
    live = applyEvent(live, { type: "text", delta: "再看右图。" }, null);
    show();
    expect(text()).toBeUndefined();
    for (const end of [
      { type: "done", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } },
      { type: "error", message: "已停止" },
    ] as const)
      expect(applyEvent(live, end, null).working).toBeUndefined();
  } finally {
    close();
    vi.useRealTimers();
  }
});
it("上次讲到一半断了：能接的从断点接，不能接的再发一句", () => {
  const { host, render, close } = mount();
  const conv = conversation([], true);
  const retry = vi.fn();
  const send = vi.fn();
  const show = (interrupted?: "resume" | "resend") =>
    render(<Thread conv={{ ...conv, retry, send, interrupted }} extras={extras} />);
  const button = () => host.querySelector<HTMLButtonElement>(".resume-line button");
  show();
  expect(button()).toBeNull();
  show("resume");
  expect(host.querySelector(".resume-line")?.textContent).toBe("上次讲到一半断了接着讲");
  flushSync(() => button()?.click());
  expect(retry).toHaveBeenCalledOnce();
  show("resend");
  flushSync(() => button()?.click());
  expect(send).toHaveBeenCalledWith("继续");
  close();
});
function Messages({ conv }: { conv: Conversation }) {
  const scroll = useStickToBottom(conv);
  return (
    <div className="msgs" ref={scroll.ref} onScroll={scroll.onScroll}>
      <div className="msgs-in">
        <Thread conv={conv} extras={extras} />
      </div>
    </div>
  );
}
it.each([true, false])("批改表先到、安排后到，归档和布局变化保持表顶，提前手动滚动 %s", (early) => {
  const { host, render, close } = mount();
  let resize = () => {};
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(fn: () => void) {
        resize = fn;
      }
      observe() {}
      disconnect() {}
    },
  );
  let above = 300;
  const box = () => {
    const el = host.querySelector<HTMLElement>(".msgs");
    if (!el) throw new Error("缺消息区");
    return el;
  };
  // jsdom 没有布局。模拟消息区的坐标和阶段行高度，阶段行由真实事件和历史重建决定。
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    const top =
      this.id === "widget-g"
        ? 110 + above + (host.querySelector(".phase-sw") ? 36 : 0) - box().scrollTop
        : 110;
    return new DOMRect(0, top, 500, 300);
  });
  const linked = {
    ...card,
    state: { arrangement: { ...fixture("paper-review"), gradingId: "g" } },
  };
  const show = (saved = false, late = false) =>
    render(<Messages conv={conversation(late ? [grade, linked] : [grade], saved)} />);
  const top = () => host.querySelector("#widget-g")?.getBoundingClientRect().top;
  show();
  expect(box().scrollTop).toBe(336);
  box().dispatchEvent(new Event("scroll"));
  if (early) {
    box().scrollTop -= 100;
    box().dispatchEvent(new Event("scroll"));
    show(false, true);
    show(true, true);
    resize();
    expect(box().scrollTop).toBe(236);
    close();
    return;
  }
  show(false, true);
  expect(top()).toBe(110);
  show(true, true);
  expect(host.querySelector(".phase-sw")).toBeNull();
  expect(top()).toBe(110);
  above += 43;
  resize();
  expect(top()).toBe(110);
  box().dispatchEvent(new WheelEvent("wheel", { deltaY: 90, bubbles: true }));
  box().scrollTop += 90;
  box().dispatchEvent(new Event("scroll"));
  above += 10;
  resize();
  show(true, true);
  expect(box().scrollTop).toBe(433);
  close();
});

const chapter = "数学/线代/01-行列式.md";
const sheet = "数学/线代/公式速查/01-行列式.md";
const matrix = "数学/线代/02-矩阵";
const query = "二阶行列式";
const section = "行列式 / 2. 常见行列式 / 易错点";
const source = { path: sheet, section };
const hit = { status: "partial", blocks: [{ ...source, body: "不展示原文", approx: true }] };
function read(id: string, output: unknown = hit, path = sheet, word = query, name = "notes_read") {
  const summary = path ? `读了笔记 · ${path.replace(/\.md$/, "")}` : "在笔记里找";
  const common = { phase: null, createdAt: 0, seq: 1 };
  return [
    {
      ...common,
      id: `a-${id}`,
      role: "assistant",
      parts: [
        { type: "tool_call", id, name, summary, input: { path, query: word, version: "隐藏参数" } },
      ],
    },
    {
      ...common,
      id: `t-${id}`,
      role: "tool",
      parts: [
        {
          type: "tool_result",
          id,
          name,
          output: typeof output === "string" ? output : JSON.stringify(output),
        },
      ],
    },
  ] satisfies SessionView["messages"];
}
function noteThread() {
  const { host, render, close } = mount();
  const conv = conversation([], true);
  const openNote = vi.fn();
  const show = (messages: SessionView["messages"], live?: Conversation["live"]) => {
    const history = buildTimeline({ messages, widgets: [] as WidgetView[] } as SessionView);
    render(
      <Thread conv={{ ...conv, act: { ...conv.act, openNote }, history, live }} extras={extras} />,
    );
  };
  const lines = () =>
    [...host.querySelectorAll(".tool")].map(
      (el) => (el.querySelector("summary") ?? el).textContent,
    );
  return { host, show, lines, openNote, close };
}

it("流式查笔记和历史共用一行，只列去重的出处，归档保留展开、焦点和每条支线定位", () => {
  const { host, show, lines, openNote, close } = noteThread();
  let live = startLive("r", "s", 0);
  const call = {
    type: "tool",
    name: "notes_read",
    summary: "读了笔记 · 数学/线代/公式速查/01-行列式",
    id: "x",
  } as const;
  live = applyEvent(live, { ...call, status: "running" }, null);
  show([], live);
  expect(host.querySelector('[role="status"]')?.textContent).toBe("正在查笔记 · 行列式速查 …");
  for (const id of ["x", "y"]) {
    live = applyEvent(
      live,
      { ...call, id, status: "done", note: { status: "partial", query, sources: [source] } },
      null,
    );
  }
  show([], live);
  expect(lines()).toEqual(["读了笔记 · 行列式速查 › 常见行列式"]);
  const row = host.querySelector("details");
  if (!row) throw Error(host.innerHTML);
  row.open = true;
  const link = row.querySelector("a");
  if (!link) throw Error(row.innerHTML);
  expect(link.title).toBe("在 Obsidian 里打开");
  expect(link.tabIndex).toBe(0);
  link.focus();
  link.click();
  expect(openNote).toHaveBeenCalledWith(sheet);
  const text = row.textContent;
  show([...read("x"), ...read("y")]);
  expect(host.querySelector("details") === row && row.open).toBe(true);
  expect(document.activeElement === link).toBe(true);
  expect(row.textContent).toBe(text);
  expect(text).toContain("找「二阶行列式」");
  expect(text).toContain("数学/线代/公式速查/01-行列式 › 常见行列式");
  expect(row.querySelectorAll("a")).toHaveLength(1);
  expect(host.querySelector("pre")).toBeNull();
  expect(host.textContent).not.toMatch(/不展示原文|隐藏参数/);
  for (const id of ["x", "y"]) expect(host.querySelector(`[data-mid="a-${id}"]`)).toBeTruthy();
  close();
});

it("读笔记区分篇名、章节和速查，超过三篇省略；通用小节取上一级", () => {
  const { show, lines, host, close } = noteThread();
  const found = (paths: string[]) =>
    read(
      "s",
      { blocks: paths.map((path) => ({ path, section: "01-行列式" })) },
      "",
      "伴随矩阵 行列式",
      "notes_search",
    );
  show(found([chapter]));
  expect(lines()).toEqual(["读了笔记 · 行列式"]);
  show(found([chapter, matrix]));
  expect(lines()).toEqual(["读了 2 篇笔记 · 行列式、矩阵"]);
  show(found([chapter, sheet, "数学/线代/题型/按行展开.md"]));
  expect(lines()).toEqual(["读了 3 篇笔记 · 行列式、行列式速查、按行展开"]);
  show(found([chapter, sheet, matrix, "第四篇"]));
  expect(lines()).toEqual(["读了 4 篇笔记 · 行列式、行列式速查等"]);
  expect(host.querySelectorAll("a")).toHaveLength(4);
  close();
});

it("空查、读取错误、重复、部分命中和旧记录", () => {
  const { show, lines, host, close } = noteThread();
  const miss = read("m", { status: "miss" }, "", "克拉默法则", "notes_search");
  const error = read("e", "【读取失败】文件打不开");
  const repeat = read("r", "已读过，沿用上面的结果");
  show(miss);
  expect(lines()).toEqual(["笔记里没找到「克拉默法则」"]);
  show(read("m", [], "", ""));
  expect(lines()).toEqual(["笔记里没找到相关内容"]);
  show(error);
  expect(lines()).toEqual(["没能读取笔记 · 行列式速查"]);
  show(repeat);
  expect(lines()).toEqual([]);
  show([...miss, ...repeat, ...read("h"), ...error]);
  expect(lines()).toEqual(["读了笔记 · 行列式速查 › 常见行列式"]);
  expect(host.textContent).toContain("找「克拉默法则」");
  expect(host.textContent).not.toMatch(/没成功|文件打不开|失败/);
  show(read("old", "旧记录"));
  expect(lines()).toEqual(["读了笔记 · 数学/线代/公式速查/01-行列式"]);
  expect(host.querySelector("pre")?.textContent).toContain("旧记录");
  const live = applyEvent(
    startLive("r", "s", 0),
    {
      type: "tool",
      id: "s",
      name: "notes_search",
      status: "running",
      summary: "在笔记里找「行列式」",
    },
    null,
  );
  show([], live);
  expect(lines()).toEqual(["正在查笔记 …"]);
  show([]);
  expect(host.childElementCount).toBe(0);
  close();
});

it("只合并同一回合相邻的笔记，讲解、题卡、阶段、读写工具和学生回复均隔开", () => {
  const { show, lines, close } = noteThread();
  const one = {
    type: "tool" as const,
    name: "notes_read",
    summary: "",
    status: "done" as const,
    note: { status: "hit" as const, sources: [source] },
  };
  for (const between of [
    { type: "text", delta: "下面看" },
    { type: "widget", widget: blank },
    { type: "phase", phase: "teach", reason: "开始" },
    ...["bank_get", "log_mistake", "grade_answer"].map(
      (name) => ({ type: "tool", name, id: "b", status: "done", summary: "其他工具" }) as const,
    ),
  ] as const) {
    let live = applyEvent(startLive("r", "s", 0), { ...one, id: "1" }, null);
    live = applyEvent(live, between, null);
    live = applyEvent(live, { ...one, id: "2" }, null);
    show([], live);
    expect(lines().filter((x) => x?.startsWith("读了笔记"))).toHaveLength(2);
    if (between.type === "tool" && between.name !== "grade_answer")
      expect(lines()[1]).toBe("其他工具");
  }
  show([
    ...read("1"),
    { id: "u", role: "user", parts: [], seq: 2, phase: null, createdAt: 0 },
    ...read("2"),
  ]);
  expect(lines()).toHaveLength(2);
  close();
});

it("同篇多次查词分组，相同小节去重；无笔记工具的受限消息不占行", () => {
  const { show, host, lines, close } = noteThread();
  const second = { path: sheet.replace(".md", ""), section: "行列式 / 3.2 按行展开 / 做题方法" };
  show([...read("a"), ...read("b", { blocks: [source, second] }, sheet, "展开")]);
  expect(lines()).toEqual(["读了笔记 · 行列式速查 › 常见行列式"]);
  expect([...host.querySelectorAll("li")].map((li) => li.textContent)).toEqual([
    "找「二阶行列式」数学/线代/公式速查/01-行列式 › 常见行列式",
    "找「展开」数学/线代/公式速查/01-行列式 › 按行展开",
  ]);
  show([
    { role: "assistant", parts: [], id: "a", seq: 2, createdAt: 0, phase: null },
    { role: "tool", parts: [], id: "b", seq: 3, createdAt: 0, phase: null },
  ]);
  expect(host.childElementCount).toBe(0);
  close();
});

it("历史消息中隐去的写入仍隔开查询，旧的 kaoyan 工具也能读出处", () => {
  const { show, lines, close } = noteThread();
  const legacy = read(
    "old",
    [{ path: chapter, 命中: [[1, "2. 行列式的性质 / 知识点"]], snippet: "摘录" }],
    "",
    "行列式",
    "kaoyan_notes_search",
  );
  show([...legacy, ...read("w", "已判分", "", "", "grade_answer"), ...read("new")]);
  expect(lines()).toEqual([
    "读了笔记 · 行列式 › 行列式的性质",
    "读了笔记 · 行列式速查 › 常见行列式",
  ]);
  close();
});

it.each(["主线", "支线"])("iPad %s 的矩阵从流式变成历史，前后正文保持讲解样式", (kind) => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const { host, render, close } = mount();
  host.dataset.device = "ipad";
  const conv = conversation([]);
  const branch = kind === "主线" ? { branchesFrom: () => [], openBranch: vi.fn() } : {};
  const block: FigureBlock = {
    type: "figure",
    figure: {
      type: "matrix",
      panels: [
        {
          type: "grid",
          cells: [
            [1, 2],
            [3, 4],
          ],
          cutCol: 2,
        },
      ],
    },
    caption: "保留第一列",
  };
  let live = startLive("req", "s", 0);
  live = applyEvent(live, { type: "text", delta: "## 方法一\n" }, null);
  live = applyEvent(live, { ...block, messageId: "m" }, null);
  live = applyEvent(live, { type: "text", delta: "看底色。" }, null);
  const history = buildTimeline({
    id: "s",
    title: "矩阵",
    subject: "数学",
    setup: null,
    phase: "teach",
    readOnly: true,
    settled: null,
    parentId: kind === "主线" ? null : "main",
    quote: null,
    branches: [],
    marks: [],
    plan: null,
    messages: [
      {
        id: "m",
        seq: 1,
        role: "assistant",
        phase: null,
        createdAt: 0,
        parts: [{ type: "text", text: "## 方法一\n" }, block, { type: "text", text: "看底色。" }],
      },
    ],
    widgets: [],
  });
  for (const state of [
    { live, history: [], busy: true },
    { live: undefined, history, busy: false },
  ]) {
    vi.mocked(RichText).mockClear();
    render(<Thread conv={{ ...conv, ...state }} extras={{ ...branch, ...extras }} />);
    expect(host.querySelectorAll(".mx-keep")).toHaveLength(2);
    expect(host.querySelector(".mx-zoom")?.getAttribute("aria-label")).toContain("划去第 2 列");
    expect(vi.mocked(RichText).mock.calls.map(([p]) => [p.className, p.streaming])).toEqual([
      ["lesson", false],
      ["lesson", state.busy],
    ]);
  }
  close();
});
