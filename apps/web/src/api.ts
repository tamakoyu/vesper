import type { ClientMessage, ServerMessage } from "@vesper/server";
import { createReloadGate } from "./reload-gate.ts";

declare global {
  interface Window {
    /** Electron 预加载脚本注入；浏览器里打开时没有 */
    vesper?: {
      token: string;
      platform: string;
      chooseFolder: () => Promise<string | null>;
      /** 下载并安装新版本，成功后夕星退出并重新打开；老版本的桌面壳没有 */
      installUpdate?: (req: unknown) => Promise<void>;
      onUpdateProgress?: (
        cb: (
          p: { phase: "download"; received: number; total: number } | { phase: "install" },
        ) => void,
      ) => () => void;
    };
  }
}

const DEVICE_TOKEN_KEY = "vesper-ipad-token";
export const isLanClient =
  !window.vesper && !["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
export const isPairingPage = (path: string) => path === "/pair" || path === "/re-pair";

function readDeviceToken() {
  try {
    return localStorage.getItem(DEVICE_TOKEN_KEY) ?? "";
  } catch {
    return "";
  }
}

/** 桌面令牌由 Electron 注入，局域网优先使用服务端下发的 cookie。 */
export const token: string = isLanClient
  ? readDeviceToken()
  : (window.vesper?.token ??
    (import.meta.env.DEV
      ? (import.meta.env.VITE_VESPER_TOKEN ?? "dev")
      : (new URLSearchParams(location.hash.slice(1)).get("token") ?? "")));

let useCookie = false;
let deviceCheck: Promise<boolean> | undefined;

export function checkDevice() {
  deviceCheck ??= (async () => {
    const probe = (headers?: HeadersInit) =>
      fetch("/api/appearance", { ...(headers ? { headers } : {}), cache: "no-store" });
    const response = await probe();
    useCookie = response.ok;
    if (response.status === 401) {
      if (!token) return false;
      const legacy = await probe({ "x-vesper-token": token });
      if (legacy.status === 401) return false;
      if (!legacy.ok) throw new ApiError(`连接电脑失败（${legacy.status}）`, legacy.status);
      // 旧版只存了 localStorage，服务端会在成功时补下发 cookie。
      useCookie = (await probe()).ok;
    } else if (!response.ok) {
      throw new ApiError(`连接电脑失败（${response.status}）`, response.status);
    }
    socket.start();
    return true;
  })().catch((error: unknown) => {
    deviceCheck = undefined;
    throw error;
  });
  return deviceCheck;
}

export const authHeaders = () =>
  isLanClient
    ? { "x-vesper-lan": "1", ...(!useCookie && token ? { "x-vesper-token": token } : {}) }
    : { "x-vesper-token": token };

export const resourceToken = () =>
  isLanClient && (useCookie || !token) ? "" : `?token=${encodeURIComponent(token)}`;

let leaving = false;
function requirePairing() {
  if (!isLanClient || leaving || isPairingPage(location.pathname)) return;
  leaving = true;
  try {
    if (localStorage.getItem(DEVICE_TOKEN_KEY) === token) localStorage.removeItem(DEVICE_TOKEN_KEY);
  } catch {}
  location.replace("/re-pair");
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly model = false,
  ) {
    super(message);
  }
}

export async function readApiResponse<T>(res: Response, action = "请求"): Promise<T> {
  if (res.status === 401) requirePairing();
  const data = await res.json().catch(() => ({}));
  if (!res.ok)
    throw new ApiError(
      (data as { error?: string }).error ?? `${action}失败（${res.status}）`,
      res.status,
      /\/api\/models(?:[/?]|$)/.test(res.url),
    );
  return data as T;
}

/** 计时覆盖响应正文。即使底层中止后仍未结束，保存队列也会释放。 */
export async function withRequestTimeout<T>(
  ms: number,
  action: string,
  run: (signal: AbortSignal) => Promise<T>,
  parent?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  if (parent?.aborted) cancel();
  else parent?.addEventListener("abort", cancel, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new ApiError(`${action}超时，请重试`));
      cancel();
    }, ms);
  });
  try {
    return await Promise.race([run(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener("abort", cancel);
  }
}

export async function api<T>(
  path: string,
  init: {
    method?: string;
    body?: unknown;
    identifyClient?: boolean;
    signal?: AbortSignal;
    timeoutMs?: number;
    action?: string;
  } = {},
): Promise<T> {
  const clientId = init.identifyClient ? socket.clientId : null;
  const send = async (signal?: AbortSignal) => {
    const res = await fetch(path, {
      method: init.method ?? "GET",
      headers: {
        ...authHeaders(),
        ...(clientId ? { "x-vesper-client": clientId } : {}),
        ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      ...(signal ? { signal } : {}),
    });
    return readApiResponse<T>(res);
  };
  return init.timeoutMs
    ? withRequestTimeout(init.timeoutMs, init.action ?? "请求", send, init.signal)
    : send(init.signal);
}

export async function pairDevice(code: string) {
  const { token: deviceToken } = await readApiResponse<{ token: string }>(
    await fetch("/api/ipad/pair", {
      method: "POST",
      headers: { "content-type": "application/json", "x-vesper-lan": "1" },
      body: JSON.stringify({ code }),
    }),
    "配对",
  );
  try {
    localStorage.setItem(DEVICE_TOKEN_KEY, deviceToken);
  } catch {
    // 内置浏览器可能限制 localStorage，随后仍可用服务端下发的 cookie 登录。
  }
}

type Listener = (m: ServerMessage) => void;

/** 和本地服务之间唯一的 WebSocket，断了自动重连。 */
const ENTRY_SCRIPT = 'script[type="module"][src]';
const RELOADED_FOR_KEY = "vesper-reloaded-for";
export const lanReload = createReloadGate((entry) => {
  try {
    // 刷新后还是旧页面（被缓存挡住）就不再刷，免得每次重连都刷。
    if (sessionStorage.getItem(RELOADED_FOR_KEY) === entry) return;
    sessionStorage.setItem(RELOADED_FOR_KEY, entry);
    location.reload();
  } catch {}
});
let versionCheck = 0;

/**
 * 电脑上的夕星更新、重启后，iPad 上一直开着的页面（尤其是主屏幕网页应用）还跑着旧代码，
 * 新加的按钮都看不到。每次连上电脑时比一下首页的入口脚本，换了就刷新一次。
 */
async function reloadIfUpdated() {
  const mine = document.querySelector(ENTRY_SCRIPT)?.getAttribute("src");
  if (!mine) return;
  const check = ++versionCheck;
  try {
    const html = await (await fetch("/", { cache: "no-store" })).text();
    const latest = new DOMParser()
      .parseFromString(html, "text/html")
      .querySelector(ENTRY_SCRIPT)
      ?.getAttribute("src");
    if (check === versionCheck && latest) lanReload.request(latest === mine ? undefined : latest);
  } catch {
    if (check === versionCheck) lanReload.changed();
  }
}

class Socket {
  private ws: WebSocket | undefined;
  private readonly listeners = new Set<Listener>();
  private readonly connectionListeners = new Set<() => void>();
  private readonly queue: ClientMessage[] = [];
  private retry = 0;
  clientId: string | null = null;
  ipadOnlineDevices = 0;

  constructor() {
    if (!isLanClient) this.start();
  }

  start() {
    if (!this.ws) this.connect();
  }

  reconnect() {
    if (this.ws?.readyState === WebSocket.CLOSED) this.connect();
  }

  private connect() {
    if (leaving) return;
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${proto}://${location.host}/api/ws${resourceToken()}`);
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 0;
      for (const notify of this.connectionListeners) notify();
      for (const m of this.queue.splice(0)) ws.send(JSON.stringify(m));
      if (isLanClient) void reloadIfUpdated();
    };
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data as string) as ServerMessage;
      if (msg.type === "hello") this.clientId = msg.clientId;
      if (msg.type === "ipad.presence") this.ipadOnlineDevices = msg.onlineDevices;
      for (const l of this.listeners) l(msg);
    };
    ws.onclose = (event) => {
      this.clientId = null;
      this.ipadOnlineDevices = 0;
      for (const notify of this.connectionListeners) notify();
      if (isLanClient && event.code === 1008) {
        requirePairing();
        return;
      }
      // 浏览器不提供升级响应的 HTTP 状态。用普通请求确认令牌是否仍然有效。
      if (isLanClient) void api("/api/appearance").catch(() => {});
      const delay = Math.min(5000, 300 * 2 ** this.retry++);
      setTimeout(() => {
        if (this.ws === ws) this.connect();
      }, delay);
    };
  }

  send(m: ClientMessage) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
    else this.queue.push(m);
  }

  on(l: Listener) {
    this.listeners.add(l);
    return () => {
      this.listeners.delete(l);
    };
  }

  isConnected = () => this.ws?.readyState === WebSocket.OPEN;

  onConnection = (listener: () => void) => {
    this.connectionListeners.add(listener);
    return () => {
      this.connectionListeners.delete(listener);
    };
  };
}

export const socket = new Socket();
if (isLanClient) lanReload.blockWhile(() => !socket.isConnected());

const sessionViewers = new Map<string, number>();
socket.on((message) => {
  if (message.type !== "hello") return;
  for (const sessionId of sessionViewers.keys())
    socket.send({
      type: "session.watch",
      sessionId,
      watching: true,
      supportsArrangement: true,
      visible: !document.hidden,
    });
});

export function watchSession(sessionId: string) {
  const count = sessionViewers.get(sessionId) ?? 0;
  sessionViewers.set(sessionId, count + 1);
  if (count === 0 && socket.isConnected())
    socket.send({
      type: "session.watch",
      sessionId,
      watching: true,
      supportsArrangement: true,
      visible: !document.hidden,
    });
  return () => {
    const remaining = (sessionViewers.get(sessionId) ?? 1) - 1;
    if (remaining) sessionViewers.set(sessionId, remaining);
    else {
      sessionViewers.delete(sessionId);
      if (socket.isConnected()) socket.send({ type: "session.watch", sessionId, watching: false });
    }
  };
}
