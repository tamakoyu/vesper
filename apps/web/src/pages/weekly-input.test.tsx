import { Children, isValidElement, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { Words } from "./review.tsx";
import { Target } from "./today-effort.tsx";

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
  vi.unstubAllGlobals();
});
type Props = {
  children?: ReactNode;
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
it.each(["Enter", "Escape", "blur"])("分钟编辑 %s 后即使触发失焦也只处理一次", async (action) => {
  vi.stubGlobal("requestAnimationFrame", vi.fn());
  const targets = { 数学: 90, "408": 60, 英语: 30 };
  const render = () => Target({ subject: "数学", targets });
  controls(render, "button")[0]?.onClick?.();
  controls(render, "input")[0]?.onChange?.({ target: { value: "65" } });
  const input = controls(render, "input")[0];
  expect(input).toBeDefined();
  if (action !== "blur") input?.onKeyDown?.(key(action));
  input?.onBlur?.();
  expect(controls(render, "button")).toHaveLength(1);
  if (action === "Escape") expect(hooks.request).not.toHaveBeenCalled();
  else {
    expect(hooks.request).toHaveBeenCalledTimes(1);
    expect(hooks.request).toHaveBeenCalledWith("/api/effort/targets", {
      method: "PUT",
      body: { ...targets, 数学: 65 },
    });
  }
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
