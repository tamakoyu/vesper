import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  SessionEngine,
  SessionEvent,
  StudyTimer,
  TimerKind,
  WidgetAnswer,
} from "@vesper/agent";
import { isStudySetup, studySetupMessage } from "@vesper/core";
import type { WebSocket } from "ws";
import type { ClientMessage, Hub, PaperJob, PaperKind, ServerMessage } from "./hub.ts";
import { validInk } from "./ink.ts";
import type { paperRoutes } from "./routes/paper.ts";
import type { SessionModels } from "./session-models.ts";

const IPAD_MESSAGES = new Set<ClientMessage["type"]>([
  "session.watch",
  "timer.activity",
  "timer.set",
  "chat.send",
  "chat.stop",
  "widget.answer",
  "session.command",
  "session.resume",
]);

/** 能发到 iPad 纸面上的控件：答完要收掉纸面 */
const PAPER_KINDS = new Set<string>(["choice", "multi", "blank", "essay"] satisfies PaperKind[]);

const TIMER_KINDS = new Set<TimerKind>(["input", "view", "hidden", "leave"]);

type Start = Extract<ServerMessage, { type: "session.started" }>;
type Stream = Extract<ServerMessage, { type: "chat.event" | "session.event" }>;
type Turn = {
  start: Start;
  stream: Stream[];
  sender: WebSocket | undefined;
  abort: AbortController;
  localOnly: boolean;
  paperWidgetId: string | undefined;
};

export function sessionChannel(
  sqlite: DatabaseSync,
  hub: Hub,
  engine: SessionEngine,
  models: SessionModels,
  paper: ReturnType<typeof paperRoutes>,
  timer: StudyTimer,
) {
  const turns = new Map<string, Turn>();
  const pending = new Map<AbortController, string | undefined>();
  const occupied = () => [
    ...turns.keys(),
    ...[...pending.values()].filter((id) => id !== undefined),
  ];
  const findSession = sqlite.prepare("SELECT 1 FROM sessions WHERE id = ?");
  const lastSeq = sqlite.prepare("SELECT max(seq) AS seq FROM messages WHERE session_id = ?");
  const findWidget = sqlite.prepare("SELECT session_id, kind FROM widgets WHERE id = ?");

  function begin(
    sessionId: string,
    requestId: string,
    abort: AbortController,
    sender: WebSocket | undefined,
    options: {
      input?: Pick<Start, "text" | "images" | "files">;
      localOnly?: boolean;
      settleWidgetId?: string;
      paperWidgetId?: string | undefined;
      newSession?: boolean;
    } = {},
  ) {
    const turn: Turn = {
      start: {
        type: "session.started",
        sessionId,
        requestId,
        // 新会话的第一条消息已和会话一起写入，流式视图仍从这条消息开始。
        baseSeq: options.newSession ? -1 : Number(lastSeq.get(sessionId)?.seq ?? -1),
        ...(options.localOnly ? { command: "note" as const } : {}),
        ...(options.settleWidgetId ? { settleWidgetId: options.settleWidgetId } : {}),
        ...options.input,
      },
      stream: [],
      sender,
      abort,
      localOnly: options.localOnly ?? false,
      paperWidgetId: options.paperWidgetId,
    };
    turns.set(sessionId, turn);
    if (!turn.localOnly) timer.busy(sessionId, true);
    hub.broadcastSession(sessionId, turn.start, sender, turn.localOnly);
    return turn;
  }

  function streamEvent(
    requestId: string,
    event: Exclude<SessionEvent, { type: "session" | "study_setup" }>,
  ): Stream {
    if (
      event.type === "text" ||
      event.type === "thinking" ||
      event.type === "error" ||
      event.type === "done"
    )
      return { type: "chat.event", requestId, event };
    return { type: "session.event", requestId, event };
  }

  async function run(
    events: AsyncIterable<SessionEvent>,
    requestId: string,
    abort: AbortController,
    sender: WebSocket | undefined,
    turn: Turn | undefined,
    options: {
      input?: Pick<Start, "text" | "images" | "files">;
      paperWidgetId?: string;
      parentId?: string;
    },
  ) {
    function publish(message: Stream) {
      if (sender) hub.send(sender, message);
      if (turn) {
        turn.stream.push(message);
        hub.broadcastSession(turn.start.sessionId, message, sender, turn.localOnly);
      }
    }
    let failure = "作答未提交，请重试";
    try {
      for await (const event of events) {
        if (event.type === "session") {
          if (sender)
            hub.send(sender, { type: "chat.session", requestId, sessionId: event.sessionId });
          turn = begin(event.sessionId, requestId, abort, sender, {
            ...(options.input ? { input: options.input } : {}),
            newSession: true,
          });
          hub.broadcast({ type: "sessions.changed" });
          if (options.parentId)
            hub.broadcastSession(options.parentId, {
              type: "session.changed",
              sessionId: options.parentId,
            });
          continue;
        }
        if (event.type === "study_setup") {
          const changed = { type: "session.changed", sessionId: event.sessionId } as const;
          if (sender) hub.send(sender, changed);
          hub.broadcastSession(event.sessionId, changed, sender);
          hub.broadcastSession(event.sessionId, {
            type: "timer.state",
            sessionId: event.sessionId,
            state: timer.state(event.sessionId),
          });
          hub.broadcast({ type: "study-setup.changed" });
          continue;
        }
        if (event.type === "error") failure = event.message;
        if (turn && (event.type === "phase" || event.type === "plan"))
          timer.locationChanged(turn.start.sessionId);
        publish(streamEvent(requestId, event));
        if (
          event.type === "widget" &&
          turn &&
          event.widget.status === "open" &&
          PAPER_KINDS.has(event.widget.kind)
        )
          timer.questionShown(turn.start.sessionId, event.widget.id);
        if (
          event.type === "widget" &&
          event.widget.id === options.paperWidgetId &&
          event.widget.status === "answered"
        )
          paper.answered(event.widget.id);
      }
    } catch (err) {
      failure = (err as Error).message;
      publish(streamEvent(requestId, { type: "error", message: failure }));
    } finally {
      if (turn) {
        const { sessionId } = turn.start;
        turns.delete(sessionId);
        if (!turn.localOnly) {
          const rootId = timer.busy(sessionId, false);
          if (rootId) void timer.checkDue(rootId).catch(() => {});
        }
        const changed = { type: "session.changed", sessionId } as const;
        if (sender) hub.send(sender, changed);
        hub.broadcastSession(sessionId, changed, sender);
      }
      pending.delete(abort);
      hub.broadcast({ type: "sessions.changed" });
    }
    return failure;
  }

  return {
    busy: (sessionId: string) => turns.has(sessionId),
    busySessions: occupied,
    answerBusy: (job: PaperJob) => turns.get(job.sessionId)?.paperWidgetId === job.widgetId,
    close: () => {
      for (const abort of pending.keys()) abort.abort();
    },
    continueArrangement(sessionId: string, ipad: boolean) {
      const requestId = randomUUID();
      const abort = new AbortController();
      pending.set(abort, undefined);
      const turn = begin(sessionId, requestId, abort, undefined);
      const execute = () =>
        run(
          engine.resume(sessionId, { signal: abort.signal }),
          requestId,
          abort,
          undefined,
          turn,
          {},
        );
      void (ipad ? models.withoutNotes(execute) : execute());
      return requestId;
    },
    async submitPaper(job: PaperJob, answer: WidgetAnswer) {
      const requestId = randomUUID();
      const abort = new AbortController();
      pending.set(abort, undefined);
      const turn = begin(job.sessionId, requestId, abort, undefined, {
        paperWidgetId: job.widgetId,
      });
      return models.withoutNotes(() =>
        run(
          engine.answer(job.widgetId, answer, { signal: abort.signal }),
          requestId,
          abort,
          undefined,
          turn,
          { paperWidgetId: job.widgetId },
        ),
      );
    },
    attach(socket: WebSocket, deviceId: string | null) {
      hub.add(socket, deviceId);
      const viewer = randomUUID();
      const running = new Map<string, AbortController>();
      socket.on("close", () => {
        timer.disconnect(viewer);
        for (const abort of running.values()) abort.abort();
      });
      socket.on("message", async (raw: Buffer) => {
        let msg: ClientMessage;
        try {
          msg = JSON.parse(raw.toString());
        } catch {
          return;
        }
        if (!msg || typeof msg !== "object") return;
        if (
          deviceId &&
          (!IPAD_MESSAGES.has(msg.type) ||
            (msg.type === "session.command" && msg.command !== "settle") ||
            (msg.type === "chat.send" && msg.files?.length))
        ) {
          socket.close(1003, "device message not allowed");
          return;
        }
        if (
          (msg.type === "chat.send" || msg.type === "session.watch") &&
          msg.supportsArrangement === true
        )
          hub.enableArrangements(socket);
        if (msg.type === "timer.activity") {
          if (
            typeof msg.sessionId === "string" &&
            hub.watchesSession(socket, msg.sessionId) &&
            TIMER_KINDS.has(msg.kind)
          )
            timer.activity(msg.sessionId, viewer, msg.kind);
          return;
        }
        if (msg.type === "timer.set") {
          if (
            typeof msg.sessionId === "string" &&
            hub.watchesSession(socket, msg.sessionId) &&
            (msg.action === "pause" || msg.action === "resume" || msg.action === "reclaim") &&
            timer.state(msg.sessionId)?.sessionId === msg.sessionId
          )
            timer.set(msg.sessionId, msg.action);
          return;
        }
        if (msg.type === "session.watch") {
          if (
            typeof msg.sessionId !== "string" ||
            msg.sessionId.length > 128 ||
            (msg.watching === true && !findSession.get(msg.sessionId)) ||
            !hub.watchSession(socket, msg.sessionId, msg.watching === true)
          )
            return;
          timer.activity(
            msg.sessionId,
            viewer,
            msg.watching ? (msg.visible === false ? "hidden" : "view") : "leave",
          );
          if (!msg.watching) return;
          const state = timer.state(msg.sessionId);
          hub.send(socket, {
            type: "timer.state",
            sessionId: msg.sessionId,
            state: state?.sessionId === msg.sessionId ? state : null,
          });
          const turn = turns.get(msg.sessionId);
          if (turn && turn.sender !== socket && (!turn.localOnly || !deviceId)) {
            hub.send(socket, turn.start);
            for (const message of turn.stream) hub.send(socket, message);
          }
          return;
        }
        if (msg.type === "chat.stop") {
          const own = running.get(msg.requestId);
          if (own) own.abort();
          else if (typeof msg.sessionId === "string" && hub.watchesSession(socket, msg.sessionId)) {
            const turn = turns.get(msg.sessionId);
            if (turn?.start.requestId === msg.requestId && (!turn.localOnly || !deviceId))
              turn.abort.abort();
          }
          return;
        }
        if (
          msg.type !== "chat.send" &&
          msg.type !== "widget.answer" &&
          msg.type !== "session.command" &&
          msg.type !== "session.resume"
        )
          return;
        const { requestId } = msg;
        if (typeof requestId !== "string" || requestId.length > 200 || running.has(requestId))
          return;
        const widget =
          msg.type === "widget.answer" ? findWidget.get(String(msg.widgetId)) : undefined;
        const sessionId = msg.type === "widget.answer" ? widget?.session_id : msg.sessionId;
        const paperWidgetId =
          msg.type === "widget.answer" && PAPER_KINDS.has(String(widget?.kind))
            ? msg.widgetId
            : undefined;
        try {
          if (typeof sessionId === "string" && turns.has(sessionId))
            throw new Error("会话正在处理消息");
          if (msg.type === "chat.send" && msg.setup !== undefined && !isStudySetup(msg.setup))
            throw new Error("学习设置无效");
          if (msg.type === "widget.answer") {
            if (deviceId && widget?.kind === "note") throw new Error("不能从 iPad 操作笔记");
            paper.checkAnswer(msg.widgetId, msg.paperJobId, msg.paperRevision);
          }
          if (msg.type === "session.resume") {
            if (typeof sessionId !== "string") throw new Error("会话不存在");
            const why = await engine.prepareResume(sessionId);
            if (why) throw new Error(why);
            if (turns.has(sessionId)) throw new Error("会话正在处理消息");
          }
        } catch (err) {
          hub.send(
            socket,
            streamEvent(requestId, { type: "error", message: (err as Error).message }),
          );
          return;
        }
        const abort = new AbortController();
        pending.set(
          abort,
          msg.type === "chat.send" && !msg.sessionId ? msg.branch?.parentId : undefined,
        );
        running.set(requestId, abort);
        const localOnly = msg.type === "session.command" && msg.command === "note";
        const settleWidgetId =
          msg.type === "session.command" && localOnly && typeof msg.settleWidgetId === "string"
            ? msg.settleWidgetId
            : "";
        const input =
          msg.type === "chat.send"
            ? {
                text:
                  msg.sessionId && msg.setup !== undefined
                    ? studySetupMessage(msg.setup)
                    : typeof msg.text === "string"
                      ? msg.text.trim()
                      : "",
                ...(msg.images ? { images: msg.images } : {}),
                ...(msg.files ? { files: msg.files } : {}),
              }
            : undefined;
        const turn =
          typeof sessionId === "string"
            ? begin(sessionId, requestId, abort, socket, {
                ...(input ? { input } : {}),
                localOnly,
                ...(settleWidgetId ? { settleWidgetId } : {}),
                paperWidgetId,
              })
            : undefined;
        // 重试删掉了出错留下的半截回复：发起的窗口也按服务端的起点重新接（别的窗口 begin 时已经收到）
        if (msg.type === "session.resume" && turn) hub.send(socket, turn.start);
        const opts = { signal: abort.signal };
        const events =
          msg.type === "session.resume"
            ? engine.resume(msg.sessionId, opts)
            : msg.type === "session.command"
              ? engine.command(
                  {
                    sessionId: msg.sessionId,
                    name: msg.command,
                    ...(settleWidgetId ? { settleWidgetId } : {}),
                  },
                  opts,
                )
              : msg.type === "chat.send"
                ? engine.send(
                    {
                      sessionId: msg.sessionId,
                      supportsArrangement: msg.supportsArrangement === true,
                      paperForReview: msg.paperForReview === true,
                      text: input?.text ?? "",
                      ...(!msg.sessionId &&
                      typeof msg.subject === "string" &&
                      ["数学", "408", "英语", "政治"].includes(msg.subject)
                        ? { subject: msg.subject }
                        : {}),
                      ...(msg.setup !== undefined ? { setup: msg.setup } : {}),
                      ...(msg.branch && !msg.sessionId ? { branch: msg.branch } : {}),
                      ...(input?.images ? { images: input.images } : {}),
                      ...(input?.files ? { files: input.files } : {}),
                    },
                    opts,
                  )
                : engine.answer(
                    msg.widgetId,
                    {
                      ...(msg.arrangementVersion !== undefined
                        ? { arrangementVersion: msg.arrangementVersion }
                        : {}),
                      ...(msg.draw === true ? { draw: true } : {}),
                      ...(msg.stepAction === "explain" || msg.stepAction === "draw"
                        ? { stepAction: msg.stepAction }
                        : {}),
                      ...(msg.skip === true ? { skip: true } : {}),
                      ...(msg.unknown === true ? { unknown: true } : {}),
                      ...(msg.choice ? { choice: msg.choice } : {}),
                      ...(msg.text ? { text: msg.text } : {}),
                      ...(msg.images ? { images: msg.images } : {}),
                      ...(msg.images?.length && validInk(msg.ink) ? { ink: msg.ink } : {}),
                    },
                    opts,
                  );
        try {
          const execute = () =>
            run(events, requestId, abort, socket, turn, {
              ...(input ? { input } : {}),
              ...(paperWidgetId ? { paperWidgetId } : {}),
              ...(msg.type === "chat.send" && msg.branch ? { parentId: msg.branch.parentId } : {}),
            });
          await (deviceId ? models.withoutNotes(execute) : execute());
        } finally {
          running.delete(requestId);
        }
      });
    },
  };
}
