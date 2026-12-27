import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  checkImages,
  IMAGE_TYPES,
  type ImageRef,
  type WidgetAnswer,
  type WidgetPayload,
} from "@vesper/agent";
import type { FastifyInstance } from "fastify";
import { appendLog } from "../diagnostic-log.ts";
import type { Hub, PaperCloseReason, PaperJob, PaperKind, SessionPaper } from "../hub.ts";
import { validStrokes } from "../ink.ts";
import { safeTrace, validTrace } from "../paper-trace.ts";

// 仅标识纸坐标系，笔迹可以超出此范围。
const WIDTH = 1400;
const HEIGHT = 2400;
export function paperRoutes(
  app: FastifyInstance,
  sqlite: DatabaseSync,
  hub: Hub,
  filesDir: string | undefined,
  sessionBusy: (sessionId: string) => boolean,
  answerBusy: (job: PaperJob) => boolean,
  submitAnswer: (job: PaperJob, answer: WidgetAnswer) => Promise<string>,
  onInk: (sessionId: string) => void,
  dataDir: string | undefined,
  version: string,
) {
  app.post("/api/paper/trace", { bodyLimit: 64 * 1024 }, async (req, reply) => {
    if (!validTrace(req.body)) return reply.code(400).send({ error: "纸面记录格式不对" });
    appendLog(dataDir, "paper-trace", {
      version,
      source: req.ipadDeviceId ? "ipad" : "web",
      ...safeTrace(req.body),
    });
    return { ok: true };
  });

  const drafts = new Map<string, PaperJob>();
  let current: PaperJob | null = null;
  let submitting = false;
  const findWidget = sqlite.prepare(
    `SELECT s.title, w.kind, w.question_id, w.payload
       FROM widgets w JOIN sessions s ON s.id = w.session_id
      WHERE w.id = ? AND s.id = ? AND s.archived_from IS NULL
        AND w.kind IN ('choice', 'multi', 'blank', 'essay') AND w.status = 'open'`,
  );
  const figuresFor = sqlite.prepare(
    "SELECT path FROM question_assets WHERE question_id = ? AND kind = 'figure' ORDER BY ord, id",
  );

  function close(reason: PaperCloseReason) {
    if (!current) return;
    const jobId = current.id;
    if (reason !== "submitted") drafts.set(current.widgetId, current);
    current = null;
    submitting = false;
    hub.broadcast({ type: "paper.closed", jobId, reason });
  }

  app.get<{ Querystring: { sessionId?: string } }>("/api/paper", async (req, reply) => {
    reply.header("cache-control", "no-store");
    const { sessionId } = req.query;
    if (sessionId !== undefined) {
      return {
        job: current,
        drafts: [...drafts.values()].filter(
          (job) => job.sessionId === sessionId && job.widgetId !== current?.widgetId,
        ),
      } satisfies SessionPaper;
    }
    return current;
  });

  /** 选项字母：只留这道题有的，单选最多一个；格式不对返回 null */
  function validChoice({ kind, options }: Pick<PaperJob, "kind" | "options">, raw: unknown) {
    if (!Array.isArray(raw)) return null;
    const keys = [...new Set(raw)].sort();
    if (!keys.every((key) => options.some((option) => option.key === key))) return null;
    if (keys.length > (kind === "multi" ? options.length : 1)) return null;
    return keys as string[];
  }

  app.post<{ Body: { sessionId?: string; widgetId?: string; choice?: unknown } }>(
    "/api/paper",
    async (req, reply) => {
      const { sessionId, widgetId } = req.body ?? {};
      if (typeof sessionId !== "string" || typeof widgetId !== "string")
        return reply.code(400).send({ error: "缺少会话或控件" });
      const row = findWidget.get(widgetId, sessionId) as
        | { title: string; kind: PaperKind; question_id: string | null; payload: string }
        | undefined;
      if (!row) return reply.code(404).send({ error: "找不到待作答的题" });
      if (sessionBusy(sessionId) || submitting || (current && answerBusy(current)))
        return reply.code(409).send({ error: "正在提交纸上作答" });
      if (current?.widgetId === widgetId) return current;
      const payload = JSON.parse(row.payload) as WidgetPayload;
      const { kind } = row;
      const options = kind === "choice" || kind === "multi" ? (payload.options ?? []) : [];
      const draft = drafts.get(widgetId);
      // 在卡片上已经点了的选项带进纸面
      const choice = validChoice({ kind, options }, req.body.choice ?? draft?.choice ?? []);
      if (!choice) return reply.code(400).send({ error: "选项不对" });
      const figures = figuresFor.all(row.question_id).map(({ path }) => String(path));
      close("recalled");
      current = {
        id: randomUUID(),
        questionId: row.question_id,
        sessionId,
        widgetId,
        source: row.title,
        kind,
        stem: payload.stem,
        options,
        choice,
        figures,
        ink: draft?.ink ?? {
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

  app.put<{
    Params: { id: string };
    Body: { strokes?: unknown; redStrokes?: unknown; choice?: unknown };
  }>("/api/paper/:id/ink", { bodyLimit: 16 * 1024 * 1024 }, async (req, reply) => {
    if (!req.ipadDeviceId) return reply.code(403).send({ error: "请在 iPad 上写" });
    if (current?.id !== req.params.id)
      return reply.code(404).send({ error: "这道题已不在 iPad 上" });
    if (submitting || answerBusy(current))
      return reply.code(409).send({ error: "正在提交纸上作答" });
    const { strokes, redStrokes = [] } = req.body ?? {};
    if (
      !validStrokes(strokes) ||
      !Array.isArray(redStrokes) ||
      redStrokes.length > strokes.length ||
      !redStrokes.every((i) => Number.isInteger(i) && i >= 0 && i < strokes.length)
    )
      return reply.code(400).send({ error: "笔迹格式不对或笔迹太多" });
    const choice = validChoice(current, req.body.choice ?? current.choice);
    if (!choice) return reply.code(400).send({ error: "选项不对" });
    current.choice = choice;
    current.ink = { width: WIDTH, height: HEIGHT, strokes, redStrokes: [...new Set(redStrokes)] };
    const revision = ++current.revision;
    onInk(current.sessionId);
    hub.broadcastLocal({
      type: "paper.ink",
      jobId: current.id,
      revision,
      strokes,
      redStrokes: current.ink.redStrokes,
      choice,
    });
    return { revision };
  });

  app.delete<{ Params: { id: string }; Body: { reason?: string } }>(
    "/api/paper/:id",
    async (req, reply) => {
      if (current?.id !== req.params.id)
        return reply.code(404).send({ error: "这道题已不在 iPad 上" });
      const reason = req.ipadDeviceId ? "left" : "recalled";
      if (req.body?.reason !== reason) return reply.code(400).send({ error: "关闭原因不对" });
      if (submitting || answerBusy(current))
        return reply.code(409).send({ error: "正在提交纸上作答" });
      close(reason);
      return { ok: true };
    },
  );

  app.post<{
    Params: { id: string };
    Body: { image?: ImageRef; revision?: number; unknown?: boolean };
  }>("/api/paper/:id/submit", async (req, reply) => {
    if (!req.ipadDeviceId) return reply.code(403).send({ error: "请从 iPad 提交作答" });
    if (current?.id !== req.params.id)
      return reply.code(404).send({ error: "这道题已不在 iPad 上" });
    if (submitting || sessionBusy(current.sessionId))
      return reply.code(409).send({ error: "会话正在处理消息" });
    if (req.body?.revision !== undefined && req.body.revision !== current.revision)
      return reply.code(409).send({ error: "笔迹已更新，请重新生成图片" });
    const choosing = current.kind === "choice" || current.kind === "multi";
    const written = current.ink.strokes.length > 0;
    const unknown = req.body?.unknown === true;
    if (!unknown && choosing && !current.choice.length)
      return reply.code(400).send({ error: "还没选答案" });
    if (!unknown && !choosing && !written) return reply.code(400).send({ error: "还没写答案" });
    const images: ImageRef[] = [];
    // 选择题和「不会」可以不打草稿
    if (written) {
      try {
        const ref = checkImages(filesDir, [req.body?.image])[0];
        const filename = ref && /^uploads\/[0-9a-f-]+\.([a-z]+)$/.exec(ref.path);
        if (!ref || !filename || IMAGE_TYPES[ref.mime] !== filename[1])
          throw new Error("作答图片路径或格式不对");
        images.push(ref);
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
      }
    }
    const job = current;
    const submissionId = randomUUID();
    submitting = true;
    const settle = (error: string) => {
      if (current?.id !== job.id) return;
      submitting = false;
      hub.broadcast({ type: "paper.submit.failed", jobId: job.id, submissionId, error });
    };
    const answer: WidgetAnswer = {
      ...(unknown ? { unknown } : choosing ? { choice: job.choice } : {}),
      ...(written ? { images, ink: job.ink } : {}),
    };
    void submitAnswer(job, answer).then(settle, (err: Error) => settle(err.message));
    return reply.code(202).send({ submissionId });
  });

  return {
    checkAnswer(widgetId: string, jobId?: string, revision?: number) {
      const job = current?.widgetId === widgetId ? current : null;
      if (jobId !== undefined && job?.id !== jobId) throw new Error("这道题已不在 iPad 上");
      if (revision !== undefined && job?.revision !== revision)
        throw new Error("笔迹已更新，请重新生成图片");
      if (job && submitting) throw new Error("正在提交 iPad 上的作答");
    },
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
