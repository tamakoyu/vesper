import type { ClientMessage, ServerMessage } from "@vesper/server";

declare global {
  interface Window {
    /** Electron 预加载脚本注入；浏览器里打开时没有 */
    vesper?: { token: string; platform: string };
  }
}

/** 本机接口的令牌：桌面窗口由 Electron 注入；开发时固定为 dev；iPad 以后从配对二维码带过来。 */
export const token: string =
  window.vesper?.token ??
  (import.meta.env.DEV ? "dev" : (new URLSearchParams(location.hash.slice(1)).get("token") ?? ""));

export class ApiError extends Error {}

export async function api<T>(
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<T> {
  const res = await fetch(path, {
    method: init.method ?? "GET",
    headers: {
      "x-vesper-token": token,
      ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok)
    throw new ApiError((data as { error?: string }).error ?? `请求失败（${res.status}）`);
  return data as T;
}

type Listener = (m: ServerMessage) => void;

/** 和本地服务之间唯一的 WebSocket，断了自动重连。 */
class Socket {
  private ws: WebSocket | undefined;
  private readonly listeners = new Set<Listener>();
  private readonly queue: ClientMessage[] = [];
  private retry = 0;

  constructor() {
    this.connect();
  }

  private connect() {
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(
      `${proto}://${location.host}/api/ws?token=${encodeURIComponent(token)}`,
    );
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 0;
      for (const m of this.queue.splice(0)) ws.send(JSON.stringify(m));
    };
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data as string) as ServerMessage;
      for (const l of this.listeners) l(msg);
    };
    ws.onclose = () => {
      const delay = Math.min(5000, 300 * 2 ** this.retry++);
      setTimeout(() => this.connect(), delay);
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
}

export const socket = new Socket();
