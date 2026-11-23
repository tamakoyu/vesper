import type { WebSocket } from "ws";

/** 服务端推给客户端的消息 */
export type ServerMessage =
  | { type: "chat.session"; requestId: string; sessionId: string }
  | { type: "chat.event"; requestId: string; event: import("@vesper/models").ChatEvent }
  | { type: "sessions.changed" }
  | { type: "appearance.changed" }
  | { type: "models.changed" }
  | { type: "login.event"; event: LoginEvent };

/** 客户端发给服务端的消息 */
export type ClientMessage =
  | { type: "chat.send"; requestId: string; sessionId?: string; text: string }
  | { type: "chat.stop"; requestId: string };

export type LoginEvent =
  | { type: "auth_url"; url: string }
  | { type: "progress"; message: string }
  | { type: "need_code"; message: string }
  | { type: "done" }
  | { type: "error"; message: string };

/** 所有连着的客户端（桌面窗口、以后的 iPad）。广播用来让多个窗口保持一致。 */
export class Hub {
  private readonly clients = new Set<WebSocket>();

  add(ws: WebSocket) {
    this.clients.add(ws);
    ws.on("close", () => this.clients.delete(ws));
  }

  send(ws: WebSocket, msg: ServerMessage) {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  }

  broadcast(msg: ServerMessage) {
    for (const ws of this.clients) this.send(ws, msg);
  }
}
