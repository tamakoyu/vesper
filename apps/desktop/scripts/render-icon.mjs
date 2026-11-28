// 用 Electron 离屏渲染透明底图标：pnpm --filter @vesper/desktop icon
// 只重做 Windows 图标和对比页时传 --win-only。qlmanage 会把透明背景铺白。
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow } from "electron";
import { windowsIconSizes, writeWindowsIconOutputs } from "./windows-icon-output.mjs";

const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "build");
const sourceSize = 1024;

function resize(image, size) {
  const { width, height } = image.getSize();
  return width === size && height === size
    ? image
    : image.resize({ width: size, height: size, quality: "best" });
}

async function renderSvg(win, name) {
  const svg = readFileSync(join(dir, name), "utf8").replace(
    "<svg ",
    `<svg width="${sourceSize}" height="${sourceSize}" `,
  );
  let timeout;
  let firstFrame;
  let onPaint;
  try {
    return await new Promise((resolve, reject) => {
      let loaded = false;
      onPaint = (_event, _dirty, image) => {
        if (loaded && image.getSize().width >= sourceSize) resolve(resize(image, sourceSize));
      };
      win.webContents.on("paint", onPaint);
      timeout = setTimeout(() => reject(new Error(`${name} 渲染超时`)), 15000);
      const html = `<!doctype html><html><head><style>html,body{margin:0;background:transparent}svg{display:block}</style></head><body>${svg}</body></html>`;
      win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).then(() => {
        firstFrame = setTimeout(() => {
          loaded = true;
          win.webContents.invalidate();
        }, 300);
      }, reject);
    });
  } finally {
    clearTimeout(timeout);
    clearTimeout(firstFrame);
    win.webContents.off("paint", onPaint);
  }
}

async function renderIcons() {
  const win = new BrowserWindow({
    width: sourceSize,
    height: sourceSize,
    show: false,
    transparent: true,
    frame: false,
    backgroundColor: "#00000000",
    webPreferences: { offscreen: true, zoomFactor: 1 },
  });
  win.webContents.setFrameRate(10);
  const macIcon = process.argv.includes("--win-only")
    ? undefined
    : await renderSvg(win, "icon.svg");
  const winIcon = await renderSvg(win, "icon-win.svg");
  const winSmallIcon = await renderSvg(win, "icon-win-small.svg");
  const frames = windowsIconSizes.map((size) => ({
    size,
    png: resize(size <= 32 ? winSmallIcon : winIcon, size).toPNG(),
  }));

  if (macIcon) {
    writeFileSync(join(dir, "icon.png"), macIcon.toPNG());
    console.log(`build/icon.png：${sourceSize}×${sourceSize}`);
  }
  writeWindowsIconOutputs(frames);
  app.exit(0);
}

app.disableHardwareAcceleration();
app
  .whenReady()
  .then(renderIcons)
  .catch((error) => {
    console.error(error);
    app.exit(1);
  });
