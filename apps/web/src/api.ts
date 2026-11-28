import type { ClientMessage, ServerMessage } from "@vesper/server";

declare global {
  interface Window {
    /** Electron 预加载脚本注入；浏览器里打开时没有 */
    vesper?: { token: string; platform: string };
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

/** 桌面令牌继续由 Electron 注入。局域网设备只使用当前站点保存的配对令牌。 */
export const token: string = isLanClient
  ? readDeviceToken()
  : (window.vesper?.token ??
    (import.meta.env.DEV
      ? "dev"
      : (new URLSearchParams(location.hash.slice(1)).get("token") ?? "")));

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
    );
  return data as T;
}

export async function api<T>(
  path: string,
  init: { method?: string; body?: unknown; identifyClient?: boolean; signal?: AbortSignal } = {},
): Promise<T> {
  const clientId = init.identifyClient ? socket.clientId : null;
  const res = await fetch(path, {
    method: init.method ?? "GET",
    headers: {
      "x-vesper-token": token,
      ...(clientId ? { "x-vesper-client": clientId } : {}),
      ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    ...(init.signal ? { signal: init.signal } : {}),
  });
  return readApiResponse<T>(res);
}

export async function pairDevice(code: string) {
  const { token: deviceToken } = await readApiResponse<{ token: string }>(
    await fetch("/api/ipad/pair", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code }),
    }),
    "配对",
  );
  try {
    localStorage.setItem(DEVICE_TOKEN_KEY, deviceToken);
  } catch {
    throw new ApiError("无法保存设备令牌，请允许网站存储后回电脑上换一个口令。");
  }
}

type Listener = (m: ServerMessage) => void;

/** 和本地服务之间唯一的 WebSocket，断了自动重连。 */
class Socket {
  private ws: WebSocket | undefined;
  private readonly listeners = new Set<Listener>();
  private readonly connectionListeners = new Set<() => void>();
  private readonly queue: ClientMessage[] = [];
  private retry = 0;
  clientId: string | null = null;

  constructor() {
    if (!isLanClient || (token && !isPairingPage(location.pathname))) this.connect();
  }

  private connect() {
    if (leaving) return;
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(
      `${proto}://${location.host}/api/ws?token=${encodeURIComponent(token)}`,
    );
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 0;
      for (const notify of this.connectionListeners) notify();
      for (const m of this.queue.splice(0)) ws.send(JSON.stringify(m));
    };
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data as string) as ServerMessage;
      if (msg.type === "hello") this.clientId = msg.clientId;
      for (const l of this.listeners) l(msg);
    };
    ws.onclose = (event) => {
      this.clientId = null;
      for (const notify of this.connectionListeners) notify();
      if (isLanClient && event.code === 1008) {
        requirePairing();
        return;
      }
      // 浏览器不提供升级响应的 HTTP 状态。用普通请求确认令牌是否仍然有效。
      if (isLanClient) void api("/api/appearance").catch(() => {});
      const delay = Math.min(5000, 300 * 2 ** this.retry++);
      setTimeout(() => this.connect(), delay);
    };
  }

  send(m: ClientMessage) {
    if (isLanClient) return;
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
