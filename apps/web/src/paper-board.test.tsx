// @vitest-environment jsdom
import { useState } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { lanReload } from "./api.ts";
import type { Stroke } from "./ink.ts";
import { InkBoard } from "./pages/ink-board.tsx";
import { Paper, PaperNotebook, SuspendPaper } from "./pages/paper.tsx";
import { Drawing } from "./pages/paper-drawing.ts";
import { InkPad } from "./pages/widgets/ink-pad.tsx";
import { readSettings, settingsKey } from "./paper-tools.ts";
import { startPaperTrace } from "./paper-trace.ts";

const reload = vi.hoisted(() => vi.fn());
vi.mock("./api.ts", async () => ({
  lanReload: (await import("./reload-gate.ts")).createReloadGate(reload),
  authHeaders: () => ({ "x-vesper-token": "secret-token" }),
}));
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
        buttons: type === "up" ? 0 : 1,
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
  Reflect.deleteProperty(document, "elementFromPoint");
  vi.useRealTimers();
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

const active = () => get("dialog").hasAttribute("data-pen-active");
function send(
  type: string,
  id = 1,
  x = 300,
  target: EventTarget = get(".paper-surface"),
  buttons = 1,
  pointerType = "pen",
) {
  target.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      pointerId: id,
      pointerType,
      buttons,
      button: 0,
      clientX: x,
      clientY: 300,
      pressure: buttons ? 0.6 : 0,
    }),
  );
}
it("捕获失败仍收 document 上的移动和抬笔，短划末点沿用压力", () => {
  run(() => root.render(<Fixture />));
  get(".paper-surface").setPointerCapture = () => {
    throw new DOMException("已失效");
  };
  run(() => {
    send("pointerdown");
    send("pointermove", 1, 350, document);
    send("pointerup", 1, 380, document, 0);
  });
  expect(active()).toBe(false);
  expect(pages[0]?.[0]?.map((p) => p[2])).toEqual([0.6, 0.6, 0.6]);
});
it("同号、换号漏抬笔，同步落笔逐笔保留，悬停不连线", () => {
  run(() => root.render(<Fixture />));
  run(() => {
    for (const id of [1, 1, 2, 3]) send("pointerdown", id);
    send("pointermove", 3, 500, document, 0);
  });
  expect(active()).toBe(false);
  expect(pages[0]?.map((s) => s.length)).toEqual([1, 1, 1, 1]);
  click("撤销");
  click("撤销");
  expect(pages[0]).toHaveLength(2);
});
it("后代丢捕获不截笔，纸面丢捕获等待后续接触，误收尾后可续写", () => {
  vi.useFakeTimers();
  run(() => root.render(<Fixture />));
  run(() => {
    send("pointerdown");
    send("lostpointercapture", 1, 300, get("[data-typo-field]"));
    vi.advanceTimersByTime(300);
  });
  expect(active()).toBe(true);
  run(() => {
    send("lostpointercapture");
    vi.advanceTimersByTime(200);
    send("pointermove", 1, 360, document);
    vi.advanceTimersByTime(500);
  });
  expect(active()).toBe(true);
  run(() => {
    send("lostpointercapture");
    vi.advanceTimersByTime(260);
  });
  expect(active()).toBe(false);
  run(() => {
    send("pointermove", 1, 400, document);
    send("pointerup", 1, 420, document, 0);
    send("pointermove", 1, 480, document);
  });
  expect(pages[0]?.map((s) => s.length)).toEqual([2, 3]);
  expect(pages[0]?.[1]?.[0]?.slice(0, 3)).toEqual(pages[0]?.[0]?.at(-1));
  expect(active()).toBe(false);
});
it("失焦不打断，旧笔超时后点笔盘空白解锁，挂起和隐藏收笔", () => {
  vi.useFakeTimers();
  const render = (hide = false) =>
    run(() =>
      root.render(
        <SuspendPaper.Provider value={hide}>
          <Fixture />
        </SuspendPaper.Provider>,
      ),
    );
  render();
  run(() => {
    send("pointerdown");
    window.dispatchEvent(new Event("blur"));
    vi.advanceTimersByTime(1600);
  });
  expect(active()).toBe(true);
  run(() => send("pointerdown", 2, 30, get("aside"), 1, "touch"));
  expect(active()).toBe(false);
  run(() => send("pointerdown", 3));
  render(true);
  expect(active()).toBe(false);
  render();
  run(() => {
    send("pointerdown", 4);
    window.dispatchEvent(new Event("pagehide"));
  });
  expect(pages[0]).toHaveLength(3);
});
it("同题外部更新保留活动笔，收尾失败清锁", () => {
  run(() => root.render(<Fixture />));
  pointer("down", 300, 300);
  run(() => external([[[11, 12, 0.4]]]));
  expect(active()).toBe(true);
  pointer("up", 320, 300);
  expect(pages[0]).toHaveLength(2);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(Drawing.prototype, "finish").mockImplementationOnce(() => {
    throw Error("模拟收笔失败");
  });
  dot(200, 200);
  expect(log).toHaveBeenCalled();
  expect(active()).toBe(false);
  dot(220, 220);
  expect(pages[0]).toHaveLength(3);
});
it("题面子节点更换和 document 抬指都清理触点，单指不变缩放", () => {
  run(() => root.render(<Fixture />));
  const child = get("[data-typo-field]").appendChild(document.createElement("span"));
  run(() => send("pointerdown", 2, 300, child, 1, "touch"));
  child.remove();
  for (const id of [3, 4]) {
    pointer("down", 400, 300, id, "touch");
    pointer("move", 500, 300, id, "touch");
    expect(button("恢复 100%").textContent).toBe("100%");
    run(() => send("pointerup", id, 500, document, 0, "touch"));
  }
});
it("底图增量落笔，重稿连续平移复用底图，落笔前精绘", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const stroke = vi.fn(),
    clearRect = vi.fn();
  vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValueOnce(
    new Proxy(
      { stroke, clearRect },
      { get: (o, k) => Reflect.get(o, k) ?? (() => {}) },
    ) as unknown as CanvasRenderingContext2D,
  );
  pages[0] = Array.from({ length: 500 }, () =>
    Array.from({ length: 80 }, (_, i) => [300 + i, 300, 0.5]),
  );
  run(() => root.render(<Fixture />));
  const n = stroke.mock.calls.length;
  pointer("down", 300, 300);
  pointer("up", 350, 300);
  expect(stroke.mock.calls.length - n).toBe(1);
  const clears = clearRect.mock.calls.length;
  pointer("down", 200, 250, 2, "touch");
  for (let i = 1; i <= 8; i++) pointer("move", 200 + i, 250, 2, "touch");
  expect(clearRect.mock.calls.length).toBe(clears);
  expect(get("canvas").style.transform).toContain("translate");
  vi.advanceTimersByTime(100);
  expect(get("canvas").style.transform).toBe("");
  expect(clearRect.mock.calls.length).toBe(clears + 1);
  pointer("move", 230, 250, 2, "touch");
  expect(get("canvas").style.transform).toContain("translate");
  pointer("down", 400, 300);
  expect(get("canvas").style.transform).toBe("");
  expect(clearRect.mock.calls.length).toBe(clears + 2);
});
it("题面选区退出平移，收起后第一帧只重置原点", () => {
  run(() => root.render(<Fixture />));
  const field = get("[data-typo-field]");
  const before = transform();
  run(() => send("pointerdown", 5, 300, field, 1, "touch"));
  pointer("move", 303, 300, 5, "touch");
  expect(transform()).toBe(before);
  const range = document.createRange();
  range.selectNodeContents(field);
  getSelection()?.removeAllRanges();
  getSelection()?.addRange(range);
  document.dispatchEvent(new Event("selectionchange"));
  pointer("move", 450, 300, 5, "touch");
  getSelection()?.removeAllRanges();
  pointer("move", 550, 300, 5, "touch");
  expect(transform()).toBe(before);
  pointer("move", 560, 300, 5, "touch");
  expect(transform()).not.toBe(before);
});
it("合并采样只读一次布局，采样异常和页面隐藏都解锁", () => {
  run(() => root.render(<Fixture />));
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  pointer("down", 300, 300);
  const rect = vi.spyOn(get(".paper-surface"), "getBoundingClientRect");
  const move = new PointerEvent("pointermove", { pointerId: 1, pointerType: "pen", buttons: 1 });
  Object.defineProperty(move, "getCoalescedEvents", {
    value: () => [320, 350, 370].map((clientX) => ({ clientX, clientY: 300, pressure: 0.7 })),
  });
  run(() => document.dispatchEvent(move));
  expect(rect).toHaveBeenCalledTimes(1);
  vi.spyOn(Drawing.prototype, "sample").mockImplementationOnce(() => {
    throw Error("模拟采样失败");
  });
  pointer("move", 390, 300);
  expect(log).toHaveBeenCalled();
  expect(active()).toBe(false);
  expect(pages[0]?.[0]).toHaveLength(4);
  pointer("down", 410, 300);
  vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  run(() => document.dispatchEvent(new Event("visibilitychange")));
  expect(active()).toBe(false);
  expect(pages[0]).toHaveLength(2);
});

it("荧光笔加入后重画到底层，轻稿平移仍逐帧精绘", () => {
  const order: string[] = [];
  const clearRect = vi.fn();
  const context = {
    clearRect,
    globalAlpha: 1,
    stroke() {
      order.push(context.globalAlpha === 1 ? "笔" : "荧光");
    },
  };
  vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValueOnce(
    new Proxy(context, {
      get: (o, k) => Reflect.get(o, k) ?? (() => {}),
    }) as unknown as CanvasRenderingContext2D,
  );
  run(() => root.render(<Fixture />));
  pointer("down", 300, 300);
  pointer("up", 330, 300);
  order.length = 0;
  click("荧光笔");
  pointer("down", 300, 300);
  pointer("up", 330, 300);
  expect(order).toEqual(["荧光", "笔"]);
  clearRect.mockClear();
  pointer("down", 200, 200, 2, "touch");
  pointer("move", 205, 200, 2, "touch");
  pointer("move", 210, 200, 2, "touch");
  expect(clearRect).toHaveBeenCalledTimes(2);
  expect(get("canvas").style.transform).toBe("");
});

function loseCapture() {
  send("lostpointercapture");
  vi.advanceTimersByTime(250);
  expect(active()).toBe(false);
}

it.each(["钢笔", "细线笔", "荧光笔"])(
  "%s 恢复第一包采全，续段从末点开始并沿用笔色、宽度和透明度",
  (name) => {
    vi.useFakeTimers();
    run(() => root.render(<Fixture />));
    if (name !== "钢笔") click(name);
    send("pointerdown");
    send("pointermove", 1, 310);
    loseCapture();
    document.dispatchEvent(
      Object.assign(
        new PointerEvent("pointermove", {
          pointerId: 1,
          pointerType: "pen",
          buttons: 1,
          clientX: 340,
          clientY: 300,
        }),
        {
          getCoalescedEvents: () =>
            [320, 330, 340].map((clientX) => ({ clientX, clientY: 300, pressure: 0.4 })),
        },
      ),
    );
    send("pointerup", 1, 340, document, 0);
    const before = pages[0]?.[0],
      after = pages[0]?.[1];
    expect(after).toHaveLength(4);
    expect(after?.[0]).toEqual([...(before?.at(-1) ?? []), ...(before?.[0]?.slice(3) ?? [])]);
    expect(after?.slice(1).map((p) => p[2])).toEqual([0.4, 0.4, 0.4]);
  },
);

it.each(["掌触", "丢捕获"])("%s 提前收笔，直接抬笔补尾段，原地抬笔不多留一个点", (reason) => {
  vi.useFakeTimers();
  run(() => root.render(<Fixture />));
  for (const x of [300, 380]) {
    send("pointerdown");
    if (reason === "掌触") {
      vi.advanceTimersByTime(1500);
      send("pointerdown", 3, 300, get("aside"), 1, "touch");
    } else loseCapture();
    expect(active()).toBe(false);
    send("pointerup", 1, x, document, 0);
    send("pointermove", 1, 510, document);
    expect(active()).toBe(false);
  }
  expect(pages[0]?.map((s) => s.length)).toEqual([1, 1, 2]);
  expect(pages[0]?.[2]?.[0]).toEqual(pages[0]?.[1]?.[0]);
});

it.each(["悬停", "取消", "新笔", "换题", "挂起", "换工具", "平移", "缩放"])(
  "%s 后不再从旧笔连线",
  (reason) => {
    vi.useFakeTimers();
    run(() => root.render(<Fixture />));
    send("pointerdown");
    loseCapture();
    if (reason === "悬停") send("pointermove", 1, 310, document, 0);
    if (reason === "取消") send("pointercancel");
    if (reason === "新笔") {
      send("pointerdown", 2, 600);
      send("pointerup", 2, 600, document, 0);
    }
    if (reason === "换题") {
      click("下一题");
      click("上一题");
    }
    if (reason === "挂起") window.dispatchEvent(new Event("pagehide"));
    if (reason === "换工具") {
      click("细线笔");
      click("钢笔");
    }
    if (reason === "平移" || reason === "缩放")
      get(".paper-surface").dispatchEvent(
        new WheelEvent("wheel", { deltaY: 130, ctrlKey: reason === "缩放" }),
      );
    send("pointermove", 1, 550);
    send("pointerup", 1, 550, document, 0);
    expect(pages[0]?.every((s) => s.length === 1)).toBe(true);
  },
);

it("练习和错题纸面落笔挡刷新，收笔后放行", () => {
  vi.useFakeTimers();
  run(() => root.render(<Fixture />));
  send("pointerdown");
  lanReload.request("new.js");
  vi.advanceTimersByTime(50);
  expect(reload).not.toHaveBeenCalled();
  send("pointerup");
  vi.advanceTimersByTime(0);
  expect(reload).toHaveBeenCalledWith("new.js");
});

function touch(target: Element, type: string, touchType = "stylus", cancelable = true, id = 5) {
  const event = Object.assign(new Event(`touch${type}`, { bubbles: true, cancelable }), {
    changedTouches: [{ identifier: id, touchType, target, clientX: 85, clientY: 125 }],
  });
  run(() => {
    target.dispatchEvent(event);
  });
  return event.defaultPrevented;
}
it("只取消笔在题面、按钮和不溢出的题号上的开始与移动，保留原生输入和滚动", () => {
  run(() => root.render(<Fixture />));
  run(() => get(".paper-nav .n").click());
  const dialog = get("dialog");
  const a = dialog.appendChild(document.createElement("a"));
  a.href = "#";
  const confidence = dialog.appendChild(document.createElement("fieldset"));
  confidence.className = "quiz-confidence";
  const label = confidence.appendChild(document.createElement("label"));
  label.appendChild(document.createElement("input")).type = "radio";
  for (const type of ["start", "move"]) {
    for (const target of [get("[data-typo-field]"), get(".paper-grid button"), button("蓝色")]) {
      expect(touch(target, type)).toBe(true);
      expect(touch(target, type, "direct")).toBe(false);
      expect(touch(target, type, "stylus", false)).toBe(false);
    }
    for (const target of [a, label, button("自选颜色"), get('input[type="color"]')])
      expect(touch(target, type)).toBe(false);
  }
  Object.defineProperty(get(".paper-grid"), "scrollHeight", { value: 900 });
  expect(touch(get(".paper-grid button"), "start")).toBe(false);
  expect(touch(get(".paper-grid button"), "move")).toBe(false);
});

it("笔点按钮子节点只补一次带落点的点击，手指照常点", () => {
  run(() => root.render(<Fixture />));
  const control = button("蓝色");
  const child = control.querySelector("i") as HTMLElement;
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => child });
  const clicks = vi.fn();
  control.addEventListener("click", clicks);
  expect(touch(child, "start")).toBe(true);
  touch(child, "end", "stylus", true, 6);
  expect(clicks).not.toHaveBeenCalled();
  touch(child, "end");
  child.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
  expect(clicks).toHaveBeenCalledTimes(1);
  expect(clicks.mock.calls[0]?.[0]).toMatchObject({
    detail: 1,
    bubbles: true,
    cancelable: true,
    clientX: 85,
    clientY: 125,
  });
  expect(control.getAttribute("aria-pressed")).toBe("true");
  expect(touch(child, "start", "direct")).toBe(false);
  touch(child, "end", "direct");
  child.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
  expect(clicks).toHaveBeenCalledTimes(2);
});

it.each(["拖出", "移回", "禁用", "替换", "取消", "无法取消"])(
  "按钮上落笔后%s 不补点击",
  (reason) => {
    run(() => root.render(<Fixture />));
    const control = button("退出");
    let hit: Element = control;
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => hit });
    touch(control, "start", "stylus", reason !== "无法取消");
    if (reason === "禁用") control.disabled = true;
    if (reason === "拖出" || reason === "移回") hit = get(".paper-surface");
    if (reason === "移回") {
      touch(control, "move");
      hit = control;
    }
    if (reason === "替换") {
      hit = control.cloneNode(true) as Element;
      control.replaceWith(hit);
    }
    if (reason === "取消") touch(control, "cancel");
    touch(hit, "end");
    expect(exit).not.toHaveBeenCalled();
  },
);

function traceBoard() {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "performance", "setInterval", "clearInterval"],
  });
  const post = vi.fn().mockResolvedValue({});
  vi.stubGlobal("fetch", post);
  run(() => root.render(<Fixture />));
  return post;
}
it("有笔触摸却没落笔，等 120 毫秒判缺失，再带两秒后续记录，十秒内合并异常，退出另传", () => {
  const post = traceBoard();
  const surface = get(".paper-surface");
  touch(surface, "start");
  vi.advanceTimersByTime(2119);
  expect(post).not.toHaveBeenCalled();
  send("pointerdown");
  send("pointercancel");
  vi.advanceTimersByTime(1);
  expect(post).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith(
    "/api/paper/trace",
    expect.objectContaining({ method: "POST", keepalive: true }),
  );
  const first = JSON.parse(post.mock.calls[0]?.[1].body);
  expect(first.events).toContainEqual([120, "missing"]);
  expect(first.events).toContainEqual([2119, "end-cancel", 1, 1]);
  expect(first.counts).toEqual({ stylus: 1, down: 1, mouse: 0, accepted: 1, ended: 1, resumed: 0 });
  send("pointercancel");
  vi.advanceTimersByTime(9999);
  expect(post).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(1);
  expect(post).toHaveBeenCalledTimes(2);
  run(() => root.render(null));
  expect(post).toHaveBeenCalledTimes(3);
  vi.advanceTimersByTime(20000);
  expect(post).toHaveBeenCalledTimes(3);
});
it("正常退出也传累计，两路事件可先后到，只记首次移动，不带坐标、压力、令牌、题面和路径", () => {
  const script = document.head.appendChild(document.createElement("script"));
  script.type = "module";
  script.src = "/assets/entry-abc.js?token=secret-token";
  try {
    const post = traceBoard();
    click("细线笔");
    const surface = get(".paper-surface");
    send("pointerdown", 1, 7345);
    touch(surface, "start");
    send("pointermove", 1, 7346);
    send("pointermove", 1, 7347);
    send("pointerup", 1, 7348, document, 0);
    touch(surface, "end");
    touch(surface, "start");
    vi.advanceTimersByTime(100);
    send("pointerdown", 2, 7349);
    send("pointerup", 2, 7350, document, 0);
    touch(surface, "end");
    vi.advanceTimersByTime(2500);
    expect(post).not.toHaveBeenCalled();
    run(() => root.render(null));
    expect(post).toHaveBeenCalledTimes(1);
    const body = post.mock.calls[0]?.[1].body;
    expect(body).not.toMatch(/734[5-9]|7350|0\.6|secret-token|合成题|assets|https?:\/\//);
    const data = JSON.parse(body);
    expect(data.header).toMatchObject({
      entry: "entry-abc.js",
      tool: "fine",
      ua: navigator.userAgent,
    });
    expect(data.counts).toEqual({
      stylus: 2,
      down: 2,
      mouse: 0,
      accepted: 2,
      ended: 2,
      resumed: 0,
    });
    expect(data.events.filter((row: unknown[]) => row[1] === "pointermove")).toEqual([
      [0, "pointermove", 1],
    ]);
  } finally {
    script.remove();
  }
});
it.each(["拒收", "取消", "收尾", "卡帧"])("%s 会触发上传，上传失败不重试", (reason) => {
  const post = traceBoard();
  post.mockRejectedValue(Error("离线"));
  if (reason === "拒收")
    get(".paper-surface").dispatchEvent(
      new PointerEvent("pointerdown", { pointerType: "pen", button: 2 }),
    );
  if (reason === "取消") send("pointercancel");
  if (reason === "收尾") {
    send("pointerdown");
    loseCapture();
    send("pointerup", 1, 450, document, 0);
  }
  if (reason === "卡帧") {
    vi.spyOn(performance, "now").mockReturnValue(501);
    vi.advanceTimersByTime(200);
  }
  vi.advanceTimersByTime(2000);
  expect(post).toHaveBeenCalledTimes(1);
  const data = JSON.parse(post.mock.calls[0]?.[1].body);
  if (reason === "拒收") expect(data.events).toContainEqual([0, "reject-button", 0]);
  if (reason === "收尾") expect(data.counts.resumed).toBe(1);
  if (reason === "卡帧") expect(data.events).toContainEqual([501, "gap", 501]);
  vi.advanceTimersByTime(30000);
  expect(post).toHaveBeenCalledTimes(1);
});
it("只传最近 400 条，按时间排列，累计落笔数不截断", () => {
  const post = traceBoard();
  for (let i = 1; i <= 205; i++) {
    send("pointerdown", i, 300, button("蓝色"));
    send("pointerup", i, 300, document, 0);
  }
  run(() => root.render(null));
  const data = JSON.parse(post.mock.calls[0]?.[1].body);
  expect(data.events).toHaveLength(400);
  expect(data.events[0]).toEqual([0, "pointerdown", 6, 0, 0]);
  expect(data.events.at(-1)).toEqual([0, "pointerup", 205]);
  expect(data.counts.down).toBe(205);
});

it("整页离开记录挂起收笔，随后卸载不重复上传", () => {
  const post = traceBoard();
  click("下一题");
  send("pointerdown");
  window.dispatchEvent(new Event("pagehide"));
  run(() => root.render(null));
  expect(post).toHaveBeenCalledTimes(1);
  expect(JSON.parse(post.mock.calls[0]?.[1].body).events).toContainEqual([0, "end-suspend", 1, 1]);
});

it("每 200 毫秒检查一次，间隔 500 毫秒不算卡顿，后台暂停，回来重新计时", () => {
  vi.useFakeTimers();
  const post = vi.fn().mockResolvedValue({});
  vi.stubGlobal("fetch", post);
  const trace = startPaperTrace();
  expect(vi.getTimerCount()).toBe(1);
  const clock = vi.spyOn(performance, "now").mockReturnValue(500);
  vi.advanceTimersByTime(200);
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  document.dispatchEvent(new Event("visibilitychange"));
  expect(vi.getTimerCount()).toBe(0);
  clock.mockReturnValue(30000);
  hidden.mockReturnValue(false);
  document.dispatchEvent(new Event("visibilitychange"));
  vi.advanceTimersByTime(3000);
  expect(post).not.toHaveBeenCalled();
  trace.stop();
  expect(vi.getTimerCount()).toBe(0);
  expect(post.mock.calls[0]?.[1].body).not.toContain("gap");
});
it("同页小板分别记录鼠标和笔，保留入口和构建版本，不串用点数", () => {
  const post = vi.fn().mockResolvedValue({});
  vi.stubGlobal("fetch", post);
  run(() =>
    root.render(
      <>
        <InkBoard strokes={[]} onChange={vi.fn()} />
        <InkPad strokes={[]} setStrokes={vi.fn()} disabled={false} />
      </>,
    ),
  );
  for (const [selector, kind] of [
    [".board .canvas", "mouse"],
    [".ink", "pen"],
  ] as const) {
    const box = get(selector);
    box.setPointerCapture = vi.fn();
    send("pointerdown", 1, 7210, box, 1, kind);
    send("pointermove", 1, 7212, box, 1, kind);
    send("pointerup", 1, 7212, box, 0, kind);
  }
  run(() => root.render(null));
  expect(post).toHaveBeenCalledTimes(2);
  const logs = post.mock.calls.map(([, init]) => JSON.parse(init.body));
  expect(logs).toMatchObject([
    {
      header: { kind: "board", version: expect.any(String) },
      counts: { accepted: 1, down: 0, mouse: 1, ended: 1 },
    },
    {
      header: { kind: "pad", version: expect.any(String) },
      counts: { accepted: 1, down: 1, mouse: 0, ended: 1 },
    },
  ]);
  for (const log of logs) expect(log.events.at(-1).slice(1)).toEqual(["end-up", 1, 2]);
  expect(JSON.stringify(logs)).not.toContain("7212");
});

it("刚打开时尺寸通知还没到，第一笔也能写上", () => {
  const width = vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(0);
  run(() => root.render(<Fixture />));
  width.mockReturnValue(1133);
  dot(300, 400);
  expect(pages[0]).toHaveLength(1);
});
