import { Children, isValidElement, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { toast } from "../motion.tsx";
import { Words } from "./review.tsx";
import { type Effort, EffortSubject, Target } from "./today-effort.tsx";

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
  onKeyDown?: (event: ReturnType<typeof key>) => void;
  onBlur?: () => void;
  onChange?: (e: { target: { value: string } }) => void;
  ref?: (el: { focus: () => void }) => void;
};
function key(k: string, composing = false) {
  return { key: k, nativeEvent: { isComposing: composing }, preventDefault: vi.fn() };
}
function controls(render: () => ReactNode, tag: string) {
  hooks.i = 0;
  const result: Props[] = [];
  function visit(node: ReactNode) {
    Children.forEach(node, (child) => {
      if (!isValidElement<Props>(child)) return;
      if (child.type === tag) result.push(child.props);
      else visit(child.props.children);
    });
  }
  visit(render());
  return result;
}
const targets = { 数学: 90, "408": 60, 英语: 30 };

function editTarget(subject = "数学") {
  vi.stubGlobal("requestAnimationFrame", vi.fn());
  const render = () => Target({ subject, targets });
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
  hooks.request.mockResolvedValueOnce({ targets });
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
    expect(hooks.request).toHaveBeenNthCalledWith(2, "/api/effort/targets", {
      method: "PUT",
      body: { ...targets, 数学: 65 },
    });
  }
});

it.each([
  ["88", "ArrowUp", "93"],
  ["88", "ArrowDown", "83"],
  ["2", "ArrowDown", "0"],
  ["1438", "ArrowUp", "1440"],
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

it.each(["", "-1", "90.5", "1441", "90"])("无效或未改动的目标「%s」不发请求", (value) => {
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
  const current = { ...targets, 英语: 45 };
  let finish!: () => void;
  const writing = new Promise<void>((resolve) => {
    finish = resolve;
  });
  hooks.request
    .mockResolvedValueOnce({ targets: current })
    .mockReturnValueOnce(writing)
    .mockResolvedValueOnce({ targets: { ...current, 数学: 100 } });
  first.input()?.onBlur?.();
  hooks.slots = [];
  const next = editTarget("408");
  next.change("75");
  next.input()?.onBlur?.();
  await vi.waitFor(() => expect(hooks.request).toHaveBeenCalledTimes(2));
  expect(hooks.request).toHaveBeenNthCalledWith(2, "/api/effort/targets", {
    method: "PUT",
    body: { ...current, 数学: 100 },
  });
  finish();
  await next.saved();
  expect(hooks.request).toHaveBeenCalledTimes(4);
  expect(hooks.request).toHaveBeenNthCalledWith(4, "/api/effort/targets", {
    method: "PUT",
    body: { ...current, 数学: 100, "408": 75 },
  });
});

it("同科目标已被修改时拒绝覆盖", async () => {
  hooks.request.mockResolvedValueOnce({ targets: { ...targets, 数学: 85 } });
  const edit = editTarget();
  edit.change("100");
  edit.input()?.onBlur?.();
  await edit.saved();
  expect(hooks.request).toHaveBeenCalledExactlyOnceWith("/api/effort/today");
  expect(toast).toHaveBeenCalledWith("目标已变动，请重新设置");
});

it("保存失败保留原值，允许重试，下一次按键仍能保存", async () => {
  hooks.request
    .mockResolvedValueOnce({ targets })
    .mockRejectedValueOnce(new Error("写入失败"))
    .mockResolvedValueOnce({ targets });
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
  expect(hooks.request).toHaveBeenLastCalledWith("/api/effort/targets", {
    method: "PUT",
    body: { ...targets, 数学: 95 },
  });
});

it("计时、学完、两个出口选项均可操作，Esc 退回走表，切换计时记录不沿用选择", () => {
  const data: Effort = {
    date: "2026-12-15",
    minimum: false,
    keys: [],
    serverTime: 0,
    targets,
    subjects: {},
    running: null,
    pending: [],
  };
  const timer = vi.fn();
  const render = () => EffortSubject({ data, subject: "数学", busy: "", timer, received: 0 });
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
