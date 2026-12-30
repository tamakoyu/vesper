/**
 * Electron 主进程：开窗口、菜单、在 utilityProcess 里起本地服务、用系统钥匙串保管密钥、
 * 在系统浏览器里打开外部链接（ChatGPT 登录页）。
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { errorLogger } from "@vesper/server/diagnostic-log";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  type MenuItemConstructorOptions,
  nativeTheme,
  shell,
  type UtilityProcess,
  utilityProcess,
} from "electron";
import { FigureRenderer } from "./figure-renderer.ts";
import type { ToMain, ToServer } from "./protocol.ts";
import { SafeSecretFile } from "./secrets.ts";
import { installUpdate, type UpdateRequest } from "./updater.ts";

const here = dirname(fileURLToPath(import.meta.url));
const dev = !app.isPackaged;
const mac = process.platform === "darwin";

// 数据目录固定叫 Vesper（显示名是「夕星」），见 docs/plan.md 第 1 节
app.setName("夕星");
// VESPER_DATA_DIR 用来在开发和测试时换一个目录，不碰真正的数据
const configuredDataDir = process.env.VESPER_DATA_DIR;
const dataDir = configuredDataDir
  ? resolve(configuredDataDir)
  : join(app.getPath("appData"), "Vesper");
const logError = errorLogger(dataDir, app.getVersion(), "main");
process.on("uncaughtExceptionMonitor", (error) => logError(error, "process"));
app.on("render-process-gone", (_event, _contents, details) => {
  if (details.reason !== "clean-exit") {
    const error = new Error(`${details.reason} (${details.exitCode})`);
    error.name = "RendererError";
    logError(error, "renderer");
  }
});
mkdirSync(dataDir, { recursive: true });
app.setPath("userData", dataDir);

const primaryInstance = app.requestSingleInstanceLock();
if (!primaryInstance) app.quit();
// 和 NSIS 安装器生成的快捷方式使用同一个应用 ID。
if (process.platform === "win32") app.setAppUserModelId("io.github.tamakoyu.vesper");

const token = randomBytes(24).toString("base64url");
const secrets = new SafeSecretFile(join(dataDir, "secrets.json"));
let server: UtilityProcess | undefined;
let serverPort: number | undefined;
let win: BrowserWindow | undefined;
let figures: FigureRenderer | undefined;

// 系统小组件（widget/VesperWidget.swift）只认正式的数据目录；换了数据目录的测试实例不碰它
const widgetReload = join(dirname(process.execPath), "vesper-widget-reload");
const hasWidget = mac && !configuredDataDir && existsSync(widgetReload);

/** 只放行网页和 Obsidian（「整理到笔记」写完后在 Obsidian 里打开） */
function openExternal(url: string) {
  const obsidian = /^obsidian:\/\/open\?/.test(url);
  if (!obsidian && !/^https?:\/\//.test(url)) return;
  void shell.openExternal(url).catch(() => {
    const message = obsidian
      ? "打不开 Obsidian。请确认已安装并启动过 Obsidian，然后重试。"
      : "打不开系统浏览器。请检查系统的默认浏览器设置，然后重试。";
    dialog.showErrorBox("夕星", message);
  });
}

function startServer(): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = utilityProcess.fork(join(here, "server.mjs"), [], {
      serviceName: "夕星本地服务",
      stdio: "inherit",
    });
    server = child;
    const send = (m: ToServer) => child.postMessage(m);
    child.on("message", (m: ToMain) => {
      if (m.type === "ready") resolve(m.port);
      else if (m.type === "fatal") reject(new Error(m.message));
      else if (m.type === "render-figure") {
        const reply = (msg: ToServer) => {
          if (child === server && !quitting) send(msg);
        };
        if (!figures || quitting) {
          reply({ type: "figure-result", id: m.id, error: "出图窗口不可用" });
          return;
        }
        figures.render(m.block).then(
          (result) => reply({ type: "figure-result", id: m.id, result }),
          () => reply({ type: "figure-result", id: m.id, error: "讲解图没画出来" }),
        );
      } else if (m.type === "open-external") {
        openExternal(m.url);
      } else if (m.type === "widget-reload") {
        // 失败也没关系：小组件自己每 15 分钟会重读一次
        if (hasWidget) execFile(widgetReload, () => undefined);
      } else if (m.type === "transfer-relaunch") {
        if (quitting) return;
        quitting = true;
        // 先等旧服务释放 SQLite 和文件句柄，再把单实例锁交给新进程。
        child.once("exit", () => {
          app.relaunch();
          app.releaseSingleInstanceLock();
          app.quit();
        });
        child.kill();
      } else if (m.type === "secret") {
        const op =
          m.op === "keys"
            ? secrets.keys().then((keys) => JSON.stringify(keys))
            : m.op === "get"
              ? secrets.get(m.key)
              : m.op === "set"
                ? secrets.set(m.key, m.value ?? "").then(() => undefined)
                : secrets.delete(m.key).then(() => undefined);
        op.then(
          (value) =>
            send({ type: "secret-result", id: m.id, ...(value !== undefined ? { value } : {}) }),
          (err: Error) => send({ type: "secret-result", id: m.id, error: err.message }),
        );
      }
    });
    child.on("exit", (code) => {
      server = undefined;
      if (serverPort === undefined) reject(new Error(`本地服务启动失败（退出码 ${code}）`));
      else if (!quitting) {
        dialog.showErrorBox("夕星", `本地服务意外退出（退出码 ${code}），请重新打开夕星。`);
        app.quit();
      }
    });
    const setupHome = dev ? process.env.VESPER_SETUP_HOME : undefined;
    const release = dev
      ? undefined
      : {
          current: app.getVersion(),
          ...(process.env.VESPER_RELEASE_REPO ? { repo: process.env.VESPER_RELEASE_REPO } : {}),
        };
    send({
      type: "init",
      dataDir,
      token,
      webRoot: join(here, "..", "web"),
      dev,
      setupPaths: setupHome
        ? {
            documentsDir: join(setupHome, "Documents"),
            downloadsDir: join(setupHome, "Downloads"),
            obsidianConfig: join(setupHome, "obsidian.json"),
            learnHarnessDir: join(setupHome, "learnharness"),
          }
        : {
            documentsDir: app.getPath("documents"),
            downloadsDir: app.getPath("downloads"),
          },
      ...(release ? { release } : {}),
      ...(hasWidget ? { widgetDir: join(dataDir, "widget") } : {}),
    });
  });
}

function createWindow(port: number) {
  // 不跟随系统深色：滚动条、表单控件、右键菜单都按浅色画
  nativeTheme.themeSource = "light";
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 720,
    minHeight: 600,
    title: "夕星",
    show: false,
    // 三套主题都是浅色（docs/plan.md 6.3）；窗口等页面按上次的主题画好第一帧才显示，这里只是兜底的默认主题底色
    backgroundColor: "#faf9f5",
    titleBarStyle: mac ? "hiddenInset" : "default",
    ...(mac ? { trafficLightPosition: { x: 16, y: 16 } } : {}),
    ...(process.platform === "win32" ? { icon: join(here, "icon.ico") } : {}),
    // Windows / Linux 不显示 File、Edit 那一行菜单栏；快捷键照常，按 Alt 可以临时调出来
    ...(mac ? {} : { autoHideMenuBar: true }),
    webPreferences: {
      preload: join(here, "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      additionalArguments: [`--vesper-token=${token}`],
    },
  });
  const origin = `http://127.0.0.1:${port}`;
  figures = new FigureRenderer(port, (options) => new BrowserWindow(options));
  win.once("ready-to-show", () => win?.show());
  // 外部链接一律交给系统浏览器，窗口本身只显示本地服务的页面
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (e, url) => {
    if (!url.startsWith(`${origin}/`)) {
      e.preventDefault();
      openExternal(url);
    }
  });
  win.on("closed", () => {
    win = undefined;
    // Windows 关掉主窗口就要能触发 window-all-closed。
    figures?.dispose();
    figures = undefined;
  });
  win.loadURL(`${origin}/`);
}

// 左栏「更新」按钮：下载、校验、安装后退出，由安装脚本或安装程序重新打开新版本
ipcMain.handle("update:install", async (event, req: UpdateRequest) => {
  const origin = `http://127.0.0.1:${serverPort}`;
  if (
    !win ||
    event.sender !== win.webContents ||
    event.senderFrame !== win.webContents.mainFrame ||
    !event.senderFrame?.url.startsWith(`${origin}/`)
  )
    throw new Error("无法在这个页面更新");
  const sender = event.sender;
  await installUpdate(req, {
    repo: process.env.VESPER_RELEASE_REPO?.trim() || "tamakoyu/vesper",
    progress: (p) => {
      if (!sender.isDestroyed()) sender.send("update:progress", p);
    },
    quit: () => setTimeout(() => app.quit(), 300),
  }).catch((error: unknown) => {
    logError(error, "update:install");
    throw error;
  });
});

ipcMain.handle("setup:choose-folder", async (event) => {
  const origin = `http://127.0.0.1:${serverPort}`;
  if (
    !win ||
    event.sender !== win.webContents ||
    event.senderFrame !== win.webContents.mainFrame ||
    !event.senderFrame?.url.startsWith(`${origin}/`)
  )
    throw new Error("无法在这个页面选择文件夹");
  const result = await dialog.showOpenDialog(win, {
    title: "选择文件夹",
    properties: ["openDirectory"],
  });
  return result.canceled ? null : (result.filePaths[0] ?? null);
});

function buildMenu() {
  const template: MenuItemConstructorOptions[] = [
    ...(mac ? [{ role: "appMenu" as const }] : []),
    { role: "fileMenu" },
    { role: "editMenu" },
    {
      label: "显示",
      submenu: [
        { role: "reload", label: "重新载入" },
        ...(dev ? [{ role: "toggleDevTools" as const, label: "开发者工具" }] : []),
        { type: "separator" },
        { role: "resetZoom", label: "实际大小" },
        { role: "zoomIn", label: "放大" },
        { role: "zoomOut", label: "缩小" },
        { type: "separator" },
        { role: "togglefullscreen", label: "全屏" },
      ],
    },
    { role: "windowMenu" },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

let quitting = false;
app.on("before-quit", () => {
  quitting = true;
  figures?.dispose();
  server?.kill();
});

app.on("second-instance", () => {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  } else if (serverPort) {
    createWindow(serverPort);
  }
});

app.on("window-all-closed", () => {
  if (!mac) app.quit();
});

app.on("activate", () => {
  if (!win && serverPort) createWindow(serverPort);
});

if (primaryInstance) {
  app.whenReady().then(async () => {
    buildMenu();
    try {
      serverPort = await startServer();
      createWindow(serverPort);
    } catch (err) {
      dialog.showErrorBox("夕星启动失败", (err as Error).message);
      app.quit();
    }
  });
}
