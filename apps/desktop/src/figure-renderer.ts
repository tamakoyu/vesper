import type { BrowserWindow, BrowserWindowConstructorOptions } from "electron";
import type { RenderFigure } from "./protocol.ts";

type Block = Parameters<RenderFigure>[0];
type Bounds = { width: number; height: number; devicePixelRatio: number };

/** 一批图共用窗口。前一张返回后给服务进程留出把下一张发过来的时间。 */
export class FigureRenderer {
  private window: BrowserWindow | undefined;
  private idle: ReturnType<typeof setTimeout> | undefined;
  private tail = Promise.resolve();
  private stopped = false;
  private cancel: ((error: Error) => void) | undefined;

  constructor(
    private readonly port: number,
    private readonly create: (options: BrowserWindowConstructorOptions) => BrowserWindow,
  ) {}

  render(block: Block) {
    const job = this.tail.then(() => this.run(block));
    this.tail = job.then(
      () => {},
      () => {},
    );
    return job;
  }

  private destroy() {
    clearTimeout(this.idle);
    const win = this.window;
    this.window = undefined;
    if (win && !win.isDestroyed()) win.destroy();
  }

  dispose() {
    this.stopped = true;
    this.cancel?.(Error("出图窗口已关闭"));
    this.destroy();
  }

  private async run(block: Block) {
    if (this.stopped) throw Error("出图窗口已关闭");
    clearTimeout(this.idle);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      this.cancel = reject;
      timer = setTimeout(() => reject(Error("出图超时")), 10000);
    });
    try {
      const result = await Promise.race([this.capture(block), timeout]);
      this.idle = setTimeout(() => this.destroy(), 100);
      return result;
    } catch (error) {
      this.destroy();
      throw error;
    } finally {
      clearTimeout(timer);
      this.cancel = undefined;
    }
  }

  private async capture(block: Block) {
    if (!this.window) {
      const win = this.create({
        show: false,
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          backgroundThrottling: false,
          partition: "note-figures",
        },
      });
      this.window = win;
      win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      win.webContents.on("will-navigate", (e) => e.preventDefault());
      win.webContents.on("will-redirect", (e) => e.preventDefault());
      await win.loadURL(`http://127.0.0.1:${this.port}/figure.html`);
      if (win !== this.window) throw Error("出图窗口已关闭");
      win.webContents.debugger.attach();
    }
    const contents = this.window.webContents;
    const bounds: Bounds = await contents.executeJavaScript(
      `window.renderFigure(${JSON.stringify(block.figure)})`,
    );
    const { width, height, devicePixelRatio } = bounds;
    const { data } = await contents.debugger.sendCommand("Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width, height, scale: 2 / devicePixelRatio },
    });
    return { png: new Uint8Array(Buffer.from(data, "base64")), width };
  }
}
