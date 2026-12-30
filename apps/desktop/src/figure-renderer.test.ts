import type { BrowserWindow } from "electron";
import { afterEach, expect, it, vi } from "vitest";
import { FigureRenderer } from "./figure-renderer.ts";

function setup(stall?: "load" | "draw") {
  vi.useFakeTimers();
  const windows: ReturnType<typeof fake>[] = [];
  function fake() {
    const sendCommand = vi.fn(async () => ({ data: "AQI=" }));
    return {
      loadURL: vi.fn(async () => {}),
      destroy: vi.fn(),
      isDestroyed: () => false,
      webContents: {
        setWindowOpenHandler: vi.fn(),
        on: vi.fn(),
        executeJavaScript: vi.fn(async (_code: string) => ({
          width: 830,
          height: 210,
          devicePixelRatio: 1.25,
        })),
        debugger: { attach: vi.fn(), sendCommand },
      },
    };
  }
  const create = vi.fn((_options: Electron.BrowserWindowConstructorOptions) => {
    const win = fake();
    if (!windows.length && stall === "load")
      win.loadURL.mockImplementation(() => new Promise(() => {}));
    if (!windows.length && stall === "draw")
      win.webContents.executeJavaScript.mockImplementation(() => new Promise(() => {}));
    windows.push(win);
    return win as unknown as BrowserWindow;
  });
  const renderer = new FigureRenderer(4321, create);
  const draw = () =>
    renderer.render({
      type: "figure",
      caption: "仅正文图注",
      figure: { type: "matrix", panels: [] },
    });
  return { windows, draw, renderer, create };
}
afterEach(() => {
  vi.useRealTimers();
});
it("排队复用隔离窗口，截取实际内容区并按屏幕倍率校正，空闲销毁", async () => {
  const { draw, windows, create } = setup();
  const result = Promise.all([draw(), draw()]);
  await vi.advanceTimersByTimeAsync(0);
  const win = windows[0];
  if (!win) throw Error("没有打开窗口");
  expect(create).toHaveBeenCalledTimes(1);
  const options = create.mock.calls[0]?.[0];
  expect(options).toMatchObject({
    show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  expect(options?.webPreferences?.preload).toBeUndefined();
  expect(options?.webPreferences?.additionalArguments).toBeUndefined();
  expect(win.loadURL).toHaveBeenCalledWith("http://127.0.0.1:4321/figure.html");
  expect(win.webContents.setWindowOpenHandler.mock.calls[0]?.[0]()).toEqual({ action: "deny" });
  for (const event of ["will-navigate", "will-redirect"]) {
    const preventDefault = vi.fn();
    win.webContents.on.mock.calls.find(([name]) => name === event)?.[1]({ preventDefault });
    expect(preventDefault).toHaveBeenCalledOnce();
  }
  expect(win.webContents.executeJavaScript.mock.calls[0]?.[0]).not.toContain("仅正文图注");
  const dbg = win.webContents.debugger;
  expect(dbg.sendCommand).toHaveBeenCalledWith("Page.captureScreenshot", {
    format: "png",
    captureBeyondViewport: true,
    clip: { x: 0, y: 0, width: 830, height: 210, scale: 1.6 },
  });
  expect(dbg.sendCommand.mock.invocationCallOrder[0]).toBeLessThan(
    win.webContents.executeJavaScript.mock.invocationCallOrder[1] ?? 0,
  );
  expect((await result)[0]).toEqual({ width: 830, png: new Uint8Array([1, 2]) });
  await vi.advanceTimersByTimeAsync(500);
  expect(win.destroy).toHaveBeenCalledTimes(1);
});
it("首张卡在加载也只等 10 秒，销毁后换窗口继续下一张", async () => {
  const { draw, windows } = setup("load");
  const first = expect(draw()).rejects.toThrow("超时");
  const second = draw();
  await vi.advanceTimersByTimeAsync(9999);
  expect(windows).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  await first;
  expect(windows[0]?.destroy).toHaveBeenCalledOnce();
  expect((await second).width).toBe(830);
  await vi.runAllTimersAsync();
  expect(windows[1]?.destroy).toHaveBeenCalledOnce();
});
it("退出时立即销毁，连同队列一起中止，不能再创建窗口", async () => {
  const { draw, windows, renderer } = setup("draw");
  const both = Promise.allSettled([draw(), draw()]);
  await vi.advanceTimersByTimeAsync(0);
  renderer.dispose();
  expect(windows[0]?.destroy).toHaveBeenCalledOnce();
  expect((await both).map((x) => x.status)).toEqual(["rejected", "rejected"]);
  await expect(draw()).rejects.toThrow();
  expect(windows).toHaveLength(1);
});
