import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { QuestionFix } from "./question-fix.tsx";

const hooks = vi.hoisted(() => ({
  cursor: 0,
  state: [] as unknown[],
  effects: [] as (() => () => void)[],
  toolbar: null as unknown,
}));

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useEffect: (effect: () => () => void) => hooks.effects.push(effect),
  useLayoutEffect: vi.fn(),
  useRef: (initial: unknown) => ({ current: initial ?? hooks.toolbar }),
  useState: () => {
    const index = hooks.cursor++;
    return [
      hooks.state[index],
      (value: unknown) => {
        hooks.state[index] = value;
      },
    ];
  },
}));
vi.mock("react-dom", () => ({ createPortal: (children: unknown) => children }));
vi.mock("./api.ts", () => ({ ApiError: Error }));
vi.mock("./data.ts", () => ({
  aiFixQuestion: vi.fn(),
  refreshQuestion: vi.fn(),
  undoTypo: vi.fn(),
}));
vi.mock("./question-selection.ts", () => ({ selectedQuestion: vi.fn(() => ({ id: "q" })) }));

class Field extends EventTarget {
  body = {};
  activeElement = this;
  closest = (selector: string) => (selector === "[data-typo-field]" ? this : null);
  createRange = vi.fn(() => ({ selectNodeContents: vi.fn() }));
}

let cleanup = () => {};
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function mount(open: boolean) {
  const field = new Field();
  const focus = vi.fn();
  const picked = open ? { id: "q", host: field } : null;
  hooks.cursor = 0;
  hooks.state = [picked, null];
  hooks.effects = [];
  hooks.toolbar = open ? { contains: () => false, querySelector: () => ({ focus }) } : null;
  vi.stubGlobal("document", field);
  vi.stubGlobal("Element", Field);
  const html = renderToStaticMarkup(QuestionFix());
  const disposers = hooks.effects.map((effect) => effect());
  cleanup = () => {
    for (const dispose of disposers) dispose();
  };

  function press(key: string, shiftKey = false) {
    const event = Object.assign(new Event("keydown", { cancelable: true }), { key, shiftKey });
    field.dispatchEvent(event);
    return event;
  }
  return { html, focus, press, picked, field };
}

it.each([false, true])("菜单打开时交给浏览器处理 Tab（Shift=%s）", (shift) => {
  const menu = mount(true);
  expect(menu.html).toContain('<button class="btn txt sm" type="button">纠错</button>');
  expect(menu.press("Tab", shift).defaultPrevented).toBe(false);
  expect(menu.focus).not.toHaveBeenCalled();
  expect(hooks.state[0]).toBe(menu.picked);
});

it("Shift+F10 不从当前字段选字或打开纠错菜单", () => {
  const menu = mount(false);
  expect(menu.press("F10", true).defaultPrevented).toBe(false);
  expect(menu.field.createRange).not.toHaveBeenCalled();
  expect(hooks.state[0]).toBeNull();
});

it("Esc 仍然关闭纠错菜单", () => {
  const menu = mount(true);
  expect(menu.press("Escape").defaultPrevented).toBe(true);
  expect(hooks.state[0]).toBeNull();
});
