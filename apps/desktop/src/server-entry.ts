/**
 * 在 Electron 的 utilityProcess 里跑本地服务。
 * 密钥读写转给主进程（只有主进程能用 safeStorage / 系统钥匙串）。
 */
import type { SecretStore } from "@vesper/models";
import { startServer } from "@vesper/server";
import type { FigureResult, RenderFigure, ToMain, ToServer } from "./protocol.ts";

// utilityProcess 里 process.parentPort 是和主进程通信的端口
const port = (process as unknown as { parentPort: Electron.ParentPort }).parentPort;
const post = (m: ToMain) => port.postMessage(m);

let seq = 0;
const pending = new Map<
  number,
  { resolve: (v: string | undefined) => void; reject: (e: Error) => void }
>();

function secretCall(op: "keys" | "get" | "set" | "delete", key: string, value?: string) {
  const id = ++seq;
  return new Promise<string | undefined>((resolve, reject) => {
    pending.set(id, { resolve, reject });
    post({ type: "secret", id, op, key, ...(value !== undefined ? { value } : {}) });
  });
}

const pendingFigures = new Map<
  number,
  { resolve: (value: FigureResult) => void; reject: (error: Error) => void }
>();
const renderFigure: RenderFigure = (block) =>
  new Promise((resolve, reject) => {
    const id = ++seq;
    pendingFigures.set(id, { resolve, reject });
    post({ type: "render-figure", id, block });
  });

const secrets: SecretStore = {
  keys: async () => JSON.parse((await secretCall("keys", "")) ?? "[]"),
  get: (key) => secretCall("get", key),
  set: async (key, value) => {
    await secretCall("set", key, value);
  },
  delete: async (key) => {
    await secretCall("delete", key);
  },
};

port.on("message", async (e: { data: ToServer }) => {
  const msg = e.data;
  if (msg.type === "figure-result") {
    const p = pendingFigures.get(msg.id);
    pendingFigures.delete(msg.id);
    if ("error" in msg) p?.reject(new Error(msg.error));
    else p?.resolve(msg.result);
    return;
  }
  if (msg.type === "secret-result") {
    const p = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) p?.reject(new Error(msg.error));
    else p?.resolve(msg.value);
    return;
  }
  if (msg.type === "init") {
    try {
      const server = await startServer({
        dataDir: msg.dataDir,
        token: msg.token,
        webRoot: msg.webRoot,
        dev: msg.dev,
        setupPaths: msg.setupPaths,
        ...(msg.release ? { release: msg.release } : {}),
        ...(msg.widgetDir
          ? { widget: { dir: msg.widgetDir, reload: () => post({ type: "widget-reload" }) } }
          : {}),
        syncMomoOnStart: true,
        relaunch: () => post({ type: "transfer-relaunch" }),
        secrets,
        renderFigure,
        openExternal: (url) => post({ type: "open-external", url }),
      });
      post({ type: "ready", port: server.port });
    } catch (err) {
      post({ type: "fatal", message: (err as Error).stack ?? String(err) });
    }
  }
});
