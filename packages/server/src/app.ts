import { createReadStream, existsSync } from "node:fs";
import { join } from "node:path";
import fastifyStatic from "@fastify/static";
import fastifyWebsocket from "@fastify/websocket";
import {
  type ArrangementChange,
  arrangementProgress,
  completedLesson,
  type EngineDeps,
  finishedLessons,
  IMAGE_TYPES,
  listUnfinishedRoutes,
  MAX_IMAGE_BYTES,
  MAX_TEXT_BYTES,
  previewArrangement,
  readArrangement,
  registerBuiltinVault,
  resolveFile,
  retestScopePoint,
  SessionEngine,
  saveImage,
  saveTextFile,
  setScopeRoutePin,
  startFollowingLesson,
  studyContinuation,
  studySummary,
  submitArrangement,
  TEXT_TYPES,
} from "@vesper/agent";
import {
  ANSWER_RESULTS,
  type AnswerResult,
  isStudySetup,
  normalizeAppearance,
  normalizeStudySetup,
  setupForControls,
} from "@vesper/core";
import { type Database, SettingsRepo, STUDY_SETUP_KEY } from "@vesper/db";
import {
  CHATGPT_PROVIDER,
  COMPATIBLE_PRESETS,
  type CompatibleProviderConfig,
  discoverModels,
  type ModelCatalogCache,
  type ModelRef,
  type ModelService,
  type ModelServiceOptions,
  type SecretStore,
  SLOTS,
  type SlotConfig,
} from "@vesper/models";
import Fastify, { type FastifyInstance } from "fastify";
import desktop from "../../../apps/desktop/package.json" with { type: "json" };
import { ChatService } from "./chat.ts";
import { desktopWidget } from "./desktop-widget.ts";
import { toolFailureLogger } from "./diagnostic-log.ts";
import { type DataTopic, Hub, type LoginEvent } from "./hub.ts";
import {
  allowedIpadRoute,
  cookieToken,
  IpadConnections,
  ipadCookie,
  ipadRoutes,
  LAN_REQUEST_HEADER,
  PAIR_PATH,
} from "./ipad.ts";
import { allowedLanHost } from "./lan.ts";
import { appendModelTrace, writeModelUsage } from "./model-usage.ts";
import { releaseRoutes } from "./releases.ts";
import { bankRoutes } from "./routes/bank.ts";
import type { Ctx } from "./routes/ctx.ts";
import { diagnosticRoutes } from "./routes/diagnostics.ts";
import { englishRoutes } from "./routes/english.ts";
import { mistakeRoutes } from "./routes/mistakes.ts";
import { notesRoutes } from "./routes/notes.ts";
import { paperRoutes } from "./routes/paper.ts";
import { planRoutes } from "./routes/plan.ts";
import { practiceRoutes } from "./routes/practice.ts";
import { type SetupPaths, setupRoutes } from "./routes/setup.ts";
import { skyRoutes } from "./routes/sky.ts";
import { solutionRoutes } from "./routes/solution.ts";
import { specialtyRoutes } from "./routes/specialty.ts";
import { todayRoutes } from "./routes/today.ts";
import { transferRoutes } from "./routes/transfer.ts";
import { quotaKey, usageRoutes } from "./routes/usage.ts";
import { weeklyRoutes } from "./routes/weekly.ts";
import { sessionChannel } from "./session-channel.ts";
import { sessionMarkRoutes } from "./session-marks.ts";
import { isNoteTool, SessionModels } from "./session-models.ts";
import { createStudyTimer, studyTimerRoutes } from "./study-timer.ts";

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
  catalogFetch?: typeof fetch;
  fauxReply?: ModelServiceOptions["fauxReply"];
  /** 桌面应用冷启动后在后台同步墨墨 */
  syncMomoOnStart?: boolean;
  /** 数据目录下的 files/：学生发来的图片存这里（不传就不能发图片） */
  filesDir?: string;
  renderFigure?: NonNullable<EngineDeps["renderFigure"]>;
  /** 数据目录：relabel/ 工作库、勘误清单、整库备份 */
  dataDir?: string;
  logger?: boolean;
  relaunch?: () => void;
  setupPaths?: SetupPaths;
  /** 已安装的版本。开发模式可以传入版本号，仍不查询 GitHub。 */
  release?: { current: string; repo?: string };
  /** macOS 系统小组件：和它交换数据的文件夹，以及让系统重画的办法 */
  widget?: { dir: string; reload: () => void };
}

export interface App {
  fastify: FastifyInstance;
  models: ModelService;
  hub: Hub;
  ipad: IpadConnections;
}

const validContextWindow = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

const ALLOWED_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

export async function createApp(opts: AppOptions): Promise<App> {
  const settings = new SettingsRepo(opts.database.db);
  const hub = new Hub();
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 2 * 1024 * 1024 });
  const ipad = new IpadConnections(app, opts.database.sqlite, settings);
  const traceDir = process.env.VESPER_TRACE_MODEL === "1" ? opts.dataDir : undefined;
  const models = new SessionModels({
    secrets: opts.secrets,
    catalog: {
      load: () => settings.get<ModelCatalogCache>("models.catalog"),
      save: (cache) => settings.set("models.catalog", cache),
    },
    ...(opts.catalogFetch ? { fetch: opts.catalogFetch } : {}),
    compatible: await settings.get<CompatibleProviderConfig[]>("models.compatible", []),
    withFaux: opts.dev ?? false,
    ...(opts.fauxReply ? { fauxReply: opts.fauxReply } : {}),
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
  const version = opts.release?.current ?? desktop.version;
  const chat = new ChatService(opts.database);
  const studyTimer = await createStudyTimer(opts.database, settings, hub);
  if (opts.dataDir) registerBuiltinVault(opts.database, join(opts.dataDir, "notes"));
  const engine = new SessionEngine({
    database: opts.database,
    models,
    settings,
    timer: studyTimer.timer,
    onToolFailure: toolFailureLogger(opts.dataDir, version),
    ...(opts.renderFigure ? { renderFigure: opts.renderFigure } : {}),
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
      !route ||
      route === "/" ||
      route === "/index.html" ||
      route.startsWith("/assets/") ||
      // 主屏幕图标和 manifest：iOS 取这些时不带 cookie
      route === "/manifest.webmanifest" ||
      route.startsWith("/app-icons/");
    if (!isApi && publicFrontend && (req.method === "GET" || req.method === "HEAD")) return;
    reply.header("cache-control", "no-store");
    const expectedOrigin = `http://${host?.toLowerCase()}`;
    const origin = req.headers.origin;
    const sameOrigin = origin === expectedOrigin;
    // WebSocket 没有自定义请求头，使用 cookie 升级时也检查来源。
    const write = req.method !== "GET" && req.method !== "HEAD";
    if (
      (origin !== undefined && !sameOrigin && (write || route === "/api/ws")) ||
      (write &&
        !sameOrigin &&
        req.headers[LAN_REQUEST_HEADER] !== "1" &&
        !req.headers["x-vesper-token"])
    )
      return reply.code(403).send({ error: "origin not allowed" });
    if (req.method === "POST" && route === PAIR_PATH) return;
    const queryToken = route === "/api/ws" || route === "/api/files/*" ? query.token : undefined;
    const id =
      ipad.authenticate(req.headers["x-vesper-token"] ?? queryToken) ??
      (route !== "/api/ws" || sameOrigin
        ? ipad.authenticate(cookieToken(req.headers.cookie))
        : undefined);
    if (!id) return reply.code(401).send({ error: "unauthorized" });
    if (!allowedIpadRoute(req.method, route))
      return reply.code(403).send({ error: "interface not allowed" });
    req.ipadDeviceId = id;
    ipad.markSeen(id);
    if (route === "/api/appearance" && !ipad.authenticate(cookieToken(req.headers.cookie))) {
      const token = req.headers["x-vesper-token"];
      if (typeof token === "string" && ipad.authenticate(token) === id)
        reply.header("set-cookie", ipadCookie(token));
    }
  });

  app.addHook("preClose", () => ipad.close());
  await app.register(fastifyWebsocket);

  diagnosticRoutes(app, opts.database.sqlite, opts.dataDir, version);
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
  let refreshing = false;
  const pending = new Set<string>();
  function refreshCatalog(provider?: string) {
    // 多次打开设置页只广播一次。刷新途中刚填的 Key 要在这一轮结束后单独查。
    if (provider) pending.add(provider);
    if (refreshing) return;
    refreshing = true;
    const providers = [...pending];
    pending.clear();
    models
      .refreshCatalog(providers.length ? { force: true, providers } : undefined)
      .then(async ({ changed, errors }) => {
        if (Object.keys(errors).length) app.log.warn({ errors }, "模型列表刷新失败");
        // 桌面版不开日志：最近一次的结果存进设置，拉不到新模型时能查原因
        await settings.set("models.catalogStatus", { at: Date.now(), errors });
        if (changed) hub.broadcast({ type: "models.changed" });
      })
      .catch((err) => app.log.warn({ err }, "模型列表刷新失败"))
      .finally(() => {
        refreshing = false;
        if (pending.size) refreshCatalog();
      });
  }

  app.get("/api/models", async () => {
    refreshCatalog();
    return {
      slotDefs: SLOTS,
      slots: await settings.get<SlotConfig>("models.slots", {}),
      providers: await models.listProviders(),
      presets: COMPATIBLE_PRESETS,
      secretsError: await models.secretsError(),
    };
  });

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
      refreshCatalog(req.params.id);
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
      if (list.some((m) => m.contextWindow !== undefined && !validContextWindow(m.contextWindow)))
        return reply.code(400).send({ error: "上下文须为正整数" });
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
    Body: { model?: string; vision?: boolean; reasoning?: boolean; contextWindow?: number | null };
  }>("/api/models/compatible/:id/models", async (req, reply) => {
    const all = await settings.get<CompatibleProviderConfig[]>("models.compatible", []);
    const cfg = all.find((c) => c.id === req.params.id);
    const m = cfg?.models.find((x) => x.id === req.body?.model);
    if (!m) return reply.code(404).send({ error: "找不到这个模型" });
    const { contextWindow } = req.body;
    if (contextWindow === null) delete m.contextWindow;
    else if (contextWindow !== undefined) {
      if (!validContextWindow(contextWindow))
        return reply.code(400).send({ error: "上下文须为正整数" });
      m.contextWindow = contextWindow;
    }
    if (typeof req.body.vision === "boolean") m.vision = req.body.vision;
    if (typeof req.body.reasoning === "boolean") m.reasoning = req.body.reasoning;
    await settings.set("models.compatible", all);
    models.setCompatible(all);
    hub.broadcast({ type: "models.changed" });
    if (contextWindow !== undefined) hub.broadcast({ type: "data.changed", what: ["usage"] });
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
        refreshCatalog(CHATGPT_PROVIDER);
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
  const paper = paperRoutes(
    app,
    opts.database.sqlite,
    hub,
    opts.filesDir,
    (sessionId) => channel.busy(sessionId),
    (job) => channel.answerBusy(job),
    (job, answer) => channel.submitPaper(job, answer),
    (sessionId) => studyTimer.timer.paperInput(sessionId),
    opts.dataDir,
    version,
  );
  const channel: ReturnType<typeof sessionChannel> = sessionChannel(
    opts.database.sqlite,
    hub,
    engine,
    models,
    paper,
    studyTimer.timer,
  );
  app.addHook("preClose", () => channel.close());
  const sessionChanged = (sessionId: string) =>
    hub.broadcastSession(sessionId, { type: "session.changed", sessionId });
  type ArrangementRequest = { Params: { id: string }; Body: ArrangementChange };
  app.get<{ Params: { id: string } }>("/api/sessions/:id/arrangement", async (req) => ({
    arrangement: readArrangement(opts.database, req.params.id),
    progress: arrangementProgress(opts.database, req.params.id),
    continuation: studyContinuation(opts.database, req.params.id),
    closing: studySummary(opts.database, req.params.id),
    completed: completedLesson(opts.database, req.params.id),
  }));
  app.post<ArrangementRequest>("/api/sessions/:id/arrangement/preview", async (req, reply) => {
    try {
      return { arrangement: previewArrangement(opts.database, req.params.id, req.body) };
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });
  app.post<ArrangementRequest>("/api/sessions/:id/arrangement", async (req, reply) => {
    const { id } = req.params;
    try {
      if (channel.busy(id)) {
        const arrangement = readArrangement(opts.database, id);
        if (arrangement && req.body?.version < arrangement.version)
          return { applied: false, arrangement };
        return reply.code(409).send({ error: "会话正在处理消息" });
      }
      studyTimer.timer.checkpoint(id);
      const { applied, arrangement, continueTurn } = submitArrangement(opts.database, id, req.body);
      if (!applied) return { applied, arrangement };
      hub.broadcast({ type: "study-setup.changed" });
      studyTimer.timer.locationChanged(id);
      sessionChanged(id);
      hub.broadcastSession(id, {
        type: "timer.state",
        sessionId: id,
        state: studyTimer.timer.state(id),
      });
      const requestId = continueTurn
        ? channel.continueArrangement(id, !!req.ipadDeviceId)
        : undefined;
      return { applied, arrangement, requestId };
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });
  sessionMarkRoutes(app, opts.database.sqlite, sessionChanged);
  studyTimerRoutes(app, opts.database, studyTimer, sessionChanged);
  const findWidgetSession = opts.database.sqlite.prepare(
    "SELECT session_id FROM widgets WHERE id = ?",
  );
  function widgetChanged(id: string) {
    const sessionId = findWidgetSession.get(id)?.session_id;
    if (typeof sessionId === "string") sessionChanged(sessionId);
  }
  app.get("/api/sessions", async () => {
    studyTimer.timer.flush();
    return chat.listSessions();
  });
  app.get("/api/lessons", async () => finishedLessons(opts.database));
  app.post<{ Params: { id: string }; Body: { review: boolean } }>(
    "/api/sessions/:id/follow",
    async (req, reply) => {
      try {
        if (channel.busy(req.params.id)) return reply.code(409).send({ error: "会话正在处理消息" });
        if (typeof req.body?.review !== "boolean")
          return reply.code(400).send({ error: "请选下一步" });
        const result = startFollowingLesson(opts.database, req.params.id, req.body.review);
        hub.broadcast({ type: "sessions.changed" });
        return result;
      } catch (error) {
        return reply.code(400).send({ error: (error as Error).message });
      }
    },
  );
  app.get("/api/routes", async () => listUnfinishedRoutes(opts.database));
  app.get<{ Querystring: { version?: string } }>("/api/study-setup", async (req) => {
    const saved = await settings.get<{ setup?: unknown } | null>(STUDY_SETUP_KEY);
    const setup = saved?.setup;
    if (!isStudySetup(setup)) return {};
    return {
      setup:
        req.query.version === "2" && setup ? normalizeStudySetup(setup) : setupForControls(setup),
    };
  });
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
      sessionChanged(req.params.id);
      return { title };
    },
  );
  app.get<{ Params: { id: string } }>("/api/sessions/:id/messages", async (req) =>
    chat.getMessages(req.params.id),
  );
  app.get<{ Params: { id: string }; Querystring: { supportsArrangement?: string } }>(
    "/api/sessions/:id",
    async (req, reply) => {
      const view = await engine.getSession(req.params.id, req.query.supportsArrangement === "true");
      if (!view) return reply.code(404).send({ error: "会话不存在" });
      if (channel.busy(view.id)) delete view.interrupted;
      if (req.query.supportsArrangement !== "true")
        view.widgets = view.widgets.filter((w) => w.kind !== "arrangement");
      return req.ipadDeviceId
        ? {
            ...view,
            widgets: view.widgets.filter((w) => w.kind !== "note"),
            messages: view.messages.map((message) => ({
              ...message,
              parts: message.parts.filter(
                (part) =>
                  ((part.type !== "tool_call" && part.type !== "tool_result") ||
                    !isNoteTool(part.name)) &&
                  (part.type !== "command" || part.name !== "notes-written"),
              ),
            })),
          }
        : view;
    },
  );
  // 纠正判分：AI 判错了，学生改成自己认为对的结果（作答记录和错题本跟着改，拾星重算）
  app.post<{
    Params: { id: string };
    Body: { result?: string; row?: string; score?: number | null };
  }>("/api/widgets/:id/correct", async (req, reply) => {
    const result = req.body?.result as AnswerResult;
    if (!ANSWER_RESULTS.includes(result)) return reply.code(400).send({ error: "结果不对" });
    try {
      const widget = await engine.correct(
        req.params.id,
        result,
        typeof req.body?.row === "string" ? req.body.row : undefined,
        req.body?.score,
      );
      widgetChanged(widget.id);
      return widget;
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  });
  app.post<{ Params: { id: string }; Body: { pointId?: unknown; on?: unknown } }>(
    "/api/widgets/:id/retest",
    async (req, reply) => {
      const { id } = req.params;
      const { pointId, on } = req.body ?? {};
      if (typeof pointId !== "string" || typeof on !== "boolean")
        return reply.code(400).send({ error: "请指定细点和是否重测" });
      try {
        const widget = await retestScopePoint(opts.database, id, pointId, on);
        widgetChanged(id);
        return widget;
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
      }
    },
  );
  app.post<{ Params: { id: string }; Body: { pointId?: unknown; to?: unknown } }>(
    "/api/widgets/:id/route",
    async (req, reply) => {
      const { id } = req.params;
      const { pointId, to } = req.body ?? {};
      if (typeof pointId !== "string" || (to !== "now" && to !== "later" && to !== null))
        return reply.code(400).send({ error: "请指定细点和要移到哪里" });
      try {
        const widget = await setScopeRoutePin(opts.database, id, pointId, to);
        widgetChanged(id);
        return widget;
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
        const widget = await engine.confirmSettle(req.params.id, req.body?.results);
        widgetChanged(widget.id);
        return widget;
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

  // 划词追问：把支线的结论并入主线（插一条引用消息，不触发回复）；撤销时删掉那条
  app.post<{ Params: { id: string } }>("/api/sessions/:id/merge", async (req, reply) => {
    try {
      const merged = await engine.mergeBranch(req.params.id);
      sessionChanged(merged.parentId);
      sessionChanged(req.params.id);
      return merged;
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  });
  app.delete<{ Params: { messageId: string } }>("/api/merges/:messageId", async (req, reply) => {
    try {
      const merged = await engine.unmergeBranch(req.params.messageId);
      sessionChanged(merged.parentId);
      return merged;
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  });
  // 删除前看这次会话记了多少学习记录，决定要不要一起回退
  app.get<{ Params: { id: string } }>("/api/sessions/:id/footprint", async (req, reply) => {
    const f = chat.footprint(req.params.id);
    return f ?? reply.code(404).send({ error: "会话不存在" });
  });
  // ?rollback=1：连这次会话的作答、结算、讲过的知识点和只在这里错过的错题一起回退
  app.delete<{ Params: { id: string }; Querystring: { rollback?: string } }>(
    "/api/sessions/:id",
    async (req, reply) => {
      const rollback = req.query.rollback === "1";
      try {
        if (!rollback) studyTimer.timer.flush();
        chat.deleteSession(req.params.id, channel.busySessions(), { rollback });
        studyTimer.timer.forget([req.params.id]);
        hub.broadcastSession(req.params.id, {
          type: "timer.state",
          sessionId: req.params.id,
          state: null,
        });
      } catch (err) {
        return reply.code(409).send({ error: (err as Error).message });
      }
      paper.prune();
      sessionChanged(req.params.id);
      hub.broadcast({ type: "sessions.changed" });
      hub.broadcast({
        type: "data.changed",
        what: rollback ? ["today", "mistakes", "score", "bank", "practice"] : ["today", "mistakes"],
      });
      return { ok: true };
    },
  );

  // ── WebSocket：流式回复 + 广播 ──
  app.get("/api/ws", { websocket: true }, (socket, req) => {
    if (req.ipadDeviceId && !ipad.activeDevice(req.ipadDeviceId)) {
      socket.close(1008);
      return;
    }
    channel.attach(socket, req.ipadDeviceId);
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
  transferRoutes(
    ctx,
    opts,
    () => channel.busySessions().length > 0,
    () => studyTimer.timer.flush(),
  );
  const markCurrentReleaseSeen = releaseRoutes(app, settings, opts.release, !opts.dev);
  setupRoutes(
    ctx,
    opts.setupPaths ?? {},
    () => hub.broadcast({ type: "sessions.changed" }),
    markCurrentReleaseSeen,
  );
  bankRoutes(ctx);
  solutionRoutes(ctx);
  practiceRoutes(ctx, hub);
  specialtyRoutes(ctx);
  mistakeRoutes(ctx);
  todayRoutes(ctx, () => studyTimer.timer.flush());
  planRoutes(ctx);
  skyRoutes(ctx);
  englishRoutes(ctx, opts.syncMomoOnStart ?? false, opts.setupPaths?.learnHarnessDir);
  usageRoutes(ctx);
  weeklyRoutes(ctx, () => studyTimer.timer.flush());
  notesRoutes(ctx, opts.openExternal, opts.setupPaths ?? {});

  if (opts.widget) desktopWidget(ctx, hub, opts.widget);

  // ── 前端静态文件（打包后的应用和 iPad 都从这里拿页面） ──
  if (opts.webRoot && existsSync(join(opts.webRoot, "index.html"))) {
    await app.register(fastifyStatic, { root: opts.webRoot, wildcard: false });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith("/api/")) return reply.code(404).send({ error: "not found" });
      return reply.sendFile("index.html");
    });
  }

  await models.loadCatalog().catch((err) => app.log.warn({ err }, "模型列表缓存读取失败"));
  refreshCatalog();
  const catalogTimer = setInterval(refreshCatalog, 12 * 60 * 60_000);
  catalogTimer.unref();
  app.addHook("preClose", async () => {
    clearInterval(catalogTimer);
  });
  return { fastify: app, models, hub, ipad };
}
