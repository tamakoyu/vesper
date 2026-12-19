import type { UnfinishedRoute } from "@vesper/agent";
import { STUDY_MODES, type StudySetup } from "@vesper/core";
import {
  Children,
  type ComponentProps,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import type { Conversation } from "./conversation.ts";
import { ReturnIcon } from "./icons.tsx";
import { NewStudyEntry } from "./pages/new-study-entry.tsx";
import { Composer, useStickToBottom } from "./pages/timeline.tsx";

const hooks = vi.hoisted(() => ({
  cursor: 0,
  state: [] as unknown[],
  effects: [] as (() => void)[],
}));

// 只用 Node 跑组件事件，不需要浏览器或监听端口。每次操作后用同一份状态重新渲染。
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useState: (initial: unknown) => {
    const index = hooks.cursor++;
    if (index === hooks.state.length) hooks.state.push(initial);
    return [
      hooks.state[index],
      (next: unknown) => {
        hooks.state[index] = next;
      },
    ];
  },
  useLayoutEffect: (effect: () => void) => hooks.effects.push(effect),
  useEffect: (effect: () => void) => hooks.effects.push(effect),
}));

vi.mock("./api.ts", () => ({ isLanClient: false, socket: { on: vi.fn(), onConnection: vi.fn() } }));
vi.mock("./settings-dialog.tsx", () => ({ openSettings: vi.fn() }));
vi.mock("./queries.ts", () => ({
  useRecentStudySetup: () => recent,
  useUnfinishedRoutes: () => ({ data: routes }),
}));
vi.mock("./start-session.ts", () => ({ takeStart: () => takeStart() }));

const previousSetup: StudySetup = { kind: "topic", depth: "deep", minutes: 120 };
const recent = { data: { setup: previousSetup }, isFetching: false, refetch: vi.fn() };
const takeStart = vi.fn<() => import("./start-session.ts").Opening | null>();
const routes: UnfinishedRoute[] = ["变上限积分", "二叉树的遍历", "进程管理", "数据链路层"].map(
  (topic, i) => ({
    topic,
    title: i ? topic : "变上限积分复习",
    subject: "数学",
    kind: "chapter-review",
    depth: "solid",
    known: 4,
    total: 9,
    remainingMinutes: 60,
    sessionId: `route-${i}`,
    at: 4 - i,
  }),
);

type Props = {
  children?: ReactNode;
  onClick?: () => void;
  "aria-pressed"?: boolean;
};

function elements(tree: ReactNode): ReactElement<Props>[] {
  return Children.toArray(tree).flatMap((node) => {
    if (!isValidElement<Props>(node)) return [];
    // 设置行和设置项是无状态组件，可以展开真实 JSX 后点击其中的按钮。
    const children =
      typeof node.type === "function" && node.type !== Composer
        ? (node.type as (props: Props) => ReactNode)(node.props)
        : node.props.children;
    return [node, ...elements(children)];
  });
}

function composer(tree: ReactNode) {
  const node = elements(tree).find((node) => node.type === Composer);
  if (!node) throw new Error("找不到开场输入框");
  return (node as unknown as ReactElement<ComponentProps<typeof Composer>>).props;
}

function expectReturnButton(html: string, enabled: boolean) {
  const className = enabled ? "ret on" : "ret";
  const disabled = enabled ? "" : ' disabled=""';
  const icon = renderToStaticMarkup(<ReturnIcon />);
  expect(html).toContain(
    `<button class="${className}" type="button"${disabled} aria-label="发送（回车）" title="发送（回车）">${icon}</button>`,
  );
}

function entry() {
  let draft = "";
  const send = vi.fn(() => true);
  const onSend = vi.fn();
  const onContinue = vi.fn();

  function render() {
    hooks.cursor = 0;
    hooks.effects = [];
    return NewStudyEntry({
      conv: { send, busy: false } as unknown as Conversation,
      draft,
      setDraft: (text) => {
        draft = text;
      },
      onSend,
      onContinue,
      attach: { items: [], uploading: false, add: vi.fn(), remove: vi.fn() },
      scroll: { ref: { current: null }, onScroll: vi.fn() },
      children: null,
    });
  }

  function option(name: string) {
    const button = elements(render()).find((node) => {
      if (node.type !== "button") return false;
      const label = renderToStaticMarkup(node.props.children);
      return (
        label === name || label.startsWith(`${name}<small>`) || label.startsWith(`<b>${name}</b>`)
      );
    });
    if (!button) throw new Error(`找不到选项 ${name}`);
    return button.props;
  }

  return { render, option, send, onSend, onContinue };
}

beforeEach(() => {
  hooks.state = [];
  recent.data.setup = previousSetup;
  recent.isFetching = false;
  recent.refetch.mockReset();
  takeStart.mockReset();
});

it("选择未完成专题，仅显示学习情况，原路线仍带程度和科目", async () => {
  const ui = entry();
  const startHtml = renderToStaticMarkup(ui.render());
  const fields = ["学习内容", "学习情况"];
  expect(startHtml).not.toContain("学到什么程度");
  expect(startHtml).not.toContain("这次多久");
  const positions = fields.map((field) => startHtml.indexOf(`>${field}<`));
  expect(positions.every((at, index) => at > (positions[index - 1] ?? -1))).toBe(true);
  expect(startHtml).not.toContain(">这次想学什么<");
  expect(
    startHtml.indexOf('<textarea rows="1" placeholder="" aria-label="这次想学什么"'),
  ).toBeGreaterThan(positions.at(-1) ?? -1);
  expect(startHtml).toContain("已会 4 / 9 · 还要约 1 小时");
  expect(startHtml).not.toContain("数据链路层");

  ui.option("变上限积分复习").onClick?.();
  expect(ui.option("变上限积分复习")["aria-pressed"]).toBe(true);
  const resumed = renderToStaticMarkup(ui.render());
  expect(resumed).toContain(">接着学变上限积分</textarea>");
  expectReturnButton(resumed, true);
  expect(ui.option("复习查漏")["aria-pressed"]).toBe(true);
  await composer(ui.render()).onSend();
  expect(ui.onSend).toHaveBeenCalledExactlyOnceWith(
    "接着学变上限积分",
    { kind: "chapter-review", depth: "solid" },
    "数学",
  );
});

it.each([
  { name: "从头开始", text: "学习泰勒公式", kind: undefined, subject: undefined },
  {
    name: "变上限积分复习",
    text: "接着学变上限积分，先复习求导",
    kind: "chapter-review",
    subject: "数学",
  },
])("再次选择$name，保留编辑的开场白和情况", async ({ name, text, subject }) => {
  const ui = entry();
  if (!ui.option(name)["aria-pressed"]) ui.option(name).onClick?.();
  composer(ui.render()).setDraft(text);
  ui.option("专项练习").onClick?.();

  ui.option(name).onClick?.();

  expect(ui.option(name)["aria-pressed"]).toBe(true);
  expect(ui.option("专项练习")["aria-pressed"]).toBe(true);
  expect(composer(ui.render()).draft).toBe(text);
  await composer(ui.render()).onSend();
  const setup = { version: 2, mode: "practice" };
  expect(ui.onSend).toHaveBeenCalledExactlyOnceWith(text, setup, subject);
});

it("从续学切回从头开始，不带最近的程度和时长，类型和科目重新判断", async () => {
  recent.data.setup = { ...previousSetup, minutes: null };
  const ui = entry();
  ui.option("变上限积分复习").onClick?.();
  ui.option("从零学习").onClick?.();
  ui.option("从头开始").onClick?.();
  expect(ui.option("从头开始")["aria-pressed"]).toBe(true);
  const freshTree = ui.render();
  const fresh = composer(freshTree);
  expect(fresh.draft).toBe("");
  expectReturnButton(renderToStaticMarkup(freshTree), false);
  expect(ui.option("智能判断")["aria-pressed"]).toBe(true);
  fresh.setDraft("学习泰勒公式");
  await composer(ui.render()).onSend();
  expect(ui.onSend).toHaveBeenCalledExactlyOnceWith("学习泰勒公式", { version: 2 }, undefined);
});

it("今日任务的开场白不等待最近设置，自动发送一次", () => {
  recent.isFetching = true;
  takeStart.mockReturnValueOnce({ text: "复习定积分", mode: "refresh" });
  const ui = entry();
  const flush = () => {
    ui.render();
    for (const effect of hooks.effects) effect();
  };
  flush();
  flush();
  expect(ui.send).toHaveBeenCalledTimes(1);
  recent.isFetching = false;
  flush();
  flush();
  expect(ui.send).toHaveBeenCalledExactlyOnceWith("复习定积分", undefined, [], [], {
    version: 2,
    mode: "refresh",
  });
});

it("最近设置尚未读完时手动开始，不继承程度和时长", async () => {
  recent.isFetching = true;
  recent.refetch.mockResolvedValueOnce({
    data: { setup: { kind: "chapter-study", depth: "intro", minutes: 60 } },
  });
  const ui = entry();
  composer(ui.render()).setDraft("了解拉格朗日中值定理");
  await composer(ui.render()).onSend();
  expect(ui.onSend).toHaveBeenCalledExactlyOnceWith(
    "了解拉格朗日中值定理",
    { version: 2 },
    undefined,
  );
});

it.each(Object.entries(STUDY_MODES))("只带所选学习情况 %s", async (mode, label) => {
  const ui = entry();
  ui.option(label).onClick?.();
  composer(ui.render()).setDraft("数学一");
  await composer(ui.render()).onSend();
  expect(ui.onSend).toHaveBeenCalledExactlyOnceWith("数学一", { version: 2, mode }, undefined);
  expect(recent.refetch).not.toHaveBeenCalled();
});
it("没有续学内容时隐藏整行", () => {
  const saved = routes.splice(0);
  try {
    expect(renderToStaticMarkup(entry().render())).not.toContain("从头开始");
  } finally {
    routes.push(...saved);
  }
});
it("续学走原安排和单元，不发新消息", async () => {
  const route = routes[0];
  if (!route) throw new Error();
  route.continuation = {
    mode: "learn",
    sessionId: route.sessionId,
    arrangementId: "a",
    unitId: "u",
    version: 3,
    depth: "solid",
    remainingMinutes: 27,
    units: [],
    weak: [],
    completed: [],
    independent: [],
    widgetId: "q",
    pendingGrade: false,
  };
  try {
    const ui = entry();
    ui.option(route.title).onClick?.();
    expect(ui.option("从零学习")["aria-pressed"]).toBe(true);
    await composer(ui.render()).onSend();
    expect(ui.onContinue).toHaveBeenCalledExactlyOnceWith(route.continuation);
    expect(ui.onSend).not.toHaveBeenCalled();
  } finally {
    delete route.continuation;
  }
});

function Scroll({ conv, root }: { conv: Conversation; root: HTMLDivElement }) {
  const scroll = useStickToBottom(conv);
  scroll.ref.current = root;
  return null;
}
it("同一回合出批改表和安排卡，首次停在表顶，后续更新不滚回底部", () => {
  const table = { scrollIntoView: vi.fn() };
  const root = { scrollTop: 0, scrollHeight: 2000, querySelector: () => table };
  const conv = {
    items: [
      { k: "widget", widgetId: "g" },
      { k: "widget", widgetId: "a" },
    ],
    widgets: new Map([
      ["g", { id: "g", kind: "grading", payload: { paper: { arranged: true } } }],
      [
        "a",
        {
          id: "a",
          kind: "arrangement",
          state: { arrangement: { id: "a", gradingId: "g", confirmed: false } },
        },
      ],
    ]),
  } as unknown as Conversation;
  hooks.effects = [];
  renderToStaticMarkup(<Scroll conv={conv} root={root as unknown as HTMLDivElement} />);
  for (const effect of hooks.effects) effect();
  expect(table.scrollIntoView).toHaveBeenCalledWith({ block: "start" });
  for (const effect of hooks.effects) effect();
  expect(table.scrollIntoView).toHaveBeenCalledTimes(1);
  expect(root.scrollTop).toBe(0);
});
