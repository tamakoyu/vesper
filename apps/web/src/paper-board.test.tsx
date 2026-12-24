// @vitest-environment jsdom
import { useState } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Stroke } from "./ink.ts";
import { Paper, PaperNotebook } from "./pages/paper.tsx";
import { readSettings, settingsKey } from "./paper-tools.ts";

vi.mock("./api.ts", () => ({ lanReload: { changed: vi.fn() } }));
vi.mock("./paper-channel.ts", () => ({ watchActiveStroke: vi.fn() }));
vi.mock("./motion.tsx", () => ({ Toasts: () => null }));
vi.mock("./data.ts", () => ({ useQuestion: () => ({}) }));
vi.mock("./images.ts", () => ({ fileUrl: vi.fn() }));
vi.mock("./rich-text.tsx", () => ({
  RichText: () => <span data-typo-field="stem">合成题</span>,
  InlineRich: () => null,
}));

let root: Root;
const frames = new Map<number, FrameRequestCallback>();
let serial = 0;
const exit = vi.fn();
let pages: Stroke[][] = [];
let external: (next: Stroke[]) => void;
function Fixture({ remount = false }: { remount?: boolean }) {
  const [index, select] = useState(0);
  const [, render] = useState(0);
  external = (ink) => {
    pages[index] = ink;
    render((n) => n + 1);
  };
  return (
    <PaperNotebook>
      <Paper
        key={remount ? index : "paper"}
        question={{ id: String(index), figures: [], stem: "合成题" }}
        navigation={{
          current: index,
          select,
          answered: [false, false, false],
          blocked: [false, true, false],
        }}
        title="测试"
        strokes={pages[index]}
        onInk={external}
        onExit={exit}
        actions={<button type="button">交卷</button>}
      />
    </PaperNotebook>
  );
}
const get = <T extends HTMLElement = HTMLElement>(selector: string) =>
  document.querySelector<T>(selector) as T;
function paint() {
  const current = [...frames.values()];
  frames.clear();
  for (const frame of current) frame(performance.now());
}
function run(action: () => void) {
  flushSync(action);
  paint();
}
const button = (name: string) => get<HTMLButtonElement>(`button[aria-label="${name}"]`);
const click = (name: string) => run(() => button(name).click());
function pointer(type: string, x: number, y: number, id = 1, kind = "pen") {
  run(() => {
    get(".paper-surface").dispatchEvent(
      new PointerEvent(`pointer${type}`, {
        bubbles: true,
        pointerId: id,
        pointerType: kind,
        button: 0,
        clientX: x,
        clientY: y,
        pressure: 0.7,
      }),
    );
  });
}
function dot(x: number, y: number) {
  pointer("down", x, y);
  pointer("up", x, y);
}
function loop() {
  click("套索");
  pointer("down", 250, 250);
  for (const [x, y] of [
    [350, 250],
    [350, 350],
    [250, 350],
    [250, 250],
  ] as const)
    pointer("move", x, y);
  pointer("up", 250, 250);
}
function pressEscape() {
  run(() => {
    get("dialog").dispatchEvent(new Event("cancel", { cancelable: true }));
  });
}
const transform = () => get(".paper-leaf").style.transform;

beforeEach(() => {
  pages = [[], [], []];
  exit.mockClear();
  localStorage.clear();
  HTMLDialogElement.prototype.showModal = vi.fn();
  HTMLDialogElement.prototype.close = vi.fn();
  for (const [k, v] of Object.entries({
    black: "#141413",
    red: "#e5484d",
    blue: "#3a7cf3",
    green: "#4fae57",
    yellow: "#f7cf46",
  }))
    document.documentElement.style.setProperty(`--ink-${k}`, v);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => {
    frames.set(++serial, f);
    return serial;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(1133);
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(744);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(250);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    () => new Proxy({}, { get: () => vi.fn() }) as CanvasRenderingContext2D,
  );
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  root.unmount();
  document.body.replaceChildren();
  frames.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("笔写到负坐标，掌触在抬笔后继续忽略，手指可平移，看题再返回", () => {
  run(() => root.render(<Fixture />));
  const home = transform();
  expect(home).toContain("scale(");
  pointer("down", 20, 100);
  expect(get("dialog").hasAttribute("data-pen-active")).toBe(true);
  pointer("down", 150, 150, 2, "touch");
  pointer("move", 30, 120);
  pointer("up", 30, 120);
  expect(get("dialog").hasAttribute("data-pen-active")).toBe(false);
  pointer("move", 600, 650, 2, "touch");
  pointer("up", 600, 650, 2, "touch");
  expect(transform()).toBe(home);
  expect(pages[0]?.[0]?.[0]?.[0]).toBeLessThan(0);
  expect(pages[0]?.[0]?.[0]?.slice(2)).toEqual([0.7, 0, 2, 1, 1]);
  expect(pages[0]?.[0]?.[1]).toHaveLength(3);
  pointer("down", 250, 50, 3, "touch");
  pointer("move", 250, 740, 3, "touch");
  pointer("up", 250, 740, 3, "touch");
  const far = transform();
  expect(far).not.toBe(home);
  const look = get(".paper-zoom button");
  expect(look.hidden).toBe(false);
  run(() => look.click());
  expect(transform()).toBe(home);
  expect(look.textContent).toBe("回到刚才");
  run(() => look.click());
  expect(transform()).toBe(far);
});

it.each([false, true])("切题绕过 blocked，恢复视图和整组图形撤销（重建卡片 %s）", (remount) => {
  run(() => root.render(<Fixture remount={remount} />));
  const home = transform();
  click("细线笔");
  click("图形");
  run(() => get(".paper-shapes button:last-child").click());
  dot(300, 300);
  expect(pages[0]).toHaveLength(4);
  expect(button("细线笔").getAttribute("aria-pressed")).toBe("true");
  run(() => {
    get(".paper-surface").dispatchEvent(new WheelEvent("wheel", { deltaY: 135 }));
  });
  const scrolled = transform();
  expect(scrolled).not.toBe(home);
  click("下一题");
  expect(get(".paper-nav .n").textContent).toBe("3 / 3");
  expect(transform()).toBe(home);
  expect(button("撤销").disabled).toBe(true);
  click("上一题");
  expect(transform()).toBe(scrolled);
  click("撤销");
  expect(pages[0]).toEqual([]);
  click("重做");
  expect(pages[0]).toHaveLength(4);
});

it("套索移动、改色、复制、删除，撤销或远端清空后不再使用旧选区", () => {
  run(() => root.render(<Fixture />));
  dot(300, 300);
  loop();
  expect(get(".paper-selection").hidden).toBe(false);
  const original = pages[0];
  pointer("down", 300, 300);
  pointer("move", 330, 300);
  pointer("up", 330, 300);
  const moved = pages[0];
  expect(moved).not.toEqual(original);
  click("红色");
  expect(pages[0]?.[0]?.[0]?.[3]).toBe(0xe5484d + 2);
  run(() => get(".paper-selection button").click());
  expect(pages[0]).toHaveLength(2);
  run(() => get(".paper-selection button:last-child").click());
  expect(pages[0]).toHaveLength(1);
  click("撤销");
  expect(get(".paper-selection").hidden).toBe(true);
  click("撤销");
  click("撤销");
  expect(pages[0]).toEqual(moved);
  click("撤销");
  expect(pages[0]).toEqual(original);
  loop();
  run(() => external([]));
  expect(get(".paper-selection").hidden).toBe(true);
  click("蓝色");
  expect(pages[0]).toEqual([]);
  expect(button("重做").disabled).toBe(true);
});

it("Esc 从笔选项、题号依次退回，收起笔盘后右上仍能撤销", () => {
  run(() => root.render(<Fixture />));
  dot(350, 350);
  const nav = get(".paper-nav .n");
  run(() => nav.click());
  expect(get<HTMLButtonElement>(".paper-grid button:nth-child(2)").disabled).toBe(true);
  click("钢笔");
  pressEscape();
  expect(document.activeElement).toBe(button("钢笔"));
  pressEscape();
  expect(document.activeElement).toBe(nav);
  click("笔盘");
  expect(get("aside").dataset.hide).toBe("true");
  run(() => get(".paper-top-right button").click());
  expect(pages[0]).toEqual([]);
  click("笔盘");
  expect(get("aside").dataset.hide).toBe("false");
  pressEscape();
  expect(exit).toHaveBeenCalledTimes(1);
});

it("校验偏好，拒绝无效工具、颜色、线宽和位置，储存异常也能继续写", () => {
  localStorage.setItem(
    settingsKey,
    JSON.stringify({
      tool: "x",
      width: { pen: 900 },
      color: { pen: -1 },
      opacity: 9,
      hidden: "yes",
      right: true,
      eraser: 26,
    }),
  );
  expect(readSettings(3, 4)).toMatchObject({
    tool: "pen",
    width: { pen: 2 },
    color: { pen: 0 },
    opacity: 0.4,
    hidden: false,
    right: true,
    eraser: 26,
  });
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw Error();
  });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw Error();
  });
  run(() => root.render(<Fixture />));
  click("荧光笔");
  click("荧光笔");
  run(() => get(".paper-pop .row:last-child button:last-child").click());
  dot(400, 450);
  expect(pages[0]?.[0]?.[0]?.slice(3)).toEqual([0xf7cf46 + 2, 22, 3, 0.8]);
});

it("双指缩放、恢复百分比、Safari 手势、尺子拖动与双指旋转互不串用", () => {
  run(() => root.render(<Fixture />));
  const zoom = button("恢复 100%");
  pointer("down", 300, 350, 2, "touch");
  pointer("down", 400, 350, 3, "touch");
  pointer("move", 500, 350, 3, "touch");
  pointer("up", 500, 350, 3, "touch");
  pointer("up", 300, 350, 2, "touch");
  expect(zoom.textContent).toBe("200%");
  click("恢复 100%");
  expect(zoom.textContent).toBe("100%");
  for (const type of ["gesturestart", "gesturechange", "gestureend"])
    run(() => {
      get(".paper-surface").dispatchEvent(Object.assign(new Event(type), { scale: 1.5 }));
    });
  expect(zoom.textContent).toBe("150%");
  const original = transform();
  click("尺子");
  pointer("down", 510, 372, 2, "touch");
  pointer("move", 510, 400, 2, "touch");
  pointer("down", 610, 400, 3, "touch");
  pointer("move", 610, 300, 3, "touch");
  pointer("up", 610, 300, 3, "touch");
  pointer("up", 510, 400, 2, "touch");
  expect(get(".paper-ruler b").textContent).toBe("45°");
  expect(transform()).toBe(original);
  expect(pages[0]).toEqual([]);
});

it("套索拖动中远端更新，抬笔不能写回本地预览", () => {
  run(() => root.render(<Fixture />));
  dot(300, 300);
  loop();
  pointer("down", 300, 300);
  pointer("move", 500, 300);
  const incoming = [[[100, 100, 0.3]]];
  run(() => external(incoming));
  pointer("up", 500, 300);
  expect(pages[0]).toBe(incoming);
  expect(get(".paper-selection").hidden).toBe(true);
  expect(get("dialog").hasAttribute("data-pen-active")).toBe(false);
});

it("落笔打断飞行，连续点两次仍是两笔", () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  run(() => root.render(<Fixture />));
  run(() => {
    get(".paper-surface").dispatchEvent(new WheelEvent("wheel", { deltaY: 1600 }));
  });
  run(() => get(".paper-zoom button").click());
  const far = transform();
  dot(300, 300);
  dot(300, 300);
  paint();
  expect(pages[0]?.map((s) => s[0]?.[5])).toEqual([1, 1]);
  expect(transform()).toBe(far);
});
