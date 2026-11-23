// 把 build/icon.svg 渲染成 build/icon.png（1024×1024，透明底），electron-builder 再从它生成 .icns / .ico。
// 用 Electron 的离屏渲染（paint 事件拿到带 alpha 的帧）。改了 SVG 之后跑：pnpm --filter @vesper/desktop icon
// 注意：不要用 qlmanage，它会铺一层白底，打包后图标外面多一圈白框。
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow } from "electron";

const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "build");
const svg = readFileSync(join(dir, "icon.svg"), "utf8").replace(
  "<svg ",
  '<svg width="1024" height="1024" ',
);

app.disableHardwareAcceleration();
app.whenReady().then(() => {
  const win = new BrowserWindow({
    width: 1024,
    height: 1024,
    show: false,
    transparent: true,
    frame: false,
    backgroundColor: "#00000000",
    webPreferences: { offscreen: true, zoomFactor: 1 },
  });
  let loaded = false;
  let done = false;
  win.webContents.setFrameRate(10);
  win.webContents.on("paint", (_e, _dirty, image) => {
    if (!loaded || done) return;
    const size = image.getSize();
    if (size.width < 1024) return;
    done = true;
    const out =
      size.width === 1024 ? image : image.resize({ width: 1024, height: 1024, quality: "best" });
    writeFileSync(join(dir, "icon.png"), out.toPNG());
    console.log(`build/icon.png：${out.getSize().width}×${out.getSize().height}`);
    app.exit(0);
  });
  const html = `<!doctype html><html><head><style>html,body{margin:0;background:transparent}svg{display:block}</style></head><body>${svg}</body></html>`;
  win.webContents.once("did-finish-load", () => {
    setTimeout(() => {
      loaded = true;
      win.webContents.invalidate();
    }, 300);
  });
  win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  setTimeout(() => {
    console.error("渲染超时");
    app.exit(1);
  }, 15000);
});
