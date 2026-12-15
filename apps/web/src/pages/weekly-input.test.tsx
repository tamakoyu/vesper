import { Children, isValidElement, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { toast } from "../motion.tsx";
import { Words } from "./review.tsx";
import { type Effort, EffortSubject, Target, TimeEditor } from "./today-effort.tsx";

// 和新会话入口的事件测试相同，在 Node 里保留两次渲染之间的控件状态和引用。
const hooks = vi.hoisted(() => ({ i: 0, slots: [] as unknown[], request: vi.fn() }));
vi.mock("react", async (original) => {
  function state(start: unknown) {
    const i = hooks.i++;
    if (i === hooks.slots.length) hooks.slots.push(typeof start === "function" ? start() : start);
    return [
      hooks.slots[i],
      (v: unknown) => {
        hooks.slots[i] = typeof v === "function" ? v(hooks.slots[i]) : v;
      },
    ];
  }
  return {
    ...(await original<typeof import("react")>()),
    useState: state,
    useRef: (initial: unknown) => state({ current: initial })[0],
    useEffect: vi.fn(),
  };
});
vi.mock("../api.ts", () => ({ isLanClient: false, api: hooks.request }));
vi.mock("../queries.ts", () => ({
  queryClient: { cancelQueries: vi.fn(), invalidateQueries: vi.fn(), setQueryData: vi.fn() },
}));
vi.mock("../motion.tsx", () => ({ toast: vi.fn() }));
vi.mock("./practice.tsx", () => ({ KickoffButton: vi.fn() }));
afterEach(() => {
  hooks.slots = [];
  hooks.request.mockReset();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});
type Props = {
  children?: ReactNode;
  value?: string;
  "aria-disabled"?: boolean;
  disabled?: boolean;
  onClick?: () => void;
  onSubmit?: (e: { preventDefault: () => void }) => void;
  "aria-label"?: string;
  role?: string;
  onKeyDown?: (event: ReturnType<typeof key>) => void;
  onBlur?: () => void;
  onChange?: (e: { target: { value: string } }) => void;
  ref?: (el: { focus: () => void }) => void;
};
function key(k: string, composing = false) {
  return {
    key: k,
    nativeEvent: { isComposing: composing },
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  };
}
function controls(render: () => ReactNode, tag: string) {
  hooks.i = 0;
  const result: Props[] = [];
  function visit(node: ReactNode) {
    Children.forEach(node, (child) => {
      if (!isValidElement<Props>(child)) return;
      if (tag === "alert" ? child.props.role === tag : child.type === tag) result.push(child.props);
      else visit(child.props.children);
    });
  }
  visit(render());
  return result;
}
const items = [
  { name: "数学", minutes: 90 },
  { name: "408", minutes: 60 },
  { name: "英语", minutes: 30 },
];
function dataOf(settings = items): Effort {
  return {
    date: "2026-12-15",
    minimum: false,
    keys: [],
    serverTime: 0,
    running: null,
    pending: [],
    items: settings.map((i) => ({ ...i, verified: 0, unverified: 0 })),
  };
}
function update(subject: string, minutes: number, current = items) {
  return current.map((item) => (item.name === subject ? { ...item, minutes } : item));
}

function editTarget(subject = "数学") {
  vi.stubGlobal("requestAnimationFrame", vi.fn());
  const render = () =>
    Target({ subject, target: items.find((i) => i.name === subject)?.minutes ?? 0 });
  const button = () => controls(render, "button")[0];
  const input = () => controls(render, "input")[0];
  button()?.onClick?.();
  expect(input()).toBeDefined();
  return {
    button,
    input,
    change: (value: string) => input()?.onChange?.({ target: { value } }),
    saved: () => vi.waitFor(() => expect(button()?.["aria-disabled"]).toBe(false)),
  };
}

it.each(["Enter", "Escape", "blur"])("分钟编辑 %s 后即使触发失焦也只处理一次", async (action) => {
  hooks.request.mockResolvedValueOnce({ items });
  const edit = editTarget();
  edit.change("65");
  const input = edit.input();
  if (action !== "blur") input?.onKeyDown?.(key(action));
  input?.onBlur?.();
  expect(edit.button()).toBeDefined();
  await edit.saved();
  if (action === "Escape") expect(hooks.request).not.toHaveBeenCalled();
  else {
    expect(hooks.request).toHaveBeenCalledTimes(2);
    expect(hooks.request).toHaveBeenNthCalledWith(1, "/api/effort/today");
    expect(hooks.request).toHaveBeenNthCalledWith(2, "/api/effort/items", {
      method: "PUT",
      body: { items: update("数学", 65), expected: items },
    });
  }
});

it.each([
  ["88", "ArrowUp", "93"],
  ["88", "ArrowDown", "83"],
  ["2", "ArrowDown", "0"],
  ["598", "ArrowUp", "600"],
])("从 %s 按 %s 变成 %s，拦下默认步长，退出前不写入", (start, arrow, result) => {
  const edit = editTarget();
  edit.change(start);
  const event = key(arrow);
  edit.input()?.onKeyDown?.(event);
  expect(event.preventDefault).toHaveBeenCalledOnce();
  expect(edit.input()?.value).toBe(result);
  edit.input()?.onKeyDown?.(key("Enter", true));
  expect(edit.input()?.value).toBe(result);
  expect(hooks.request).not.toHaveBeenCalled();
});

it.each(["", "-1", "90.5", "601", "1441", "90"])("无效或未改动的目标「%s」不发请求", (value) => {
  const edit = editTarget();
  edit.change(value);
  edit.input()?.onBlur?.();
  expect(edit.button()?.["aria-disabled"]).toBe(false);
  expect(hooks.request).not.toHaveBeenCalled();
  expect(toast).toHaveBeenCalledTimes(value === "90" ? 0 : 1);
});

it("连续改两科，第二次等第一次写完再读，保留另一科的外部修改", async () => {
  const first = editTarget();
  first.change("100");
  const current = update("英语", 45);
  const saved = update("数学", 100, current);
  let finish!: () => void;
  const writing = new Promise<void>((resolve) => {
    finish = resolve;
  });
  hooks.request
    .mockResolvedValueOnce({ items: current })
    .mockReturnValueOnce(writing)
    .mockResolvedValueOnce({ items: saved });
  first.input()?.onBlur?.();
  hooks.slots = [];
  const next = editTarget("408");
  next.change("75");
  next.input()?.onBlur?.();
  await vi.waitFor(() => expect(hooks.request).toHaveBeenCalledTimes(2));
  expect(hooks.request).toHaveBeenNthCalledWith(2, "/api/effort/items", {
    method: "PUT",
    body: { items: saved, expected: current },
  });
  finish();
  await next.saved();
  expect(hooks.request).toHaveBeenCalledTimes(4);
  expect(hooks.request).toHaveBeenNthCalledWith(4, "/api/effort/items", {
    method: "PUT",
    body: { items: update("408", 75, saved), expected: saved },
  });
});

it("同科目标已被修改时拒绝覆盖", async () => {
  hooks.request.mockResolvedValueOnce({ items: update("数学", 85) });
  const edit = editTarget();
  edit.change("100");
  edit.input()?.onBlur?.();
  await edit.saved();
  expect(hooks.request).toHaveBeenCalledExactlyOnceWith("/api/effort/today");
  expect(toast).toHaveBeenCalledWith("目标已变动，请重新设置");
});

it("保存失败保留原值，允许重试，下一次按键仍能保存", async () => {
  hooks.request
    .mockResolvedValueOnce({ items })
    .mockRejectedValueOnce(new Error("写入失败"))
    .mockResolvedValueOnce({ items });
  const edit = editTarget();
  edit.change("100");
  edit.input()?.onBlur?.();
  await edit.saved();
  expect(toast).toHaveBeenCalledWith("写入失败");
  edit.button()?.onClick?.();
  expect(edit.input()?.value).toBe("90");
  edit.input()?.onKeyDown?.(key("ArrowUp"));
  edit.input()?.onKeyDown?.(key("Enter"));
  await edit.saved();
  expect(hooks.request).toHaveBeenLastCalledWith("/api/effort/items", {
    method: "PUT",
    body: { items: update("数学", 95), expected: items },
  });
});

it("计时、学完、两个出口选项均可操作，Esc 退回走表，切换计时记录不沿用选择", () => {
  const data = dataOf();
  const timer = vi.fn();
  const item = data.items[0];
  if (!item) throw new Error("缺少数学项目");
  const render = () => EffortSubject({ data, item, busy: "", timer, received: 0 });
  const buttons = () => controls(render, "button");
  expect(buttons()[0]?.children).toBe("开始计时");
  buttons()[0]?.onClick?.();
  expect(timer).toHaveBeenCalledExactlyOnceWith("数学");
  data.running = { id: "1", subject: "英语", startedAt: 0 };
  expect(buttons()[0]?.disabled).toBe(true);
  data.running.subject = "数学";
  expect(buttons()[0]?.children).toBe("学完了");
  buttons()[0]?.onClick?.();
  expect(buttons().map((b) => b.children)).toEqual(["做 2 道出口题", "先不测"]);
  buttons()[1]?.onKeyDown?.(key("Escape"));
  expect(buttons().map((b) => b.children)).toEqual(["学完了"]);
  expect(timer).toHaveBeenCalledOnce();
  buttons()[0]?.onClick?.();
  buttons()[0]?.onClick?.();
  expect(timer).toHaveBeenLastCalledWith("数学", true);
  buttons()[1]?.onClick?.();
  expect(timer).toHaveBeenLastCalledWith("数学", false);
  data.running.id = "2";
  expect(buttons().map((b) => b.children)).toEqual(["学完了"]);
});

it("中文输入法确认不跳词，普通回车跳下一项，最后回车带整份答案提交", async () => {
  const words = Array.from({ length: 20 }, (_, i) => ({ word: `word${i}`, meaning: "" }));
  const props = {
    quiz: { words, graded: false },
    week: "2030-12-16",
    show: vi.fn(),
    done: vi.fn(),
  };
  const render = () => Words(props);
  controls(render, "input")[0]?.onChange?.({ target: { value: "中文" } });
  const inputs = controls(render, "input");
  const focus = vi.fn();
  inputs[1]?.ref?.({ focus });
  inputs[0]?.onKeyDown?.(key("Enter", true));
  expect(focus).not.toHaveBeenCalled();
  inputs[0]?.onKeyDown?.(key("Enter"));
  expect(focus).toHaveBeenCalledOnce();
  expect(hooks.request).not.toHaveBeenCalled();
  hooks.request.mockResolvedValue({ words, graded: true });
  inputs[19]?.onKeyDown?.(key("Enter"));
  expect(hooks.request).toHaveBeenCalledWith("/api/weekly/2030-12-16/words", {
    method: "POST",
    body: [{ word: "word0", meaning: "中文" }, ...words.slice(1)],
  });
  expect(props.show).toHaveBeenCalledOnce();
});

function editor(data = dataOf()) {
  const done = vi.fn();
  const render = () => TimeEditor({ data, done });
  const inputs = () => controls(render, "input");
  const buttons = () => controls(render, "button");
  const form = () => controls(render, "form")[0];
  const error = () => controls(render, "alert")[0]?.children;
  const change = (index: number, value: string) =>
    inputs()[index]?.onChange?.({ target: { value } });
  const submit = () => form()?.onSubmit?.({ preventDefault: vi.fn() });
  return { data, done, inputs, buttons, form, error, change, submit };
}

it("添加后聚焦新行名字，删除中间项，Esc 整组保存并丢掉空名行", async () => {
  const e = editor();
  e.buttons().at(-1)?.onClick?.();
  const focus = vi.fn();
  e.inputs()[6]?.ref?.({ focus });
  expect(focus).toHaveBeenCalledOnce();
  e.change(6, " 专业课 ");
  e.change(7, "42");
  e.inputs()[7]?.onKeyDown?.(key("ArrowDown"));
  e.change(0, "政治");
  e.buttons()[2]?.onClick?.();
  e.buttons().at(-1)?.onClick?.();
  e.change(6, "  ");
  e.change(7, "700");
  e.form()?.onKeyDown?.(key("Escape", true));
  expect(hooks.request).not.toHaveBeenCalled();
  e.form()?.onKeyDown?.(key("Escape"));
  await vi.waitFor(() => expect(e.done).toHaveBeenCalledOnce());
  expect(hooks.request).toHaveBeenCalledExactlyOnceWith("/api/effort/items", {
    method: "PUT",
    body: {
      expected: items,
      items: [{ name: "政治", minutes: 90 }, items[2], { name: "专业课", minutes: 37 }],
    },
  });
});

it("完成时保留不合规的草稿并标明错误，修正后整组保存，失败仍能重试", async () => {
  const e = editor();
  for (const [index, value, reason] of [
    [2, " 数学 ", "名字重复"],
    [2, "一二三四五六七八九", "最多 8"],
    [2, "专业课", ""],
    [3, "601", "0–600"],
    [3, "", "0–600"],
    [3, "1.5", "0–600"],
  ] as const) {
    e.change(index, value);
    if (!reason) continue;
    e.submit();
    expect(e.error()).toContain(reason);
    expect(e.inputs()[index]?.value).toBe(value);
    expect(hooks.request).not.toHaveBeenCalled();
    expect(e.done).not.toHaveBeenCalled();
  }
  e.change(3, "0");
  hooks.request.mockRejectedValueOnce(new Error("保存失败"));
  e.submit();
  await vi.waitFor(() => expect(e.error()).toBe("保存失败"));
  expect(e.inputs()[2]?.value).toBe("专业课");
  expect(e.inputs()[3]?.value).toBe("0");
  expect(e.done).not.toHaveBeenCalled();
  e.submit();
  e.submit();
  await vi.waitFor(() => expect(e.done).toHaveBeenCalledOnce());
  expect(hooks.request).toHaveBeenCalledTimes(2);
});

it("至多八项，至少保留一个非空名字，正在计时不可删除、改名或清空", () => {
  const e = editor();
  for (let i = 0; i < 5; i++) e.buttons().at(-1)?.onClick?.();
  expect(e.buttons().at(-1)?.disabled).toBe(true);
  expect(e.inputs()).toHaveLength(16);
  e.data.running = { id: "log", subject: "408", startedAt: 0 };
  e.buttons()[2]?.onClick?.();
  expect(e.error()).toContain("请先停止");
  expect(e.inputs()[2]?.value).toBe("408");
  for (const name of ["政治", ""]) {
    e.change(2, name);
    e.submit();
    expect(e.error()).toContain("请先停止");
  }
  e.data.running = null;
  e.change(0, "");
  e.change(4, " ");
  e.submit();
  expect(e.error()).toBe("至少保留一项");
  expect(hooks.request).not.toHaveBeenCalled();
});

it("外部更新后不覆盖新项目，单纯走表刷新不打断输入", () => {
  const e = editor();
  e.change(1, "75");
  e.data.serverTime++;
  expect(e.inputs()[1]?.value).toBe("75");
  e.data.items = dataOf(update("数学", 100)).items;
  e.submit();
  expect(e.error()).toContain("已变动");
  expect(e.inputs()[1]?.value).toBe("100");
  expect(hooks.request).not.toHaveBeenCalled();
  expect(e.done).not.toHaveBeenCalled();
});

it("自定义项目点学完了直接停表，不出现出口题选项", () => {
  const data = dataOf([{ name: "专业课", minutes: 60 }]);
  data.running = { id: "log", subject: "专业课", startedAt: 0 };
  const item = data.items[0];
  if (!item) throw new Error("缺少自定义项目");
  const timer = vi.fn();
  const render = () => EffortSubject({ data, item, timer, busy: "", received: 0 });
  controls(render, "button")[0]?.onClick?.();
  expect(timer).toHaveBeenCalledExactlyOnceWith("专业课", false);
  expect(controls(render, "button")).toHaveLength(1);
});
