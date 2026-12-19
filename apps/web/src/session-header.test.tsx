// @vitest-environment jsdom
import type { WidgetView } from "@vesper/agent";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { fixture } from "./arrangement-fixture.ts";
import { SessionPage } from "./pages/session.tsx";
import { ProgressLine } from "./pages/session-progress.tsx";
import { sessionProgress } from "./session-progress.ts";
import { IpadStatus } from "./shell.tsx";

const env = vi.hoisted(() => ({
  ipad: false,
  connected: true,
  reconnect: vi.fn(),
  conversation: vi.fn(),
  query: vi.fn(),
}));
vi.mock("./api.ts", () => ({
  get isLanClient() {
    return env.ipad;
  },
  socket: {
    on: vi.fn(),
    isConnected: () => env.connected,
    onConnection: () => () => {},
    reconnect: env.reconnect,
  },
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("@tanstack/react-query", () => ({ useQuery: env.query }));
vi.mock("./queries.ts", () => ({
  useSessions: () => ({ data: [] }),
  useModels: () => ({ data: undefined }),
  useSessionUsage: () => ({ isPending: true }),
  useQuota: () => ({}),
}));
vi.mock("./settings-dialog.tsx", () => ({ openSettings: vi.fn() }));
vi.mock("./conversation.ts", () => ({ useConversation: env.conversation }));
vi.mock("./pages/timeline.tsx", () => ({
  Thread: () => null,
  useStickToBottom: () => ({ stick: { current: true } }),
}));
vi.mock("./pages/branches.tsx", () => ({ AskPopup: () => null }));
vi.mock("./study-timer.ts", async () => ({
  ...(await import("./study-timer-text.ts")),
  useStudyTimer: () => ({
    seconds: 548,
    state: { running: true, sessionId: "s", targetMinutes: 70 },
  }),
}));

function study() {
  const a = { ...fixture(), confirmed: true, routeId: "route" };
  a.levels.solid.now = ["u1", "u2"];
  if (!a.units[0]) throw new Error("缺少测试单元");
  a.units[0].pointIds = ["A"];
  const base = { messageId: "m", questionId: null, eventId: null, status: "answered" } as const;
  const card: WidgetView = {
    ...base,
    id: a.id,
    kind: "arrangement",
    payload: { stem: "安排" },
    state: {
      arrangement: a,
      tasks: [
        {
          unitId: "u0",
          status: "weak",
          baseSeconds: 0,
          actualSeconds: 0,
          sessionId: "s",
          arrangementVersion: 2,
          answerIds: [],
        },
      ],
    },
  };
  const scope: WidgetView = {
    ...base,
    id: a.routeId,
    kind: "scope",
    payload: {
      stem: "路线",
      purpose: "learning",
      scope: [
        {
          name: "考点",
          role: "core",
          leaf: "一",
          points: ["A", "B", "C", "D"].map((id) => ({ id, name: `点${id}` })),
        },
        { name: "重复", role: "tool", leaf: "二", points: [{ id: "B", name: "点B" }] },
      ],
    },
    state: {
      scope: {
        marks: {},
        progress: { asked: 5, cap: 8, left: 5, answered: 4, total: 4, decided: 1 },
        route: {
          kind: "topic",
          depth: "solid",
          minutes: 30,
          pins: {},
          now: ["A", "B", "C", "C"],
          later: ["C", "D", "D"],
          details: {
            budget: 30,
            done: ["A", "B", "B"],
            completed: ["A", "B"],
            queue: [],
            thisMinutes: 30,
            laterMinutes: 10,
            totalMinutes: 40,
            teachingMinutes: 25,
            share: 0,
            sessionsLeft: 1,
          },
        },
      },
    },
  };
  const progress = { done: ["u0"], active: "u1", skipped: [], spent: 0, used: 0 };
  env.query.mockReturnValue({ data: { arrangement: a, progress } });
  const view = {
    id: "s",
    title: "行列式",
    subject: "数学",
    messages: [{ parts: [] }],
    widgets: [card, scope],
  };
  const conv = {
    view,
    widgets: new Map(view.widgets.map((w) => [w.id, w])),
    phase: "teach",
    readOnly: false,
    busy: false,
  };
  env.conversation.mockReturnValue(conv);
  return { a, card, scope, conv, progress };
}

function render() {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(<SessionPage id="s" />);
  return host;
}
afterEach(() => {
  env.connected = true;
  env.ipad = false;
  vi.unstubAllGlobals();
});

it.each([true, false])("顶栏按设备安放学习安排，单元与计时同行，iPad=%s", (ipad) => {
  env.ipad = ipad;
  study();
  const host = render();
  const head = host.querySelector(".chead");
  if (!head) throw new Error("找不到 head");
  expect(!!head.querySelector(".r1 .study-setup-trigger")).toBe(ipad);
  expect(head.querySelector(".study-setup-trigger")?.textContent).toContain("数学");
  expect(head.querySelector(".r1")?.textContent).toContain("结算");
  expect(head.querySelector(".r1 .ctx-ring")).toBeTruthy();
  expect(head.querySelector(".r1 .side-toggle.hbtn")?.textContent).toBe("计划图");
  expect(head.textContent?.includes("整理到笔记")).toBe(!ipad);
  expect(head.textContent?.includes("主模型")).toBe(!ipad);
  expect(head.querySelector(".study-line .study-timer")?.textContent).toBe("9:08 / 1 小时 10 分");
  const btn = head.querySelector(".study-line button.study-progress");
  if (!btn) throw new Error("找不到 btn");
  expect(btn.getAttribute("title")).toBe("讲解，阶段1，第 2 / 3 单元，其中 1 个需巩固");
  expect(btn.getAttribute("aria-label")).toBe(
    "讲解，阶段1，第 2 / 3 单元，其中 1 个需巩固，查看学习路线",
  );
  expect(btn.querySelectorAll('.unit-scale[aria-hidden="true"] i')).toHaveLength(3);
  expect(btn.querySelectorAll(".done")).toHaveLength(1);
  expect(btn.querySelector(".cur")).toBeTruthy();
  expect(head.textContent).not.toContain("个点");
});

it("插卷空心格，单单元无刻度，无目的地不做按钮，存档无进度行", () => {
  const { a, conv, card, progress } = study();
  const paused = {
    ...a,
    paused: { phase: "teach" as const, setup: { version: 2 as const }, timer: null },
  };
  card.state = { arrangement: paused };
  expect(render().querySelectorAll(".unit-scale .hold")).toHaveLength(1);
  a.levels.solid.now = ["u1"];
  card.state = { arrangement: a };
  progress.done.length = 0;
  conv.widgets.delete("route");
  const host = render();
  expect(host.querySelector("span.study-progress .sr")?.textContent).toBe("讲解，阶段1");
  expect(host.querySelector(".unit-scale,.unit-number,button.study-progress")).toBeNull();
  conv.readOnly = true;
  const archive = render();
  expect(archive.textContent).toContain("LearnHarness 存档 · 只读");
  expect(archive.querySelector(".study-line")).toBeNull();
});

it("测底打开路线，弱项不打勾，重复点只计一次，分支、总数和点数一致", () => {
  const { conv } = study();
  conv.phase = "diagnose";
  const host = render();
  const btn = host.querySelector("button.study-progress");
  if (!btn) throw new Error("找不到 btn");
  expect(btn.getAttribute("aria-label")).toBe("测底，第 5 题 · 约 8 题，查看学习路线");
  expect(btn.querySelector(".unit-scale")).toBeNull();
  const route = host.querySelector("#pane-route");
  if (!route) throw new Error("找不到 route");
  expect(route.querySelector(".rt-bar")?.getAttribute("aria-label")).toBe(
    "共 4 个点，已会 1，这次 2，以后 1",
  );
  expect(route.textContent).toContain("这次 1 / 3 个点");
  expect(route.querySelector(".rt-leaf small")?.textContent).toBe("1 / 4");
  expect(route.querySelectorAll(".rt-point.known")).toHaveLength(1);
  expect(route.querySelector(".rt-point.known")?.textContent).toBe("✓点B");
  expect(route.querySelector(".rt-point.weak")?.textContent).toBe("✗点A");
  expect(route.querySelector(".rt-point.weak button")?.getAttribute("aria-label")).toContain(
    "需巩固",
  );
});

it("点进度优先打开计划图，无图打开路线", () => {
  const { scope } = study();
  const host = document.createElement("div");
  const root = createRoot(host);
  const openSide = vi.fn();
  for (const plan of [
    null,
    {
      id: "p",
      title: "计划",
      nodes: [
        {
          id: "n",
          label: "单元",
          status: "doing" as const,
          pointIds: [],
          after: [],
          detail: null,
          messageId: null,
        },
      ],
    },
  ]) {
    const progress = sessionProgress({ phase: "teach", scope, plan });
    if (!progress) throw new Error();
    flushSync(() => root.render(<ProgressLine progress={progress} openSide={openSide} />));
    host.querySelector("button")?.click();
    expect(openSide).toHaveBeenLastCalledWith(plan ? "plan" : "route");
  }
  root.unmount();
});

it("收起时只在断开时提醒，能重新连接，展开仍显示已连上电脑", () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  flushSync(() => root.render(<IpadStatus compact />));
  expect(host.childElementCount).toBe(0);
  env.connected = false;
  flushSync(() => root.render(<IpadStatus compact />));
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("没连上电脑");
  expect(host.querySelector("button")?.textContent).toBe("重新连接");
  host.querySelector("button")?.click();
  expect(env.reconnect).toHaveBeenCalledOnce();
  env.connected = true;
  flushSync(() => root.render(<IpadStatus compact />));
  expect(host.childElementCount).toBe(0);
  flushSync(() => root.render(<IpadStatus />));
  expect(host.textContent).toBe("已连上电脑");
  root.unmount();
});
