// @vitest-environment jsdom
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { SideDivider, sideLimits } from "./pages/session-side.tsx";

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it("分栏给正文留 480 像素，窄屏两栏各有空间，小窗口上下限不反转", () => {
  expect(sideLimits(1200)).toEqual({ min: 318, max: 720 });
  expect(sideLimits(720)).toEqual({ min: 318, max: 418 });
  expect(sideLimits(320)).toEqual({ min: 186, max: 186 });
});

it("键盘调宽有边界，退出全屏还原，重新展开或换课回默认", () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const app = (id: string, full = false, visible = true) =>
    flushSync(() => root.render(<aside>{visible && <SideDivider key={id} full={full} />}</aside>));
  const width = () => host.style.getPropertyValue("--side-width");
  const press = (key: string) =>
    host.querySelector('[role="separator"]')?.dispatchEvent(new KeyboardEvent("keydown", { key }));

  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  Object.defineProperty(host, "clientWidth", { value: 1200 });
  try {
    app("a", false, false);
    Object.defineProperty(host.firstElementChild, "offsetWidth", {
      get: () => Number.parseInt(width(), 10) || 342,
    });
    app("a");
    press("ArrowLeft");
    expect(width()).toBe("366px");
    expect(host.querySelector('[role="separator"]')?.getAttribute("aria-valuenow")).toBe("366");
    press("End");
    press("ArrowLeft");
    expect(width()).toBe("720px");
    app("a", true);
    expect(host.querySelector('[role="separator"]')).toBeNull();
    app("a");
    expect(width()).toBe("720px");
    press("Home");
    press("ArrowRight");
    expect(width()).toBe("318px");
    app("a", false, false);
    app("a");
    expect(width()).toBe("");
    press("ArrowLeft");
    app("b");
    expect(width()).toBe("");
  } finally {
    root.unmount();
  }
});
