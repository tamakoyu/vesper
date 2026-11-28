import { createReadStream, existsSync } from "node:fs";
import { basename, join } from "node:path";
import fastifyStatic from "@fastify/static";
import fastifyWebsocket from "@fastify/websocket";
import {
  checkVault,
  IMAGE_TYPES,
  listNotes,
  MAX_IMAGE_BYTES,
  MAX_TEXT_BYTES,
  resolveFile,
  SessionEngine,
  saveImage,
  saveTextFile,
  TEXT_TYPES,
} from "@vesper/agent";
import { ANSWER_RESULTS, type AnswerResult, normalizeAppearance } from "@vesper/core";
import { type Database, SettingsRepo } from "@vesper/db";
import {
  COMPATIBLE_PRESETS,
  type CompatibleProviderConfig,
  discoverModels,
  type ModelRef,
  ModelService,
  type SecretStore,
  SLOTS,
  type SlotConfig,
} from "@vesper/models";
import Fastify, { type FastifyInstance } from "fastify";
import { ChatService } from "./chat.ts";
import { type ClientMessage, type DataTopic, Hub, type LoginEvent } from "./hub.ts";
import { validInk } from "./ink.ts";
import { allowedIpadRoute, IpadConnections, ipadRoutes, PAIR_PATH } from "./ipad.ts";
import { allowedLanHost } from "./lan.ts";
import { appendModelTrace, writeModelUsage } from "./model-usage.ts";
import { bankRoutes } from "./routes/bank.ts";
import type { Ctx } from "./routes/ctx.ts";
import { englishRoutes } from "./routes/english.ts";
import { mistakeRoutes } from "./routes/mistakes.ts";
import { paperRoutes } from "./routes/paper.ts";
import { practiceRoutes } from "./routes/practice.ts";
import { skyRoutes } from "./routes/sky.ts";
import { specialtyRoutes } from "./routes/specialty.ts";
import { todayRoutes } from "./routes/today.ts";
import { quotaKey, usageRoutes } from "./routes/usage.ts";

export interface AppOptions {
  database: Database;
  secrets: SecretStore;
  /** 每次启动随机生成；客户端必须带上，防止别的网页或程序调本机接口 */
  token: string;
  /** 前端构建产物目录。不传就只提供接口（开发时前端由 Vite 提供） */
  webRoot?: string;
  /** 在系统浏览器里打开链接（ChatGPT 登录页） */
  openExternal?: (url: string) => void;
  /** 开发模式：带上不联网的假模型 */
  dev?: boolean;
  /** 桌面应用冷启动后在后台同步墨墨 */
  syncMomoOnStart?: boolean;
  /** 数据目录下的 files/：学生发来的图片存这里（不传就不能发图片） */
  filesDir?: string;
  /** 数据目录：relabel/ 工作库、勘误清单、整库备份 */
  dataDir?: string;
  logger?: boolean;
}

export interface App {
  fastify: FastifyInstance;
  models: ModelService;
  hub: Hub;
  ipad: IpadConnections;
}

const ALLOWED_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

export async function createApp(opts: AppOptions): Promise<App> {
  const settings = new SettingsRepo(opts.database.db);
  const hub = new Hub();
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 2 * 1024 * 1024 });
  const ipad = new IpadConnections(app, opts.database.sqlite, settings);
  const traceDir = process.env.VESPER_TRACE_MODEL === "1" ? opts.dataDir : undefined;
  const models = new ModelService({
    secrets: opts.secrets,
    compatible: await settings.get<CompatibleProviderConfig[]>("models.compatible", []),
    withFaux: opts.dev ?? false,
    onUsage: async (record) => {
      try {
        await writeModelUsage(opts.database, record);
        hub.broadcast({ type: "data.changed", what: ["usage"] });
      } catch (err) {
        app.log.warn({ err }, "模型用量记录失败");
      }
    },
    // 订阅额度：存进设置，重启后浮层里还能看到上次的
    onQuota: (q) => {
      settings
        .set(quotaKey(q.provider), q)
        .then(() => hub.broadcast({ type: "data.changed", what: ["usage"] }))
        .catch(() => app.log.warn("订阅额度保存失败"));
    },
    ...(traceDir
      ? {
          onTrace: (record) => {
            try {
              appendModelTrace(traceDir, record);
            } catch {
              app.log.warn("模型请求留档失败");
            }
          },
        }
      : {}),
  });
  const chat = new ChatService(opts.database);
  const engine = new SessionEngine({
    database: opts.database,
    models,
    settings,
    ...(opts.filesDir ? { filesDir: opts.filesDir } : {}),
  });

  // 监听入口决定令牌类型，Host 校验用于防 DNS 重绑定。
  app.decorateRequest("ipadDeviceId", null);
  app.addHook("onRequest", async (req, reply) => {
    const host = req.headers.host;
    const route = req.routeOptions.url;
    const isApi = route?.startsWith("/api/") || req.url.startsWith("/api/");
    const query = req.query as { token?: string };
    if (!ipad.lan.isRequest(req.raw)) {
      if (!ALLOWED_HOSTS.has((host ?? "").replace(/:\d+$/, "")))
        return reply.code(403).send({ error: "host not allowed" });
      if (isApi && (req.headers["x-vesper-token"] ?? query.token) !== opts.token)
        return reply.code(401).send({ error: "unauthorized" });
      return;
    }

    const port = ipad.lan.port;
    if (port === undefined || !allowedLanHost(host, port, ipad.lan.network))
      return reply.code(403).send({ error: "host not allowed" });
    reply.header("referrer-policy", "no-referrer");
    // 页面和静态资源用于启动配对流程，应用的数据接口一律鉴权。
    const publicFrontend =
      !route || route === "/" || route === "/index.html" || route.startsWith("/assets/");
    if (!isApi && publicFrontend && (req.method === "GET" || req.method === "HEAD")) return;
    reply.header("cache-control", "no-store");
    if (req.method === "POST" && route === PAIR_PATH) return;
    // 浏览器 WebSocket 和图片元素不能带自定义请求头。
    const queryToken = route === "/api/ws" || route === "/api/files/*" ? query.token : undefined;
    const id = ipad.authenticate(req.headers["x-vesper-token"] ?? queryToken);
    if (!id) return reply.code(401).send({ error: "unauthorized" });
    if (!allowedIpadRoute(req.method, route))
      return reply.code(403).send({ error: "interface not allowed" });
    req.ipadDeviceId = id;
    ipad.markSeen(id);
  });

  app.addHook("preClose", () => ipad.close());
  await app.register(fastifyWebsocket);

  ipadRoutes(app, ipad, opts.database.sqlite, hub);

  app.get("/api/health", async () => ({ ok: true }));

  // ── 外观 ──
  app.get("/api/appearance", async () => normalizeAppearance(await settings.get("appearance")));
  app.put("/api/appearance", async (req) => {
    const value = normalizeAppearance(req.body);
    await settings.set("appearance", value);
    hub.broadcast({ type: "appearance.changed" });
    return value;
  });

  // ── 模型 ──
  app.get("/api/models", async () => ({
    slotDefs: SLOTS,
    slots: await settings.get<SlotConfig>("models.slots", {}),
    providers: await models.listProviders(),
    presets: COMPATIBLE_PRESETS,
    secretsError: await models.secretsError(),
  }));

  app.put("/api/models/slots", async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, ModelRef | null>;
    const slots = await settings.get<SlotConfig>("models.slots", {});
    for (const s of SLOTS) {
      if (!(s.id in body)) continue;
      const ref = body[s.id];
      if (ref === null) delete slots[s.id];
      else if (ref && typeof ref.provider === "string" && typeof ref.model === "string") {
        if (!models.getModel(ref))
          return reply.code(400).send({ error: `找不到模型 ${ref.provider}/${ref.model}` });
        if (!(await models.isUsable(ref)))
          return reply.code(400).send({ error: `现在的登录方式用不了 ${ref.model}` });
        // 思考等级只留这个模型支持的；换了模型、新模型没有这一档就去掉（用模型默认）
        const supported = (await models.listProviders())
          .find((p) => p.id === ref.provider)
          ?.models.find((m) => m.id === ref.model)?.thinking;
        const thinking =
          ref.thinking && supported?.includes(ref.thinking) && supported.length > 1
            ? ref.thinking
            : undefined;
        slots[s.id] = {
          provider: ref.provider,
          model: ref.model,
          ...(thinking ? { thinking } : {}),
        };
      }
    }
    await settings.set("models.slots", slots);
    hub.broadcast({ type: "models.changed" });
    return slots;
  });

  app.put<{ Params: { id: string }; Body: { key?: string } }>(
    "/api/models/providers/:id/key",
    async (req, reply) => {
      try {
        await models.setApiKey(req.params.id, req.body?.key ?? "");
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
      }
      hub.broadcast({ type: "models.changed" });
      return { ok: true };
    },
  );

  // 测试连接：优先测槽位里正在用的这个提供商的模型
  app.post<{ Params: { id: string } }>("/api/models/providers/:id/test", async (req) => {
    const slots = await settings.get<SlotConfig>("models.slots", {});
    const prefer = SLOTS.map((s) => slots[s.id]).find((r) => r?.provider === req.params.id)?.model;
    return models.testConnection(req.params.id, prefer);
  });

  app.delete<{ Params: { id: string } }>("/api/models/providers/:id/credential", async (req) => {
    await models.logout(req.params.id);
    hub.broadcast({ type: "models.changed" });
    return { ok: true };
  });

  // 加接口前按地址和 Key 读出可用模型；Key 只用于这次请求，不保存
  app.post<{ Body: { baseUrl?: string; key?: string } }>(
    "/api/models/compatible/discover",
    async (req, reply) => {
      try {
        return { models: await discoverModels(req.body?.baseUrl ?? "", req.body?.key ?? "") };
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
      }
    },
  );

  // 自定义 OpenAI 兼容接口
  app.post<{ Body: Partial<CompatibleProviderConfig> }>(
    "/api/models/compatible",
    async (req, reply) => {
      const b = req.body ?? {};
      const name = (b.name ?? "").trim();
      const baseUrl = (b.baseUrl ?? "").trim().replace(/\/+$/, "");
      const list = (b.models ?? [])
        .map((m) => ({ ...m, id: (m.id ?? "").trim() }))
        .filter((m) => m.id);
      if (!name || !/^https?:\/\//.test(baseUrl) || list.length === 0) {
        return reply
          .code(400)
          .send({ error: "要填名字、以 http(s):// 开头的地址，和至少一个模型名" });
      }
      const all = await settings.get<CompatibleProviderConfig[]>("models.compatible", []);
      const cfg: CompatibleProviderConfig = {
        id: `custom-${Date.now().toString(36)}`,
        name,
        baseUrl,
        models: list,
      };
      all.push(cfg);
      await settings.set("models.compatible", all);
      models.setCompatible(all);
      hub.broadcast({ type: "models.changed" });
      return cfg;
    },
  );

  // 自动识别按模型名推测能否看图、能否思考，猜错了在这里改
  app.patch<{
    Params: { id: string };
    Body: { model?: string; vision?: boolean; reasoning?: boolean };
  }>("/api/models/compatible/:id/models", async (req, reply) => {
    const all = await settings.get<CompatibleProviderConfig[]>("models.compatible", []);
    const cfg = all.find((c) => c.id === req.params.id);
    const m = cfg?.models.find((x) => x.id === req.body?.model);
    if (!m) return reply.code(404).send({ error: "找不到这个模型" });
    if (typeof req.body.vision === "boolean") m.vision = req.body.vision;
    if (typeof req.body.reasoning === "boolean") m.reasoning = req.body.reasoning;
    await settings.set("models.compatible", all);
    models.setCompatible(all);
    hub.broadcast({ type: "models.changed" });
    return { ok: true };
  });

  app.delete<{ Params: { id: string } }>("/api/models/compatible/:id", async (req) => {
    const all = (await settings.get<CompatibleProviderConfig[]>("models.compatible", [])).filter(
      (c) => c.id !== req.params.id,
    );
    await settings.set("models.compatible", all);
    await models.logout(req.params.id);
    models.setCompatible(all);
    // 删掉指向它的槽位
    const slots = await settings.get<SlotConfig>("models.slots", {});
    for (const s of SLOTS) if (slots[s.id]?.provider === req.params.id) delete slots[s.id];
    await settings.set("models.slots", slots);
    hub.broadcast({ type: "models.changed" });
    return { ok: true };
  });

  // ChatGPT 订阅登录：进度通过 WebSocket 广播（login.event）
  type LoginState = { abort: AbortController; submitCode?: (code: string) => void };
  let login: LoginState | undefined;
  const loginEvent = (event: LoginEvent) => hub.broadcast({ type: "login.event", event });

  app.post("/api/models/chatgpt/login", async (_req, reply) => {
    if (login) return reply.code(409).send({ error: "已经在登录了" });
    const abort = new AbortController();
    const current: LoginState = { abort };
    login = current;
    models
      .loginChatGPT({
        signal: abort.signal,
        notify: (e) => {
          if (e.type === "auth_url") {
            opts.openExternal?.(e.url);
            loginEvent({ type: "auth_url", url: e.url });
          } else if (e.type === "progress" || e.type === "info") {
            loginEvent({ type: "progress", message: e.message });
          }
        },
        prompt: (p) =>
          new Promise<string>((resolve, reject) => {
            if (p.type !== "manual_code") {
              reject(new Error(`不支持的登录步骤：${p.type}`));
              return;
            }
            current.submitCode = resolve;
            loginEvent({ type: "need_code", message: p.message });
            p.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          }),
      })
      .then(() => {
        loginEvent({ type: "done" });
        hub.broadcast({ type: "models.changed" });
      })
      .catch((err: Error) => {
        loginEvent({ type: "error", message: abort.signal.aborted ? "已取消登录" : err.message });
      })
      .finally(() => {
        if (login === current) login = undefined;
      });
    return { started: true };
  });

  app.post<{ Body: { code?: string } }>("/api/models/chatgpt/code", async (req, reply) => {
    if (!login?.submitCode) return reply.code(409).send({ error: "现在不需要粘贴地址" });
    login.submitCode((req.body?.code ?? "").trim());
    return { ok: true };
  });

  app.post("/api/models/chatgpt/cancel", async () => {
    login?.abort.abort();
    return { ok: true };
  });

  // ── 会话 ──
  const busySessions = new Map<AbortController, string>();
  const widgetLookup = opts.database.sqlite.prepare(
    "SELECT session_id, kind FROM widgets WHERE id = ?",
  );
  const answeringEssays = new Set<string>();
  const paper = paperRoutes(app, opts.database.sqlite, hub, opts.filesDir, answeringEssays);
  app.get("/api/sessions", async () => chat.listSessions());
  app.patch<{ Params: { id: string }; Body: { title?: string } }>(
    "/api/sessions/:id",
    async (req, reply) => {
      const title = typeof req.body?.title === "string" ? req.body.title.trim() : "";
      if (!title || title.length > 120)
        return reply.code(400).send({ error: "请输入 1–120 字的会话名称" });
      if (!chat.renameSession(req.params.id, title))
        return reply.code(404).send({ error: "会话不存在" });
      hub.broadcast({ type: "sessions.changed" });
      hub.broadcast({ type: "data.changed", what: ["today", "mistakes"] });
      return { title };
    },
  );
  app.get<{ Params: { id: string } }>("/api/sessions/:id/messages", async (req) =>
    chat.getMessages(req.params.id),
  );
  app.get<{ Params: { id: string } }>("/api/sessions/:id", async (req, reply) => {
    const view = await engine.getSession(req.params.id);
    return view ?? reply.code(404).send({ error: "会话不存在" });
  });
  // 纠正判分：AI 判错了，学生改成自己认为对的结果（作答记录和错题本跟着改，拾星重算）
  app.post<{ Params: { id: string }; Body: { result?: string; row?: string } }>(
    "/api/widgets/:id/correct",
    async (req, reply) => {
      const result = req.body?.result as AnswerResult;
      if (!ANSWER_RESULTS.includes(result)) return reply.code(400).send({ error: "结果不对" });
      try {
        return await engine.correct(
          req.params.id,
          result,
          typeof req.body?.row === "string" ? req.body.row : undefined,
        );
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
      }
    },
  );
  // 图片：上传原始字节（Content-Type 是图片类型），返回存放路径；会话里发消息、作答时带上这个路径
  app.addContentTypeParser(
    /^image\//,
    { parseAs: "buffer", bodyLimit: MAX_IMAGE_BYTES },
    (_req, body, done) => done(null, body),
  );
  // 文本附件（txt / md / csv）用原始字节上传：Content-Type 是 application/octet-stream，
  // 真正的类型和文件名放在 x-vesper-mime / x-vesper-name（文件名做过 encodeURIComponent）
  app.addContentTypeParser(
    "application/octet-stream",
    { parseAs: "buffer", bodyLimit: MAX_TEXT_BYTES },
    (_req, body, done) => done(null, body),
  );
  app.post("/api/files", { bodyLimit: MAX_IMAGE_BYTES }, async (req, reply) => {
    if (!opts.filesDir) return reply.code(400).send({ error: "没有配置文件目录" });
    const header = (k: string) => String(req.headers[k] ?? "");
    const mime = (header("x-vesper-mime") || header("content-type")).split(";")[0]?.trim() ?? "";
    if (!Buffer.isBuffer(req.body)) return reply.code(400).send({ error: "不是文件" });
    if (req.ipadDeviceId && !Object.hasOwn(IMAGE_TYPES, mime))
      return reply.code(403).send({ error: "局域网设备只能上传图片" });
    try {
      if (TEXT_TYPES[mime]) {
        let name = header("x-vesper-name");
        try {
          name = decodeURIComponent(name);
        } catch {}
        return saveTextFile(opts.filesDir, req.body, mime, name);
      }
      return saveImage(opts.filesDir, req.body, mime);
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  });
  app.get<{ Params: { "*": string } }>("/api/files/*", async (req, reply) => {
    const rel = req.params["*"];
    const full = opts.filesDir ? resolveFile(opts.filesDir, rel) : null;
    const ext = rel.split(".").pop() ?? "";
    const image = Object.entries(IMAGE_TYPES).find(([, e]) => e === ext)?.[0];
    if (req.ipadDeviceId && !image)
      return reply.code(403).send({ error: "局域网设备只能读取图片" });
    const text = Object.entries(TEXT_TYPES).find(([, e]) => e === ext)?.[0];
    const mime = image ?? (text ? `${text}; charset=utf-8` : undefined);
    if (!full || !mime || !existsSync(full)) return reply.code(404).send({ error: "找不到" });
    if (!req.ipadDeviceId) reply.header("cache-control", "private, max-age=31536000, immutable");
    return reply.header("content-type", mime).send(createReadStream(full));
  });

  // 结算：改评估时预览拾星变化；确认后写进结算记录
  app.post<{ Params: { id: string }; Body: { results?: unknown } }>(
    "/api/widgets/:id/settle-preview",
    async (req, reply) => {
      try {
        return await engine.previewSettle(req.params.id, req.body?.results);
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
      }
    },
  );
  app.post<{ Params: { id: string }; Body: { results?: unknown } }>(
    "/api/widgets/:id/settle",
    async (req, reply) => {
      try {
        return await engine.confirmSettle(req.params.id, req.body?.results);
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
      }
    },
  );

  // 整理到笔记：草稿上的操作（换位置 / 放弃 / 恢复 / 写入）
  app.post<{ Params: { id: string }; Body: { action?: string; from?: string; to?: string } }>(
    "/api/widgets/:id/note",
    async (req, reply) => {
      const action = req.body?.action;
      if (action !== "move" && action !== "discard" && action !== "restore" && action !== "write")
        return reply.code(400).send({ error: "不认识的操作" });
      try {
        return await engine.noteAction(req.params.id, {
          action,
          ...(req.body?.from ? { from: req.body.from } : {}),
          ...(req.body?.to ? { to: req.body.to } : {}),
        });
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
      }
    },
  );

  // 笔记库：位置（Obsidian 仓库）、里面有几篇笔记、有没有《笔记格式规范》、在 Obsidian 里打开
  const vaultInfo = async () => {
    const vaultPath = (await settings.get<string>("notes.vaultPath")) ?? "";
    if (!vaultPath) return { vaultPath, ok: false, error: "还没设置", notes: 0, hasSpec: false };
    try {
      const root = checkVault(vaultPath);
      return {
        vaultPath,
        ok: true,
        notes: listNotes(root).length,
        hasSpec: existsSync(join(root, "笔记规范/笔记格式规范.md")),
      };
    } catch (err) {
      return { vaultPath, ok: false, error: (err as Error).message, notes: 0, hasSpec: false };
    }
  };
  app.get("/api/notes/settings", vaultInfo);
  app.put<{ Body: { vaultPath?: string } }>("/api/notes/settings", async (req, reply) => {
    const p = String(req.body?.vaultPath ?? "").trim();
    try {
      if (p) checkVault(p);
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
    await settings.set("notes.vaultPath", p);
    return vaultInfo();
  });
  app.get("/api/notes/list", async (_req, reply) => {
    try {
      return listNotes(checkVault(await settings.get<string>("notes.vaultPath")));
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  });
  app.post<{ Body: { path?: string } }>("/api/notes/open", async (req, reply) => {
    const vaultPath = await settings.get<string>("notes.vaultPath");
    if (!vaultPath) return reply.code(400).send({ error: "还没设置笔记库" });
    const file = String(req.body?.path ?? "").replace(/\.md$/i, "");
    const url = `obsidian://open?vault=${encodeURIComponent(basename(vaultPath))}&file=${encodeURIComponent(file)}`;
    opts.openExternal?.(url);
    return { url, opened: !!opts.openExternal };
  });

  // 划词追问：把支线的结论并入主线（插一条引用消息，不触发回复）；撤销时删掉那条
  app.post<{ Params: { id: string } }>("/api/sessions/:id/merge", async (req, reply) => {
    try {
      return await engine.mergeBranch(req.params.id);
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  });
  app.delete<{ Params: { messageId: string } }>("/api/merges/:messageId", async (req, reply) => {
    try {
      return await engine.unmergeBranch(req.params.messageId);
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  });
  app.delete<{ Params: { id: string } }>("/api/sessions/:id", async (req, reply) => {
    try {
      chat.deleteSession(req.params.id, busySessions.values());
    } catch (err) {
      return reply.code(409).send({ error: (err as Error).message });
    }
    paper.prune();
    hub.broadcast({ type: "sessions.changed" });
    hub.broadcast({ type: "data.changed", what: ["today", "mistakes"] });
    return { ok: true };
  });

  // ── WebSocket：流式回复 + 广播 ──
  app.get("/api/ws", { websocket: true }, (socket, req) => {
    if (req.ipadDeviceId) {
      if (!ipad.activeDevice(req.ipadDeviceId)) {
        socket.close(1008);
        return;
      }
      hub.add(socket, req.ipadDeviceId);
      // 配对设备只接收允许的通知，作答通过 HTTP。
      socket.on("message", () => socket.close(1003, "device messages not allowed"));
      return;
    }
    hub.add(socket);
    const running = new Map<string, AbortController>();
    socket.on("close", () => {
      paper.watch(socket, null);
      for (const a of running.values()) a.abort();
    });
    socket.on("message", async (raw: Buffer) => {
      let msg: ClientMessage;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "paper.watch") {
        if (msg.sessionId === null || typeof msg.sessionId === "string")
          paper.watch(socket, msg.sessionId);
        return;
      }
      if (msg.type === "chat.stop") {
        running.get(msg.requestId)?.abort();
        return;
      }
      if (
        msg.type !== "chat.send" &&
        msg.type !== "widget.answer" &&
        msg.type !== "session.command"
      )
        return;
      const { requestId } = msg;
      const widget = msg.type === "widget.answer" ? widgetLookup.get(String(msg.widgetId)) : null;
      const essayId =
        msg.type === "widget.answer" && widget?.kind === "essay" ? msg.widgetId : null;
      let relayed: ReturnType<typeof paper.answerInput>;
      try {
        if (msg.type === "widget.answer") {
          if (essayId && answeringEssays.has(essayId)) throw new Error("正在提交这道解答题");
          relayed = paper.answerInput(
            socket,
            msg.widgetId,
            msg.paperJobId,
            msg.paperSubmissionId,
            msg.paperRevision,
          );
        }
      } catch (err) {
        hub.send(socket, {
          type: "chat.event",
          requestId,
          event: { type: "error", message: (err as Error).message },
        });
        return;
      }
      if (essayId) answeringEssays.add(essayId);
      const abort = new AbortController();
      running.set(requestId, abort);
      const sessionId =
        msg.type === "widget.answer"
          ? widget?.session_id
          : msg.type === "chat.send"
            ? (msg.sessionId ?? msg.branch?.parentId)
            : msg.sessionId;
      if (typeof sessionId === "string") busySessions.set(abort, sessionId);
      const events =
        msg.type === "session.command"
          ? engine.command(
              { sessionId: msg.sessionId, name: msg.command },
              { signal: abort.signal },
            )
          : msg.type === "chat.send"
            ? engine.send(
                {
                  sessionId: msg.sessionId,
                  text: msg.text ?? "",
                  ...(msg.branch && !msg.sessionId ? { branch: msg.branch } : {}),
                  ...(msg.images ? { images: msg.images } : {}),
                  ...(msg.files ? { files: msg.files } : {}),
                },
                { signal: abort.signal },
              )
            : engine.answer(
                msg.widgetId,
                relayed ?? {
                  ...(msg.choice ? { choice: msg.choice } : {}),
                  ...(msg.text ? { text: msg.text } : {}),
                  ...(msg.images ? { images: msg.images } : {}),
                  ...(msg.images?.length && validInk(msg.ink) ? { ink: msg.ink } : {}),
                },
                { signal: abort.signal },
              );
      let answerError = "电脑没有接收作答，请重试";
      try {
        for await (const event of events) {
          if (event.type === "session") {
            busySessions.set(abort, event.sessionId);
            hub.send(socket, { type: "chat.session", requestId, sessionId: event.sessionId });
            hub.broadcast({ type: "sessions.changed" });
          } else if (
            event.type === "text" ||
            event.type === "thinking" ||
            event.type === "done" ||
            event.type === "error"
          ) {
            if (event.type === "error") answerError = event.message;
            hub.send(socket, { type: "chat.event", requestId, event });
          } else {
            hub.send(socket, { type: "session.event", requestId, event });
            if (
              essayId &&
              event.type === "widget" &&
              event.widget.id === essayId &&
              event.widget.status === "answered"
            )
              paper.answered(essayId);
          }
        }
      } catch (err) {
        answerError = (err as Error).message;
        hub.send(socket, {
          type: "chat.event",
          requestId,
          event: { type: "error", message: answerError },
        });
      } finally {
        if (essayId) answeringEssays.delete(essayId);
        if (relayed && msg.type === "widget.answer" && msg.paperSubmissionId)
          paper.failSubmission(msg.paperSubmissionId, answerError);
        running.delete(requestId);
        busySessions.delete(abort);
        hub.broadcast({ type: "sessions.changed" });
      }
    });
  });

  // ── 各页面（题库、练习、错题本、今日、拾星、英语） ──
  const backedUp = new Set<string>();
  const ctx: Ctx = {
    app,
    database: opts.database,
    settings,
    models,
    secrets: opts.secrets,
    dataDir: opts.dataDir,
    filesDir: opts.filesDir,
    changed: (...what: DataTopic[]) => hub.broadcast({ type: "data.changed", what }),
    backup: (tag) => {
      if (!opts.dataDir || backedUp.has(tag)) return;
      const file = join(opts.dataDir, `vesper.db.${tag}-${Date.now()}`);
      opts.database.sqlite.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
      backedUp.add(tag);
    },
  };
  bankRoutes(ctx);
  practiceRoutes(ctx, hub);
  specialtyRoutes(ctx);
  mistakeRoutes(ctx);
  todayRoutes(ctx);
  skyRoutes(ctx);
  englishRoutes(ctx, opts.syncMomoOnStart ?? false);
  usageRoutes(ctx);

  // ── 前端静态文件（打包后的应用和 iPad 都从这里拿页面） ──
  if (opts.webRoot && existsSync(join(opts.webRoot, "index.html"))) {
    await app.register(fastifyStatic, { root: opts.webRoot, wildcard: false });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith("/api/")) return reply.code(404).send({ error: "not found" });
      return reply.sendFile("index.html");
    });
  }

  return { fastify: app, models, hub, ipad };
}
