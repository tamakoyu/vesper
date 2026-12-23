import { randomUUID } from "node:crypto";
import type { ImageRef, TimerKind, TimerState } from "@vesper/agent";
import type { StudySetup } from "@vesper/core";
import type { WebSocket } from "ws";
import type { InkData } from "./ink.ts";
import { isNoteTool } from "./session-models.ts";

export type DataTopic =
  | "bank"
  | "mistakes"
  | "score"
  | "practice"
  | "today"
  | "vocab"
  | "usage"
  | "notes"
  | "solution";

export type PaperInk = InkData & { redStrokes: number[] };
/** 能发到全屏纸面上作答的控件 */
export type PaperKind = "choice" | "multi" | "blank" | "essay";
export interface PaperJob {
  id: string;
  questionId?: string | null;
  sessionId: string;
  widgetId: string;
  kind: PaperKind;
  stem: string;
  /** 选择题的选项，印在题干下面 */
  options: { key: string; text: string }[];
  /** 选择题在 iPad 上选了哪几个（还没提交） */
  choice: string[];
  figures: string[];
  source: string;
  ink: PaperInk;
  revision: number;
}

export interface SessionPaper {
  job: PaperJob | null;
  drafts: PaperJob[];
}

export type PaperCloseReason = "left" | "recalled" | "submitted";

/** 服务端推给客户端的消息 */
export type ServerMessage =
  | { type: "hello"; clientId: string }
  | { type: "chat.session"; requestId: string; sessionId: string }
  | {
      type: "chat.event";
      requestId: string;
      event: Exclude<import("@vesper/models").ChatEvent, { type: "tool_items" | "tool_start" }>;
    }
  /** 会话引擎的其他事件：控件、阶段切换、计划图、工具调用 */
  | { type: "session.event"; requestId: string; event: import("@vesper/agent").SessionEvent }
  | {
      type: "session.started";
      requestId: string;
      sessionId: string;
      baseSeq: number;
      command?: "note";
      settleWidgetId?: string;
      text?: string;
      images?: ImageRef[];
      files?: { path: string; mime: string; name: string }[];
    }
  | { type: "session.changed"; sessionId: string }
  /** 计时器：走着没有、走了多久、到时间了没有（H8） */
  | { type: "timer.state"; sessionId: string; state: TimerState | null }
  | { type: "study-timer.changed"; enabled: boolean }
  | { type: "sessions.changed" }
  | { type: "study-setup.changed" }
  | { type: "appearance.changed" }
  | { type: "models.changed" }
  /** 题库、错题、拾星等数据变了：页面按 what 重新拉 */
  | { type: "data.changed"; what: DataTopic[] }
  | { type: "practice.draft"; setId: string; by: string | null }
  | {
      type: "practice.state";
      setId: string;
      status: "doing" | "grading" | "abandoned";
      by: string | null;
    }
  /** 交卷判分的进度；done 之后成绩在 GET /api/practice/:id */
  | { type: "practice.progress"; setId: string; done: number; total: number; label: string }
  | { type: "practice.done"; setId: string; error?: string }
  | { type: "paper.presence"; connected: boolean }
  | { type: "ipad.presence"; onlineDevices: number }
  | { type: "paper.open"; job: PaperJob }
  | {
      type: "paper.ink";
      jobId: string;
      revision: number;
      strokes: number[][][];
      redStrokes: number[];
      choice: string[];
    }
  | { type: "paper.closed"; jobId: string; reason: PaperCloseReason }
  | { type: "paper.submit.failed"; jobId: string; submissionId: string; error: string }
  | { type: "login.event"; event: LoginEvent };

/** 客户端发给服务端的消息 */
export type ClientMessage =
  | {
      type: "chat.send";
      requestId: string;
      sessionId?: string;
      text: string;
      subject?: string;
      setup?: StudySetup | null;
      supportsArrangement?: boolean;
      paperForReview?: boolean;
      /** 划词追问：开一条支线（新会话），主线 id、选中的那段、出自哪条回复 */
      branch?: { parentId: string; quote: string; fromMessageId?: string };
      /** 卷子照片等图片：先 POST /api/files 上传，这里放返回的路径 */
      images?: { path: string; mime: string }[];
      /** 文本附件（txt / md / csv），同样先上传 */
      files?: { path: string; mime: string; name: string }[];
    }
  | { type: "chat.stop"; requestId: string; sessionId?: string }
  | {
      type: "session.watch";
      sessionId: string;
      watching: boolean;
      visible?: boolean;
      supportsArrangement?: boolean;
    }
  /** 会话页上的动静，计时器据此暂停和继续 */
  | { type: "timer.activity"; sessionId: string; kind: TimerKind }
  | { type: "timer.set"; sessionId: string; action: "pause" | "resume" | "reclaim" }
  /** 上一回合中途出错（接口或连接断了）：点「重试」让模型从断开的地方接着回，不重发学生的话 */
  | { type: "session.resume"; requestId: string; sessionId: string }
  /** 点了会话页上的按钮：「结算」「整理到笔记」 */
  | {
      type: "session.command";
      requestId: string;
      sessionId: string;
      command: "settle" | "note";
      settleWidgetId?: string;
    }
  /** 在控件里作答（选择题选项 / 确认问题选的那一项放 choice，填空和解答放 text） */
  | {
      type: "widget.answer";
      requestId: string;
      widgetId: string;
      arrangementVersion?: number;
      draw?: boolean;
      stepAction?: "explain" | "draw";
      skip?: boolean;
      /** 选了「不会」 */
      unknown?: boolean;
      choice?: string[];
      text?: string;
      /** 解答题手写 / 拍照的图片（先上传） */
      images?: { path: string; mime: string }[];
      /** 手写笔迹的矢量数据 */
      ink?: InkData;
      paperJobId?: string;
      paperRevision?: number;
    };

export type LoginEvent =
  | { type: "auth_url"; url: string }
  | { type: "progress"; message: string }
  | { type: "need_code"; message: string }
  | { type: "done" }
  | { type: "error"; message: string };

const IPAD_TOPICS = new Set<DataTopic>([
  "bank",
  "mistakes",
  "score",
  "practice",
  "today",
  "usage",
  "solution",
]);
const IPAD_MESSAGES = new Set<ServerMessage["type"]>([
  "hello",
  "appearance.changed",
  "chat.session",
  "chat.event",
  "session.started",
  "session.changed",
  "session.event",
  "timer.state",
  "study-timer.changed",
  "sessions.changed",
  "study-setup.changed",
  "practice.draft",
  "practice.state",
  "practice.progress",
  "practice.done",
  "paper.open",
  "paper.closed",
  "paper.submit.failed",
]);

/** 广播用来让本机窗口和配对设备上的练习保持一致。 */
export class Hub {
  private readonly clients = new Map<
    WebSocket,
    { deviceId: string | null; clientId: string; sessions: Set<string> }
  >();
  private readonly arrangementClients = new WeakSet<WebSocket>();
  enableArrangements(ws: WebSocket) {
    this.arrangementClients.add(ws);
  }
  private onlineDevices = 0;
  private readonly listeners = new Set<(msg: ServerMessage) => void>();

  /** 服务端自己也要跟着变化做事（桌面小组件）：每次广播都会收到一份 */
  onBroadcast(listener: (msg: ServerMessage) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  add(ws: WebSocket, deviceId: string | null = null) {
    const clientId = randomUUID();
    this.clients.set(ws, { deviceId, clientId, sessions: new Set() });
    ws.on("close", () => {
      this.clients.delete(ws);
      if (deviceId) this.publishIpadPresence();
    });
    this.send(ws, { type: "hello", clientId });
    if (deviceId) this.publishIpadPresence();
    else {
      this.send(ws, { type: "paper.presence", connected: this.onlineDevices > 0 });
      this.send(ws, { type: "ipad.presence", onlineDevices: this.onlineDevices });
    }
  }

  clientId(header: string | string[] | undefined, deviceId: string | null) {
    if (typeof header !== "string") return null;
    for (const [ws, client] of this.clients) {
      if (ws.readyState === ws.OPEN && client.deviceId === deviceId && client.clientId === header)
        return client.clientId;
    }
    return null;
  }

  publishIpadPresence() {
    const ids = new Set<string>();
    for (const [ws, { deviceId }] of this.clients) {
      if (deviceId && ws.readyState === ws.OPEN) ids.add(deviceId);
    }
    if (this.onlineDevices === ids.size) return;
    this.onlineDevices = ids.size;
    this.broadcastLocal({ type: "ipad.presence", onlineDevices: ids.size });
    this.broadcastLocal({ type: "paper.presence", connected: ids.size > 0 });
  }

  watchSession(ws: WebSocket, sessionId: string, watching: boolean) {
    const sessions = this.clients.get(ws)?.sessions;
    if (!sessions) return false;
    if (!watching) return sessions.delete(sessionId);
    if (sessions.has(sessionId) || sessions.size >= 8) return false;
    sessions.add(sessionId);
    return true;
  }

  watchesSession(ws: WebSocket, sessionId: string) {
    return this.clients.get(ws)?.sessions.has(sessionId) ?? false;
  }

  broadcastSession(sessionId: string, msg: ServerMessage, except?: WebSocket, localOnly = false) {
    for (const [ws, client] of this.clients) {
      if (ws !== except && client.sessions.has(sessionId) && (!localOnly || !client.deviceId))
        this.send(ws, msg);
    }
  }

  refreshTimers(stateFor: (sessionId: string) => TimerState | null) {
    const states = new Map<string, TimerState | null>();
    for (const [ws, client] of this.clients)
      for (const sessionId of client.sessions) {
        if (!states.has(sessionId)) {
          const state = stateFor(sessionId);
          states.set(sessionId, state?.sessionId === sessionId ? state : null);
        }
        this.send(ws, { type: "timer.state", sessionId, state: states.get(sessionId) ?? null });
      }
  }

  disconnectDevice(id: string) {
    for (const [ws, { deviceId }] of this.clients) {
      if (deviceId === id) ws.close(1008, "device revoked");
    }
    this.publishIpadPresence();
  }

  send(ws: WebSocket, msg: ServerMessage) {
    if (ws.readyState !== ws.OPEN) return;
    if (
      msg.type === "session.event" &&
      (msg.event.type === "arrangement_progress" ||
        (msg.event.type === "widget" && msg.event.widget.kind === "arrangement")) &&
      !this.arrangementClients.has(ws)
    )
      return;
    if (this.clients.get(ws)?.deviceId) {
      if (msg.type === "data.changed") {
        const what = msg.what.filter((topic) => IPAD_TOPICS.has(topic));
        if (what.length) ws.send(JSON.stringify({ type: msg.type, what }));
        return;
      }
      if (!IPAD_MESSAGES.has(msg.type)) return;
      if (msg.type === "session.started" && msg.files) {
        const { files: _files, ...start } = msg;
        ws.send(JSON.stringify(start));
        return;
      }
      if (
        msg.type === "session.event" &&
        (msg.event.type === "note_progress" ||
          (msg.event.type === "widget" && msg.event.widget.kind === "note") ||
          (msg.event.type === "tool" && isNoteTool(msg.event.name)) ||
          (msg.event.type === "working" && isNoteTool(msg.event.tool)))
      )
        return;
    }
    ws.send(JSON.stringify(msg));
  }

  broadcast(msg: ServerMessage) {
    for (const listener of this.listeners) listener(msg);
    for (const ws of this.clients.keys()) this.send(ws, msg);
  }

  broadcastLocal(msg: ServerMessage) {
    for (const [ws, { deviceId }] of this.clients) {
      if (deviceId === null) this.send(ws, msg);
    }
  }
}
