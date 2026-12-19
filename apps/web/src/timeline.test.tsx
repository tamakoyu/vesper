// @vitest-environment jsdom
import type { SessionView, WidgetView } from "@vesper/agent";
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
