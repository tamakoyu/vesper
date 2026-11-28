// 画 Windows 安装程序（NSIS）用的两张位图，放进 build/，electron-builder 按文件名自动取用：
//   installerSidebar.bmp / uninstallerSidebar.bmp  164×314  欢迎页和完成页左边的竖图
//   installerHeader.bmp                            150×57   其余各页右上角的页头图
// 图案取自图标「天际」（build/icon.svg）：上半陶土橙暮色、下半炭黑的地、象牙白的星。
// 底色和文字色跟 installer.nsh 里的 MUI_BGCOLOR / MUI_TEXTCOLOR 一致（夕星主题的 --bg / --ink）。
// NSIS 只认未压缩的 24 位 BMP，这里自己写文件头。改了之后跑：pnpm --filter @vesper/desktop installer-art
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow } from "electron";

const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "build");

const defs = `<defs>
  <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#9E4727"/><stop offset="1" stop-color="#D9774F"/></linearGradient>
  <linearGradient id="ground" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#2A2927"/><stop offset="1" stop-color="#1A1918"/></linearGradient>
  <radialGradient id="star" cx=".38" cy=".34" r=".7"><stop offset="0" stop-color="#FFFDF7"/><stop offset="1" stop-color="#EDE6D4"/></radialGradient>
</defs>`;

const serif = `"Songti SC", "Noto Serif SC", "Source Han Serif SC", serif`;

const sidebar = `<svg xmlns="http://www.w3.org/2000/svg" width="164" height="314" viewBox="0 0 164 314">${defs}
  <rect width="164" height="314" fill="url(#sky)"/>
  <path d="M0 214 Q 82 196 164 214 L164 314 L0 314 Z" fill="url(#ground)"/>
  <circle cx="56" cy="118" r="13" fill="url(#star)"/>
  <text x="24" y="262" fill="#FAF9F5" font-family='${serif}' font-size="26" letter-spacing="2">夕星</text>
  <text x="25" y="284" fill="#FAF9F5" fill-opacity=".62" font-family="Georgia, serif" font-size="12" letter-spacing="1.5">Vesper</text>
</svg>`;

// 页头图在 MUI_BGCOLOR 的底上靠右放，只放一枚小图标，不重复写名字（页头左边已经有标题）
const header = `<svg xmlns="http://www.w3.org/2000/svg" width="150" height="57" viewBox="0 0 150 57">${defs}
  <clipPath id="c"><rect x="104" y="9" width="39" height="39" rx="9"/></clipPath>
  <rect width="150" height="57" fill="#FAF9F5"/>
  <g clip-path="url(#c)">
    <rect x="104" y="9" width="39" height="39" fill="url(#sky)"/>
    <path d="M104 39.3 Q 123.5 35.5 143 39.3 L143 48 L104 48 Z" fill="url(#ground)"/>
    <circle cx="118.2" cy="22.3" r="3.3" fill="url(#star)"/>
  </g>
</svg>`;

// NativeImage.toBitmap() 是 BGRA、自上而下；BMP 要 BGR、自下而上，每行补齐到 4 字节
function toBmp(image) {
  const { width, height } = image.getSize();
  const bgra = image.toBitmap();
  const row = Math.ceil((width * 3) / 4) * 4;
  const size = 54 + row * height;
  const buf = Buffer.alloc(size);
  buf.write("BM", 0, "ascii");
  buf.writeUInt32LE(size, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  buf.writeUInt32LE(row * height, 34);
  buf.writeInt32LE(2835, 38);
  buf.writeInt32LE(2835, 42);
  for (let y = 0; y < height; y++) {
    const dst = 54 + (height - 1 - y) * row;
    for (let x = 0; x < width; x++) {
      const src = (y * width + x) * 4;
      buf[dst + x * 3] = bgra[src];
      buf[dst + x * 3 + 1] = bgra[src + 1];
      buf[dst + x * 3 + 2] = bgra[src + 2];
    }
  }
  return buf;
}

function render(svg, width, height) {
  return new Promise((resolve, reject) => {
    const win = new BrowserWindow({
      width,
      height,
      show: false,
      frame: false,
      useContentSize: true,
      webPreferences: { offscreen: true, zoomFactor: 1 },
    });
    let loaded = false;
    win.webContents.setFrameRate(10);
    win.webContents.on("paint", (_e, _dirty, image) => {
      if (!loaded) return;
      loaded = false;
      const s = image.getSize();
      resolve(
        s.width === width && s.height === height
          ? image
          : image.resize({ width, height, quality: "best" }),
      );
      win.destroy();
    });
    const html = `<!doctype html><html><head><style>html,body{margin:0;background:#FAF9F5}svg{display:block}</style></head><body>${svg}</body></html>`;
    win.webContents.once("did-finish-load", () => {
      setTimeout(() => {
        loaded = true;
        win.webContents.invalidate();
      }, 400);
    });
    win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    setTimeout(() => reject(new Error("渲染超时")), 15000);
  });
}

app.disableHardwareAcceleration();
// 画完一张会关掉窗口，别让 Electron 因为「窗口全关了」就退出
app.on("window-all-closed", () => {});
app.whenReady().then(async () => {
  try {
    const side = toBmp(await render(sidebar, 164, 314));
    writeFileSync(join(dir, "installerSidebar.bmp"), side);
    writeFileSync(join(dir, "uninstallerSidebar.bmp"), side);
    writeFileSync(join(dir, "installerHeader.bmp"), toBmp(await render(header, 150, 57)));
    console.log("build/installerSidebar.bmp、uninstallerSidebar.bmp、installerHeader.bmp");
    app.exit(0);
  } catch (e) {
    console.error(e);
    app.exit(1);
  }
});
