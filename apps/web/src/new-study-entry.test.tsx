import type { UnfinishedRoute } from "@vesper/agent";
import type { StudySetup } from "@vesper/core";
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
import { Composer } from "./pages/timeline.tsx";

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
const takeStart = vi.fn<() => string | null>();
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

  return { render, option, send, onSend };
}

beforeEach(() => {
  hooks.state = [];
  recent.data.setup = previousSetup;
  recent.isFetching = false;
  recent.refetch.mockReset();
  takeStart.mockReset();
});

it("选择未完成专题，带出类型和程度，可改时间并带科目发送首条消息", async () => {
  const ui = entry();
  const startHtml = renderToStaticMarkup(ui.render());
  const fields = ["学习内容", "学什么", "学到什么程度", "这次多久"];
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
  expect(resumed).toMatch(
    /<legend[^>]*>这次多久<\/legend><div[^>]*><button[^>]*aria-pressed="true">智能判断/,
  );
  ui.option("30 分钟").onClick?.();
  await composer(ui.render()).onSend();
  expect(ui.onSend).toHaveBeenCalledExactlyOnceWith(
    "接着学变上限积分",
    { kind: "chapter-review", depth: "solid", minutes: 30 },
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
])("再次选择$name，保留编辑的开场白、程度和时长", async ({ name, text, kind, subject }) => {
  const ui = entry();
  if (!ui.option(name)["aria-pressed"]) ui.option(name).onClick?.();
  composer(ui.render()).setDraft(text);
  ui.option("入门").onClick?.();
  ui.option("30 分钟").onClick?.();

  ui.option(name).onClick?.();

  expect(ui.option(name)["aria-pressed"]).toBe(true);
  expect(ui.option("入门")["aria-pressed"]).toBe(true);
  expect(ui.option("30 分钟")["aria-pressed"]).toBe(true);
  expect(composer(ui.render()).draft).toBe(text);
  await composer(ui.render()).onSend();
  const setup = { depth: "intro", minutes: 30, ...(kind ? { kind } : {}) };
  expect(ui.onSend).toHaveBeenCalledExactlyOnceWith(text, setup, subject);
});

it("从续学切回从头开始，恢复最近的程度和不限时长，类型和科目重新判断", async () => {
  recent.data.setup = { ...previousSetup, minutes: null };
  const ui = entry();
  ui.option("变上限积分复习").onClick?.();
  ui.option("30 分钟").onClick?.();
  ui.option("从头开始").onClick?.();
  expect(ui.option("从头开始")["aria-pressed"]).toBe(true);
  const freshTree = ui.render();
  const fresh = composer(freshTree);
  expect(fresh.draft).toBe("");
  expectReturnButton(renderToStaticMarkup(freshTree), false);
  expect(ui.option("深入")["aria-pressed"]).toBe(true);
  expect(ui.option("不限")["aria-pressed"]).toBe(true);
  fresh.setDraft("学习泰勒公式");
  await composer(ui.render()).onSend();
  expect(ui.onSend).toHaveBeenCalledExactlyOnceWith(
    "学习泰勒公式",
    { depth: "deep", minutes: null },
    undefined,
  );
});

it("今日任务的开场白等待最近设置，自动发送一次", () => {
  recent.isFetching = true;
  takeStart.mockReturnValueOnce("复习定积分");
  const ui = entry();
  const flush = () => {
    ui.render();
    for (const effect of hooks.effects) effect();
  };
  flush();
  flush();
  expect(ui.send).not.toHaveBeenCalled();
  recent.isFetching = false;
  flush();
  flush();
  expect(ui.send).toHaveBeenCalledExactlyOnceWith("复习定积分", undefined, [], [], {
    depth: "deep",
    minutes: 120,
  });
});

it("最近设置尚未读完时手动开始，只带回程度和时长", async () => {
  recent.isFetching = true;
  recent.refetch.mockResolvedValueOnce({
    data: { setup: { kind: "chapter-study", depth: "intro", minutes: 60 } },
  });
  const ui = entry();
  composer(ui.render()).setDraft("了解拉格朗日中值定理");
  await composer(ui.render()).onSend();
  expect(ui.onSend).toHaveBeenCalledExactlyOnceWith(
    "了解拉格朗日中值定理",
    { depth: "intro", minutes: 60 },
    undefined,
  );
});
