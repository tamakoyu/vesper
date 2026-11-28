import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { checkImages, IMAGE_TYPES, type ImageRef, type WidgetPayload } from "@vesper/agent";
import type { FastifyInstance } from "fastify";
import type { WebSocket } from "ws";
import type { Hub, PaperCloseReason, PaperJob, SessionPaper } from "../hub.ts";
import { validStrokes } from "../ink.ts";

const WIDTH = 1000;
const HEIGHT = 2400;
const RELAY_TIMEOUT = 10_000;
const NO_RECEIVER = "电脑上的会话页没开着";

interface Submission {
  id: string;
  socket: WebSocket;
  image: ImageRef;
  timer?: ReturnType<typeof setTimeout>;
}

export function paperRoutes(
  app: FastifyInstance,
  sqlite: DatabaseSync,
  hub: Hub,
  filesDir: string | undefined,
  answering: ReadonlySet<string>,
) {
  const drafts = new Map<string, PaperJob>();
  const watching = new Map<WebSocket, string>();
  let current: PaperJob | null = null;
  let submission: Submission | undefined;
  const findEssay = sqlite.prepare(
    `SELECT s.title, w.question_id, w.payload
       FROM widgets w JOIN sessions s ON s.id = w.session_id
      WHERE w.id = ? AND s.id = ? AND s.archived_from IS NULL
        AND w.kind = 'essay' AND w.status = 'open'`,
  );
  const figuresFor = sqlite.prepare(
    "SELECT path FROM question_assets WHERE question_id = ? AND kind = 'figure' ORDER BY ord, id",
  );

  function clearSubmission() {
    clearTimeout(submission?.timer);
    submission = undefined;
  }

  function failSubmission(id: string, error: string) {
    if (!current || submission?.id !== id) return;
    clearSubmission();
    hub.broadcast({ type: "paper.submit.failed", jobId: current.id, submissionId: id, error });
  }

  function close(reason: PaperCloseReason) {
    if (!current) return;
    const jobId = current.id;
    if (reason !== "submitted") drafts.set(current.widgetId, current);
    current = null;
    clearSubmission();
    hub.broadcast({ type: "paper.closed", jobId, reason });
  }

  app.get<{ Querystring: { sessionId?: string } }>("/api/paper", async (req, reply) => {
    reply.header("cache-control", "no-store");
    const { sessionId } = req.query;
    if (sessionId !== undefined) {
      if (req.ipadDeviceId) return reply.code(403).send({ error: "请在电脑上读取会话纸面" });
      return {
        job: current,
        drafts: [...drafts.values()].filter(
          (job) => job.sessionId === sessionId && job.widgetId !== current?.widgetId,
        ),
      } satisfies SessionPaper;
    }
    return current;
  });

  app.post<{ Body: { sessionId?: string; widgetId?: string } }>(
    "/api/paper",
    async (req, reply) => {
      const { sessionId, widgetId } = req.body ?? {};
      if (typeof sessionId !== "string" || typeof widgetId !== "string")
        return reply.code(400).send({ error: "缺少会话或控件" });
      const row = findEssay.get(widgetId, sessionId) as
        | { title: string; question_id: string | null; payload: string }
        | undefined;
      if (!row) return reply.code(404).send({ error: "找不到待作答的解答题" });
      if (answering.has(widgetId) || (current && answering.has(current.widgetId)))
        return reply.code(409).send({ error: "正在提交纸上作答" });
      if (current?.widgetId === widgetId) return current;
      const { stem } = JSON.parse(row.payload) as WidgetPayload;
      const figures = figuresFor.all(row.question_id).map(({ path }) => String(path));
      close("recalled");
      current = {
        id: randomUUID(),
        sessionId,
        widgetId,
        source: row.title,
        stem,
        figures,
        ink: drafts.get(widgetId)?.ink ?? {
          width: WIDTH,
          height: HEIGHT,
          strokes: [],
          redStrokes: [],
        },
        revision: 0,
      };
      hub.broadcast({ type: "paper.open", job: current });
      return current;
    },
  );

  app.put<{ Params: { id: string }; Body: { strokes?: unknown; redStrokes?: unknown } }>(
    "/api/paper/:id/ink",
    { bodyLimit: 16 * 1024 * 1024 },
    async (req, reply) => {
      if (!req.ipadDeviceId) return reply.code(403).send({ error: "请在 iPad 上写" });
      if (current?.id !== req.params.id)
        return reply.code(404).send({ error: "这道题已不在 iPad 上" });
      if (submission || answering.has(current.widgetId))
        return reply.code(409).send({ error: "正在提交纸上作答" });
      const { strokes, redStrokes = [] } = req.body ?? {};
      if (
        !validStrokes(strokes) ||
        strokes.some((stroke) => !stroke.length) ||
        !Array.isArray(redStrokes) ||
        redStrokes.length > strokes.length ||
        !redStrokes.every((i) => Number.isInteger(i) && i >= 0 && i < strokes.length)
      )
        return reply.code(400).send({ error: "笔迹格式不对或笔迹太多" });
      current.ink = { width: WIDTH, height: HEIGHT, strokes, redStrokes: [...new Set(redStrokes)] };
      const revision = ++current.revision;
      hub.broadcastLocal({
        type: "paper.ink",
        jobId: current.id,
        revision,
        strokes,
        redStrokes: current.ink.redStrokes,
      });
      return { revision };
    },
  );

  app.delete<{ Params: { id: string }; Body: { reason?: string } }>(
    "/api/paper/:id",
    async (req, reply) => {
      if (current?.id !== req.params.id)
        return reply.code(404).send({ error: "这道题已不在 iPad 上" });
      const reason = req.ipadDeviceId ? "left" : "recalled";
      if (req.body?.reason !== reason) return reply.code(400).send({ error: "关闭原因不对" });
      if (answering.has(current.widgetId))
        return reply.code(409).send({ error: "正在提交纸上作答" });
      close(reason);
      return { ok: true };
    },
  );

  app.post<{ Params: { id: string }; Body: { image?: ImageRef; revision?: number } }>(
    "/api/paper/:id/submit",
    async (req, reply) => {
      if (!req.ipadDeviceId) return reply.code(403).send({ error: "请从 iPad 转交作答" });
      if (current?.id !== req.params.id)
        return reply.code(404).send({ error: "这道题已不在 iPad 上" });
      if (submission || answering.has(current.widgetId))
        return reply.code(409).send({ error: "正在提交纸上作答" });
      const socket = [...watching].find(
        ([ws, sessionId]) => sessionId === current?.sessionId && ws.readyState === ws.OPEN,
      )?.[0];
      if (!socket) return reply.code(409).send({ error: NO_RECEIVER });
      if (req.body?.revision !== undefined && req.body.revision !== current.revision)
        return reply.code(409).send({ error: "笔迹已更新，请重新生成图片" });
      if (!current.ink.strokes.length) return reply.code(400).send({ error: "还没写答案" });
      let image: ImageRef;
      try {
        const ref = checkImages(filesDir, [req.body?.image])[0];
        const filename = ref && /^uploads\/[0-9a-f-]+\.([a-z]+)$/.exec(ref.path);
        if (!ref || !filename || IMAGE_TYPES[ref.mime] !== filename[1])
          throw new Error("作答图片路径或格式不对");
        image = ref;
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
      }
      const id = randomUUID();
      const timer = setTimeout(() => failSubmission(id, "电脑没有接收作答，请重试"), RELAY_TIMEOUT);
      timer.unref();
      submission = { id, socket, timer, image };
      hub.send(socket, {
        type: "paper.submit",
        jobId: current.id,
        submissionId: id,
        sessionId: current.sessionId,
        widgetId: current.widgetId,
        image,
        ink: current.ink,
      });
      return reply.code(202).send({ submissionId: id });
    },
  );

  return {
    watch(socket: WebSocket, sessionId: string | null) {
      if (sessionId) watching.set(socket, sessionId);
      else watching.delete(socket);
      if (submission?.timer && submission.socket === socket && sessionId !== current?.sessionId)
        failSubmission(submission.id, NO_RECEIVER);
    },
    answerInput(
      socket: WebSocket,
      widgetId: string,
      jobId?: string,
      submissionId?: string,
      revision?: number,
    ) {
      const job = current?.widgetId === widgetId ? current : null;
      if (jobId !== undefined && job?.id !== jobId) throw new Error("这道题已不在 iPad 上");
      if (revision !== undefined && job?.revision !== revision)
        throw new Error("笔迹已更新，请重新生成图片");
      if (!job || !submission) {
        if (submissionId !== undefined) throw new Error("这次作答转交已失效");
        return;
      }
      if (
        jobId !== job.id ||
        submissionId !== submission.id ||
        submission.socket !== socket ||
        !submission.timer
      )
        throw new Error("正在提交 iPad 上的作答");
      clearTimeout(submission.timer);
      delete submission.timer;
      return { images: [submission.image], ink: job.ink };
    },
    failSubmission,
    answered(widgetId: string) {
      drafts.delete(widgetId);
      if (current?.widgetId === widgetId) close("submitted");
    },
    prune() {
      const exists = sqlite.prepare("SELECT 1 FROM widgets WHERE id = ?");
      if (current && !exists.get(current.widgetId)) close("recalled");
      for (const widgetId of drafts.keys()) {
        if (!exists.get(widgetId)) drafts.delete(widgetId);
      }
    },
  };
}
