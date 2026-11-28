import type { WebSocket } from "ws";

export type DataTopic = "bank" | "mistakes" | "score" | "practice" | "today" | "vocab" | "usage";

/** 服务端推给客户端的消息 */
export type ServerMessage =
  | { type: "chat.session"; requestId: string; sessionId: string }
  | { type: "chat.event"; requestId: string; event: import("@vesper/models").ChatEvent }
  /** 会话引擎的其他事件：控件、阶段切换、计划图、工具调用 */
  | { type: "session.event"; requestId: string; event: import("@vesper/agent").SessionEvent }
  | { type: "sessions.changed" }
  | { type: "appearance.changed" }
  | { type: "models.changed" }
  /** 题库、错题、拾星等数据变了：页面按 what 重新拉 */
  | { type: "data.changed"; what: DataTopic[] }
  /** 交卷判分的进度；done 之后成绩在 GET /api/practice/:id */
  | { type: "practice.progress"; setId: string; done: number; total: number; label: string }
  | { type: "practice.done"; setId: string; error?: string }
  | { type: "login.event"; event: LoginEvent };

/** 客户端发给服务端的消息 */
export type ClientMessage =
  | {
      type: "chat.send";
      requestId: string;
      sessionId?: string;
      text: string;
      /** 划词追问：开一条支线（新会话），主线 id、选中的那段、出自哪条回复 */
      branch?: { parentId: string; quote: string; fromMessageId?: string };
      /** 卷子照片等图片：先 POST /api/files 上传，这里放返回的路径 */
      images?: { path: string; mime: string }[];
      /** 文本附件（txt / md / csv），同样先上传 */
      files?: { path: string; mime: string; name: string }[];
    }
  | { type: "chat.stop"; requestId: string }
  /** 点了会话页上的按钮：「结算」「整理到笔记」 */
  | { type: "session.command"; requestId: string; sessionId: string; command: "settle" | "note" }
  /** 在控件里作答（选择题选项 / 确认问题选的那一项放 choice，填空和解答放 text） */
  | {
      type: "widget.answer";
      requestId: string;
      widgetId: string;
      choice?: string[];
      text?: string;
      /** 解答题手写 / 拍照的图片（先上传） */
      images?: { path: string; mime: string }[];
      /** 手写笔迹的矢量数据 */
      ink?: { strokes: number[][][]; width: number; height: number };
    };

export type LoginEvent =
  | { type: "auth_url"; url: string }
  | { type: "progress"; message: string }
  | { type: "need_code"; message: string }
  | { type: "done" }
  | { type: "error"; message: string };

const IPAD_TOPICS = new Set<DataTopic>(["bank", "mistakes", "score", "practice", "today"]);

/** 广播用来让本机窗口和配对设备上的练习保持一致。 */
export class Hub {
  private readonly clients = new Map<WebSocket, string | undefined>();

  add(ws: WebSocket, deviceId?: string) {
    this.clients.set(ws, deviceId);
    ws.on("close", () => this.clients.delete(ws));
  }

  disconnectDevice(id: string) {
    for (const [ws, deviceId] of this.clients) {
      if (deviceId === id) ws.close(1008, "device revoked");
    }
  }

  send(ws: WebSocket, msg: ServerMessage) {
    if (ws.readyState !== ws.OPEN) return;
    if (this.clients.get(ws)) {
      if (msg.type === "data.changed") {
        const what = msg.what.filter((topic) => IPAD_TOPICS.has(topic));
        if (what.length) ws.send(JSON.stringify({ type: msg.type, what }));
        return;
      }
      if (
        msg.type !== "appearance.changed" &&
        msg.type !== "practice.progress" &&
        msg.type !== "practice.done"
      )
        return;
    }
    ws.send(JSON.stringify(msg));
  }

  broadcast(msg: ServerMessage) {
    for (const ws of this.clients.keys()) this.send(ws, msg);
  }
}
