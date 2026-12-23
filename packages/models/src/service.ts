import { isDeepStrictEqual } from "node:util";
import {
  type AssistantMessage,
  type AuthInteraction,
  type Context,
  clampThinkingLevel,
  createModels,
  createProvider,
  envApiKeyAuth,
  type FauxProviderHandle,
  type FauxResponseStep,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  formatUserAgent,
  getSupportedThinkingLevels,
  isContextOverflow,
  type Model,
  type MutableModels,
  type Provider,
  type StopReason,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { registerBunOAuthFlows } from "@earendil-works/pi-ai/bun-oauth";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { OPENAI_CODEX_MODELS } from "@earendil-works/pi-ai/providers/openai-codex.models";
import {
  type CatalogEntry,
  type CatalogProvider,
  type ModelCatalogCache,
  parseCatalog,
} from "./catalog.ts";
import { SecretCredentialStore } from "./credentials.ts";
import { accountIdFromToken, type Quota, quotaFromHeaders, quotaFromUsageBody } from "./quota.ts";
import type { SecretStore } from "./secrets.ts";
import type {
  ChatEvent,
  CompatibleProviderConfig,
  ConnectionTest,
  ModelPurpose,
  ModelRef,
  ProviderInfo,
  SlotId,
  ThinkingLevel,
} from "./types.ts";
import {
  estimateContext,
  type ModelTraceRecord,
  type ModelUsageRecord,
  reportedTokenFields,
  traceRequest,
} from "./usage.ts";

export const FAUX_PROVIDER = "faux";
/** ChatGPT 订阅（Codex 授权）。旧的「OpenAI 提供商 + ChatGPT 登录」照样能用，新登录都走这里：它能看到订阅额度 */
export const CHATGPT_PROVIDER = "openai-codex";
const DEVICE_ID_KEY = "device.id";
// ChatGPT 按客户端版本过滤模型。新模型要求更高版本时把这个值调大。
const CODEX_CLIENT_VERSION = "0.178.0";
const CATALOG_TTL = 6 * 60 * 60_000;
const CATALOG_URLS = {
  openai: "https://api.openai.com/v1/models",
  [CHATGPT_PROVIDER]: `https://chatgpt.com/backend-api/codex/models?client_version=${CODEX_CLIENT_VERSION}`,
  deepseek: "https://api.deepseek.com/models",
};
const CATALOG_IDS = Object.keys(CATALOG_URLS) as CatalogProvider[];

interface RefreshOptions {
  force?: boolean;
  providers?: string[];
}
interface RefreshResult {
  changed: boolean;
  errors: Record<string, string>;
}

// pi-ai 默认按「相对自己文件的路径」动态加载 OAuth 登录模块，桌面版用 esbuild 打成一个包以后那个路径就不存在了，
// ChatGPT 登录会报找不到模块。这里改成静态注册（pi-ai 给单文件程序留的入口），打包工具能把登录代码一起带上。
registerBunOAuthFlows();

/**
 * 用 ChatGPT 订阅登录时，OpenAI 只让用 Codex 目录里的模型（gpt-5.6 / gpt-6 系列），
 * 别的模型会报 model_not_found。用 API Key 时整个 OpenAI 目录都能用。
 */
const CHATGPT_MODELS: ReadonlySet<string> = new Set(
  Object.values(OPENAI_CODEX_MODELS).map((m) => m.id),
);

/** 测试连接时默认用哪个模型（便宜、这种登录方式一定能用的） */
const TEST_MODEL: Record<string, string> = {
  openai: "gpt-5.4-mini",
  "openai:chatgpt": "gpt-5.6-luna",
  [`${CHATGPT_PROVIDER}:chatgpt`]: "gpt-5.6-luna",
};

/** 回复途中连接被断开（Windows 上常见 terminated / ECONNRESET，多半是复用了对方已关掉的空闲连接） */
const DROPPED =
  /terminated|ECONNRESET|EPIPE|socket hang up|other side closed|premature close|connection error|stream (was )?(closed|ended)/i;

/**
 * 这个错误是不是连接断了、请求没成：重发同一个请求通常就好。
 * 也认 explainError 翻译过的话（原文在括号里）。fetch failed 是 undici 包了一层的同类错误。
 */
export function isConnectionDrop(message: string): boolean {
  return DROPPED.test(message) || /fetch failed/i.test(message);
}

/** 把常见的接口错误翻成能照着做的话 */
export function explainError(message: string): string {
  if (/401|unauthori[sz]ed|invalid.*(api.?key|token)|incorrect api key/i.test(message))
    return `Key 不对或已失效（${message}）`;
  if (/402|insufficient|balance|quota|billing/i.test(message))
    return `账户余额或额度不够（${message}）`;
  if (/429|rate.?limit|too many/i.test(message)) return `请求太频繁，稍后再试（${message}）`;
  if (/404|not.?found|does not exist|model/i.test(message) && /model/i.test(message))
    return `这个账号用不了这个模型（${message}）`;
  // 回复到一半连接断了（Windows 上常见 terminated / ECONNRESET）：多半是网络抖了一下，重试就好
  if (DROPPED.test(message)) return `接口连接中途断了，点「重试」接着回（${message}）`;
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|fetch failed|network|timeout|aborted/i.test(message))
    return `连不上接口，检查网络或接口地址（${message}）`;
  return message;
}

export interface ModelServiceOptions {
  secrets: SecretStore;
  catalog?: {
    load(): Promise<ModelCatalogCache | undefined>;
    save(cache: ModelCatalogCache): Promise<void>;
  };
  fetch?: typeof fetch;
  compatible?: CompatibleProviderConfig[];
  /** 加一个不联网的假模型，开发和测试用。测试里可以把输出速度调到不限速（tokensPerSecond: 0） */
  withFaux?: boolean | { tokensPerSecond?: number };
  /** 开发用。返回 undefined 时沿用内置回声。已排队的剧本优先。 */
  fauxReply?: (context: Context, purpose: ModelPurpose | undefined) => string | undefined;
  onUsage?: (record: ModelUsageRecord) => void | Promise<void>;
  /** 订阅额度有更新（从回复的响应头或查询接口读到） */
  onQuota?: (quota: Quota) => void;
  onTrace?: (record: ModelTraceRecord) => void | Promise<void>;
}

export interface ModelStreamOptions {
  signal?: AbortSignal;
  maxTokens?: number;
  onMessage?: (m: AssistantMessage) => void;
  /** 通知调用方工具在正文中的位置，用于按顺序显示带内容的工具结果。 */
  onToolCallStart?: (name: string | undefined) => void;
  /** 仅统计指定工具的数组项数，不把参数、推理或未完成的正文发给界面。 */
  countItems?: { tool: string; field: string };
  /** 开始写某个工具的参数时推一个 tool_start */
  toolStarts?: boolean;
  slot?: SlotId;
  purpose?: ModelPurpose;
  sessionId?: string;
  jobId?: string;
  /** 拿到响应头（状态码和头），比如订阅额度的用量头 */
  onResponse?: (r: { status: number; headers: Record<string, string> }) => void;
  /** 供应商原始流事件（订阅额度事件等） */
  onProviderEvent?: (event: unknown) => void;
}

/**
 * 模型层的唯一入口：列出提供商、存 API Key、ChatGPT 登录、按槽位流式调用。
 * 凭据全部存在 SecretStore（钥匙串）里，不读环境变量，避免电脑上碰巧有的 OPENAI_API_KEY 被悄悄用掉。
 */
export class ModelService {
  private models!: MutableModels;
  private faux: FauxProviderHandle | undefined;
  private readonly credentials: SecretCredentialStore;
  private compatible: CompatibleProviderConfig[];
  private readonly builtins: Record<CatalogProvider, Provider> = {
    openai: openaiProvider(),
    [CHATGPT_PROVIDER]: openaiCodexProvider(),
    deepseek: deepseekProvider(),
  };
  private readonly catalog: ModelCatalogCache = {};
  private refreshing: Promise<RefreshResult> | undefined;
  private saving = Promise.resolve();
  private readonly credentialVersions = new Map<string, number>();

  constructor(private readonly opts: ModelServiceOptions) {
    this.credentials = new SecretCredentialStore(opts.secrets);
    this.compatible = opts.compatible ?? [];
    this.rebuild();
  }

  /** 用户改了自定义接口以后调用。凭据在 SecretStore 里，不受影响。 */
  setCompatible(list: CompatibleProviderConfig[]) {
    this.compatible = list;
    this.rebuild();
  }

  private rebuild() {
    const models = createModels({
      credentials: this.credentials,
      authContext: { env: async () => undefined, fileExists: async () => false },
    });
    this.models = models;
    for (const id of CATALOG_IDS) this.publishCatalog(id);
    for (const c of this.compatible) models.setProvider(compatibleProvider(c));
    if (this.opts.withFaux) {
      const speed =
        typeof this.opts.withFaux === "object" ? this.opts.withFaux.tokensPerSecond : 60;
      this.faux = fauxProvider({
        provider: FAUX_PROVIDER,
        models: [{ id: "faux-echo", name: "假模型（不联网）" }],
        ...(speed ? { tokensPerSecond: speed } : {}),
      });
      models.setProvider(this.faux.provider);
    }
  }

  private publishCatalog(id: CatalogProvider) {
    const provider = this.builtins[id];
    const extra = this.catalog[id]?.models;
    if (!extra?.length) {
      this.models.setProvider(provider);
      return;
    }
    // getModel 在每轮调用里都会读目录，只在目录变化或重建提供商时合并。
    const chat = [...provider.getModels(), ...extra];
    const all = provider.getAllModels ? [...provider.getAllModels(), ...extra] : chat;
    this.models.setProvider({ ...provider, getModels: () => chat, getAllModels: () => all });
  }

  async loadCatalog() {
    const cache = await this.opts.catalog?.load();
    for (const id of CATALOG_IDS) {
      const entry = cache?.[id];
      if (!entry || !Array.isArray(entry.models) || !Number.isFinite(entry.checkedAt)) continue;
      const builtins = this.builtins[id].getModels();
      // 升级后同名模型可能已经内置。缓存也不能把凭据引到别的接口。
      const models = entry.models.filter(
        (m) =>
          m?.provider === id &&
          typeof m.id === "string" &&
          Array.isArray(m.input) &&
          !builtins.some((b) => b.id === m.id) &&
          builtins.some((b) => b.api === m.api && b.baseUrl === m.baseUrl),
      );
      this.catalog[id] = { ...entry, models };
      this.publishCatalog(id);
    }
  }

  private saveCatalog() {
    const store = this.opts.catalog;
    if (!store) return;
    // 退出登录可能和后台刷新同时落盘，旧快照不能在退出后又写回来。
    const save = this.saving.then(() => store.save({ ...this.catalog }));
    this.saving = save.catch(() => {});
    return save;
  }

  refreshCatalog(opts: RefreshOptions = {}): Promise<RefreshResult> {
    this.refreshing ??= this.refreshProviders(opts).finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  private async refreshProviders(opts: RefreshOptions): Promise<RefreshResult> {
    const errors: Record<string, string> = {};
    let changed = false;
    let dirty = false;
    await Promise.all(
      CATALOG_IDS.map(async (id) => {
        if (opts.providers && !opts.providers.includes(id)) return;
        const previous = this.catalog[id];
        if (!opts.force && previous && Date.now() - previous.checkedAt < CATALOG_TTL) return;
        const version = this.credentialVersions.get(id);
        try {
          const entry = await this.fetchCatalog(id, previous);
          // 等网络期间可能已经退出登录或换了 Key。
          if (!entry || version !== this.credentialVersions.get(id)) return;
          const different = !isDeepStrictEqual(previous?.models ?? [], entry.models);
          if (
            !different &&
            previous?.etag === entry.etag &&
            previous?.checkedAt === entry.checkedAt
          )
            return;
          this.catalog[id] = entry;
          dirty = true;
          if (different) {
            this.publishCatalog(id);
            changed = true;
          }
        } catch (err) {
          errors[id] = err instanceof Error ? err.message : String(err);
        }
      }),
    );
    if (dirty) {
      try {
        await this.saveCatalog();
      } catch (err) {
        errors.catalog = err instanceof Error ? err.message : String(err);
      }
    }
    return { changed, errors };
  }

  private async fetchCatalog(
    id: CatalogProvider,
    previous?: CatalogEntry,
  ): Promise<CatalogEntry | undefined> {
    const credential = await this.credentials.read(id);
    if (credential?.type !== (id === CHATGPT_PROVIDER ? "oauth" : "api_key")) return;
    const token = (await this.models.getAuth(id))?.auth.apiKey;
    if (!token) throw new Error("没有可用的登录凭据");
    // 和 pi-ai 发对话请求时的 User-Agent 一样，免得被当成来路不明的脚本拦下
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      "user-agent": formatUserAgent(),
    };
    if (id === CHATGPT_PROVIDER) {
      const account = accountIdFromToken(token);
      if (account) headers["chatgpt-account-id"] = account;
      headers.originator = "pi";
      if (previous?.etag) headers["If-None-Match"] = previous.etag;
    }
    const response = await (this.opts.fetch ?? fetch)(CATALOG_URLS[id], {
      headers,
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 304 && previous?.etag && id === CHATGPT_PROVIDER)
      return { ...previous, checkedAt: Date.now() };
    if (!response.ok) throw new Error(`模型列表接口返回 ${response.status}`);
    const models = parseCatalog(id, await response.json(), this.builtins[id].getModels());
    const etag = id === CHATGPT_PROVIDER && response.headers.get("etag");
    return { models, checkedAt: Date.now(), ...(etag ? { etag } : {}) };
  }

  /** 保存的登录读不出来时（比如系统钥匙串不让读）返回原因，读得出来返回 null。 */
  async secretsError(): Promise<string | null> {
    try {
      await this.credentials.list();
      return null;
    } catch (err) {
      return (err as Error).message;
    }
  }

  async listProviders(): Promise<ProviderInfo[]> {
    // 读不出保存的登录时照样列出提供商（都当作没登录），原因由 secretsError() 单独报给界面
    const list = await this.credentials.list().catch(() => []);
    const stored = new Map(list.map((c) => [c.providerId, c.type]));
    return this.models.getProviders().map((p) => {
      const methods: ProviderInfo["methods"] = [];
      const type = stored.get(p.id);
      const compatible = this.compatible.find((c) => c.id === p.id);
      // ChatGPT 登录只在「ChatGPT 订阅」上（Codex 授权，能看额度）；OpenAI 卡片只填 API Key
      if (p.id === CHATGPT_PROVIDER) methods.push("chatgpt");
      if (p.auth?.apiKey && p.id !== FAUX_PROVIDER) methods.push("api_key");
      const configured =
        p.id === FAUX_PROVIDER
          ? ("api_key" as const)
          : type === "oauth"
            ? ("chatgpt" as const)
            : type === "api_key"
              ? ("api_key" as const)
              : undefined;
      return {
        id: p.id,
        name:
          p.id === "openai"
            ? "OpenAI"
            : p.id === CHATGPT_PROVIDER
              ? "ChatGPT 订阅"
              : p.id === FAUX_PROVIDER
                ? "假模型"
                : (p.name ?? p.id),
        methods,
        ...(configured ? { configured } : {}),
        custom: p.id.startsWith("custom-"),
        models: this.usableModels(p.id, type).map((m) => {
          const contextWindow = compatible?.models.find(
            (model) => model.id === m.id,
          )?.contextWindow;
          return {
            id: m.id,
            name: m.name ?? m.id,
            vision: m.input.includes("image"),
            thinking: getSupportedThinkingLevels(m) as ThinkingLevel[],
            ...(contextWindow !== undefined ? { contextWindow } : {}),
          };
        }),
      };
    });
  }

  /** 这个提供商在当前登录方式下真正能用的模型 */
  private usableModels(providerId: string, credentialType: string | undefined) {
    const all = this.models.getModels(providerId);
    if (providerId === "openai" && credentialType === "oauth")
      return all.filter((m) => CHATGPT_MODELS.has(m.id));
    return all;
  }

  /** 槽位要用的模型在当前登录方式下能不能用（比如 ChatGPT 账号用不了 gpt-5.4-mini） */
  async isUsable(ref: ModelRef): Promise<boolean> {
    if (!this.getModel(ref)) return false;
    const cred = await this.credentials.read(ref.provider);
    return this.usableModels(ref.provider, cred?.type).some((m) => m.id === ref.model);
  }

  async setApiKey(providerId: string, key: string) {
    if (!this.models.getProvider(providerId)) throw new Error(`没有这个提供商：${providerId}`);
    const trimmed = key.trim();
    if (!trimmed) throw new Error("API Key 不能为空");
    await this.credentials.modify(providerId, async () => ({ type: "api_key", key: trimmed }));
    this.credentialsChanged(providerId);
  }

  private credentialsChanged(id: string) {
    this.credentialVersions.set(id, (this.credentialVersions.get(id) ?? 0) + 1);
  }

  async logout(providerId: string) {
    await this.models.logout(providerId);
    this.credentialsChanged(providerId);
    const id = CATALOG_IDS.find((id) => id === providerId);
    if (id && this.catalog[id]) {
      delete this.catalog[id];
      this.publishCatalog(id);
      await this.saveCatalog();
    }
  }

  /**
   * ChatGPT 订阅登录（OAuth）。interaction.notify 会收到 auth_url，调用方负责在系统浏览器里打开；
   * 浏览器登录完会回调本机端口，也可能要求用户手动粘贴回调地址（prompt 的 manual_code）。
   */
  async loginChatGPT(interaction: AuthInteraction) {
    // OpenAI 要一个「这台电脑上这份安装」的固定 ID；第一次登录时生成，以后一直用同一个
    let deviceId = await this.opts.secrets.get(DEVICE_ID_KEY);
    if (!deviceId) {
      deviceId = crypto.randomUUID();
      await this.opts.secrets.set(DEVICE_ID_KEY, deviceId);
    }
    const id = deviceId;
    // 走 Codex 授权：订阅回复的响应头带额度用量（旧的 openai 授权看不到额度）
    // Codex 授权会先问用浏览器还是设备码登录：直接选浏览器，界面流程和原来一样
    const browserFirst: AuthInteraction = {
      ...interaction,
      prompt: (p) =>
        p.type === "select" && p.options?.some((o) => o.id === "browser")
          ? Promise.resolve("browser")
          : interaction.prompt(p),
    };
    await this.models.login(CHATGPT_PROVIDER, "oauth", browserFirst, {
      getDeviceId: () => id,
    });
    this.credentialsChanged(CHATGPT_PROVIDER);
  }

  private readonly quotas = new Map<string, Quota>();

  private setQuota(q: Quota) {
    this.quotas.set(q.provider, q);
    try {
      this.opts.onQuota?.(q);
    } catch {
      // 存额度失败不影响回复
    }
  }

  /** 最近一次读到的订阅额度（没有就是 null） */
  quota(providerId = CHATGPT_PROVIDER): Quota | null {
    return this.quotas.get(providerId) ?? null;
  }

  /** 查一次订阅额度（只读，不扣额度）。没用 Codex 授权登录、或接口不认时返回 null */
  async fetchQuota(providerId = CHATGPT_PROVIDER): Promise<Quota | null> {
    if (providerId !== CHATGPT_PROVIDER) return null;
    const auth = await this.models.getAuth(providerId).catch(() => undefined);
    const token = auth?.auth.apiKey;
    if (!token) return null;
    const account = accountIdFromToken(token);
    const res = await fetch("https://chatgpt.com/backend-api/wham/usage", {
      headers: {
        authorization: `Bearer ${token}`,
        ...(account ? { "chatgpt-account-id": account } : {}),
      },
    }).catch(() => null);
    if (!res?.ok) return null;
    const q = quotaFromUsageBody(providerId, await res.json().catch(() => null));
    if (q) this.setQuota(q);
    return q;
  }

  getModel(ref: ModelRef): Model<string> | undefined {
    return this.models.getModel(ref.provider, ref.model);
  }

  /**
   * 测试连接：用一个很短的请求问一句，看能不能拿到回复。
   * prefer 是槽位里正在用的模型，优先测它；没有就用这个提供商默认的便宜模型。
   */
  async testConnection(providerId: string, prefer?: string): Promise<ConnectionTest> {
    const cred = await this.credentials.read(providerId);
    const list = this.usableModels(providerId, cred?.type);
    const testKey = cred?.type === "oauth" ? `${providerId}:chatgpt` : providerId;
    const pick =
      list.find((m) => m.id === prefer) ??
      list.find((m) => m.id === TEST_MODEL[testKey]) ??
      list[0];
    if (!pick) return { ok: false, error: "这个提供商没有可用的模型" };
    if (providerId === FAUX_PROVIDER) this.queueFauxReply({ messages: [] });
    const started = Date.now();
    try {
      const reply = await this.models.complete(
        pick,
        {
          systemPrompt: "只回复两个字：收到",
          messages: [{ role: "user", content: "测试连接", timestamp: started }],
        },
        { signal: AbortSignal.timeout(30_000), maxTokens: 32 },
      );
      const ms = Date.now() - started;
      if (reply.stopReason === "error" || reply.stopReason === "aborted") {
        return {
          ok: false,
          model: pick.id,
          ms,
          error: explainError(
            reply.errorMessage ?? (reply.stopReason === "aborted" ? "超时" : "未知错误"),
          ),
        };
      }
      return { ok: true, model: pick.id, ms };
    } catch (err) {
      return {
        ok: false,
        model: pick.id,
        ms: Date.now() - started,
        error: explainError((err as Error).message),
      };
    }
  }

  /**
   * 流式调用。逐个产出文字 / 思考片段，最后产出 done 或 error。
   * 完整的助手消息通过 onMessage 交回，调用方把它放进下一轮的上下文。
   */
  async *stream(
    ref: ModelRef,
    context: Context,
    opts: ModelStreamOptions = {},
  ): AsyncGenerator<ChatEvent> {
    const { onUsage, onTrace } = this.opts;
    const at = Date.now();
    const purpose = opts.purpose ?? "unknown";
    let breakdown: ModelUsageRecord["breakdown"] = null;
    let request: ModelTraceRecord["request"] = null;
    try {
      if (onUsage || onTrace) breakdown = estimateContext(context, purpose);
    } catch {
      // 估算失败也照常发送原始请求。
    }
    try {
      if (onTrace) request = traceRequest(context, ref.thinking, opts.maxTokens);
    } catch {
      // 留档失败也照常发送原始请求。
    }
    const started = performance.now();
    let model: Model<string> | undefined;
    let response: AssistantMessage | undefined;
    let tracksRawUsage = false;
    let reported: ReturnType<typeof reportedTokenFields>;
    let stopReason: StopReason = "aborted"; // 消费方提前退出时也记一行。
    let terminal: ChatEvent | undefined;
    try {
      model = this.getModel(ref);
      if (!model) {
        stopReason = "error";
        terminal = { type: "error", message: `找不到模型 ${ref.provider} / ${ref.model}` };
      } else {
        if (ref.provider === FAUX_PROVIDER) this.queueFauxReply(context, opts.purpose);
        const api = model.api;
        tracksRawUsage =
          api === "openai-completions" ||
          api === "openai-responses" ||
          api === "openai-codex-responses";
        // 主线和支线传会话 ID 当缓存键；两条 ChatGPT 通道都要（订阅登录走 Codex 通道）
        const sessionId =
          (api === "openai-responses" || api === "openai-codex-responses") &&
          (purpose === "session" || purpose === "branch")
            ? opts.sessionId
            : undefined;
        // 思考等级按槽位设置就近换档，未设置则用模型自己的默认。
        const options = {
          ...(opts.signal ? { signal: opts.signal } : {}),
          ...(opts.maxTokens !== undefined ? { maxTokens: opts.maxTokens } : {}),
          ...(sessionId ? { sessionId } : {}),
          ...(api === "openai-codex-responses" ? { transport: "sse" as const } : {}),
          ...(opts.onResponse || api === "openai-codex-responses"
            ? {
                onResponse: (r: { status: number; headers: Record<string, string> }) => {
                  if (api === "openai-codex-responses") {
                    const q = quotaFromHeaders(ref.provider, r.headers);
                    if (q) this.setQuota(q);
                  }
                  opts.onResponse?.(r);
                },
              }
            : {}),
          ...(((onUsage || onTrace) && tracksRawUsage) || opts.onProviderEvent
            ? {
                onProviderStreamEvent: (event: unknown) => {
                  if ((onUsage || onTrace) && tracksRawUsage)
                    reported = reportedTokenFields(api, event) ?? reported;
                  opts.onProviderEvent?.(event);
                },
              }
            : {}),
        };
        const level = ref.thinking ? clampThinkingLevel(model, ref.thinking) : undefined;
        const s =
          level === undefined
            ? this.models.stream(model, context, options)
            : this.models.streamSimple(model, context, {
                ...options,
                ...(level !== "off" ? { reasoning: level } : {}),
              });
        let reportedCount = -1;
        for await (const ev of s) {
          if ("partial" in ev) response = ev.partial;
          if (ev.type === "text_delta") yield { type: "text", delta: ev.delta };
          else if (ev.type === "thinking_delta") yield { type: "thinking", delta: ev.delta };
          else if (ev.type === "toolcall_start") {
            const block = ev.partial.content[ev.contentIndex];
            const name = block?.type === "toolCall" ? block.name || undefined : undefined;
            opts.onToolCallStart?.(name);
            if (opts.toolStarts) yield { type: "tool_start", name };
          } else if (
            opts.countItems &&
            (ev.type === "toolcall_delta" || ev.type === "toolcall_end")
          ) {
            const block =
              ev.type === "toolcall_end" ? ev.toolCall : ev.partial.content[ev.contentIndex];
            if (block?.type !== "toolCall" || block.name !== opts.countItems.tool) continue;
            const items = block.arguments?.[opts.countItems.field];
            if (!Array.isArray(items)) continue;
            // 增量解析器会补齐尚未闭合的对象。只确认最后一项之前的项，结束时才取全数。
            const complete = ev.type === "toolcall_end";
            const count = complete ? items.length : Math.max(0, items.length - 1);
            if (complete || count > reportedCount) {
              reportedCount = count;
              yield { type: "tool_items", count, complete };
            }
          } else if (ev.type === "error") {
            response = ev.error;
            stopReason = ev.reason;
            terminal = {
              type: "error",
              message: explainError(ev.error.errorMessage ?? "模型返回了错误"),
              ...(isContextOverflow(ev.error, model.contextWindow)
                ? { contextOverflow: true }
                : {}),
            };
            break;
          }
        }
        if (!terminal) {
          response = await s.result();
          stopReason = response.stopReason;
          opts.onMessage?.(response);
          if (stopReason === "error" || stopReason === "aborted") {
            terminal = {
              type: "error",
              message:
                stopReason === "aborted"
                  ? "已停止"
                  : explainError(response.errorMessage ?? "模型返回了错误"),
            };
          } else {
            const { input, output, cacheRead, cacheWrite } = response.usage;
            terminal = { type: "done", usage: { input, output, cacheRead, cacheWrite } };
          }
        }
      }
    } catch (err) {
      stopReason = opts.signal?.aborted ? "aborted" : "error";
      throw err;
    } finally {
      if (onUsage || onTrace) {
        const usage = response?.usage ?? null;
        // 供应商总量直接取原值，正常情况下等于 pi-ai 拆出的三项之和。
        const contextTokens = tracksRawUsage
          ? (reported?.input ?? null)
          : usage
            ? usage.input + usage.cacheRead + usage.cacheWrite
            : null;
        const record: ModelUsageRecord = {
          at,
          purpose,
          slot: opts.slot ?? "unknown",
          provider: ref.provider,
          model: ref.model,
          sessionId: opts.sessionId ?? null,
          jobId: opts.jobId ?? null,
          usage,
          cachedTokens: !tracksRawUsage || reported?.cacheRead ? (usage?.cacheRead ?? null) : null,
          cacheWriteTokens:
            !tracksRawUsage || reported?.cacheWrite ? (usage?.cacheWrite ?? null) : null,
          reasoningTokens:
            !tracksRawUsage || reported?.reasoning ? (usage?.reasoning ?? null) : null,
          contextTokens,
          contextWindow: model?.contextWindow ?? null,
          breakdown,
          ms: Math.round(performance.now() - started),
          stopReason,
          ok: terminal?.type === "done",
        };
        try {
          await onUsage?.(record);
        } catch {
          // 用量写入失败不能改变模型结果。
        }
        try {
          await onTrace?.({ ...record, request });
        } catch {
          // 调试留档失败不能改变模型结果。
        }
      }
    }
    if (terminal) yield terminal;
  }

  /**
   * 给假模型排好接下来的回复（测试和开发用）：每一步是一条固定的回复，或者一个按请求内容决定回复的函数。
   * 排了的回复用完之前，不再自动回「收到：……」。
   */
  scriptFaux(steps: FauxResponseStep[]) {
    if (!this.faux) throw new Error("没有开假模型（withFaux）");
    this.faux.appendResponses(steps);
  }

  /** 假模型每次都按最后一句用户消息回一段固定格式的话，方便看流式效果。 */
  private queueFauxReply(context: Context, purpose?: ModelPurpose) {
    if (!this.faux || this.faux.getPendingResponseCount() > 0) return;
    const custom = this.opts.fauxReply?.(context, purpose);
    if (custom !== undefined) {
      this.faux.appendResponses([fauxAssistantMessage(custom)]);
      return;
    }
    const last = [...context.messages].reverse().find((m) => m.role === "user");
    const said =
      typeof last?.content === "string"
        ? last.content
        : (last?.content
            .map((c) => (c.type === "text" ? c.text : ""))
            .join("")
            .trim() ?? "");
    // 会话把开场资料作为单行 JSON 放在用户原话前面，演示回复不回显笔记和历史。
    const visible = said
      .replace(/^【开场资料，仅作参考】\{[^\n]*\}(?:\n\n|$)/u, "")
      .replace(/(?:\n\n)?〔已学 \d+(?: \/ \d+)? 分钟[^\n〕]*〕$/u, "");
    this.faux.appendResponses([
      fauxAssistantMessage([
        fauxText(
          `（假模型，不联网）收到：「${visible}」。\n\n这条回复是本地生成的，用来检查流式输出、主题和界面是否正常。去「设置 → 模型」登录 ChatGPT 或填 API Key 之后，把主模型换掉就能真正对话。`,
        ),
      ]),
    ]);
  }
}

function compatibleProvider(c: CompatibleProviderConfig) {
  return createProvider({
    id: c.id,
    name: c.name,
    baseUrl: c.baseUrl,
    auth: { apiKey: envApiKeyAuth(`${c.name} API Key`, []) },
    models: c.models.map(
      (m): Model<"openai-completions"> => ({
        id: m.id,
        name: m.name ?? m.id,
        api: "openai-completions",
        provider: c.id,
        baseUrl: c.baseUrl,
        reasoning: m.reasoning ?? false,
        input: m.vision ? ["text", "image"] : ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow:
          m.contextWindow ?? (/^deepseek-v4(?=$|[.\-_])/i.test(m.id) ? 1_000_000 : 128_000),
        maxTokens: 8192,
      }),
    ),
    api: openAICompletionsApi(),
  });
}
