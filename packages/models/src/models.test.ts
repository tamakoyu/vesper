import { zstdDecompressSync } from "node:zlib";
import { type Context, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import type { ModelCatalogCache } from "./catalog.ts";
import { SecretCredentialStore } from "./credentials.ts";
import { MemorySecretStore } from "./secrets.ts";
import { explainError, FAUX_PROVIDER, isConnectionDrop, ModelService } from "./service.ts";
import type { ChatEvent } from "./types.ts";
import type { ModelUsageRecord } from "./usage.ts";

const ctx = (text: string): Context => ({
  messages: [{ role: "user", content: text, timestamp: Date.now() }],
});

async function collect(stream: AsyncIterable<ChatEvent>) {
  const events: ChatEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

function requestBody(init?: RequestInit) {
  const body = init?.body;
  if (typeof body !== "string") throw new Error("缺少测试请求正文");
  return JSON.parse(body) as Record<string, unknown>;
}

describe("SecretCredentialStore", () => {
  it("写入、列出、删除，列出时不带密钥", async () => {
    const secrets = new MemorySecretStore();
    const store = new SecretCredentialStore(secrets);
    await store.modify("deepseek", async () => ({ type: "api_key", key: "sk-test" }));
    expect(await store.list()).toEqual([{ providerId: "deepseek", type: "api_key" }]);
    expect(await store.read("deepseek")).toEqual({ type: "api_key", key: "sk-test" });
    expect(await secrets.get("credentials.index")).not.toContain("sk-test");
    await store.delete("deepseek");
    expect(await store.list()).toEqual([]);
    expect(await store.read("deepseek")).toBeUndefined();
  });

  it("并发写入按顺序执行，每次都看到上一次的结果", async () => {
    const store = new SecretCredentialStore(new MemorySecretStore());
    await Promise.all(
      [1, 2, 3].map((n) =>
        store.modify("x", async (cur) => ({
          type: "api_key",
          key: `${cur?.type === "api_key" ? cur.key : ""}${n}`,
        })),
      ),
    );
    expect(await store.read("x")).toEqual({ type: "api_key", key: "123" });
  });
});

describe("ModelService", () => {
  it("只为指定工具报告已生成的项数，不传工具参数", async () => {
    const svc = new ModelService({
      secrets: new MemorySecretStore(),
      withFaux: { tokensPerSecond: 0 },
    });
    const ref = { provider: FAUX_PROVIDER, model: "faux-echo" };
    const args = { units: [{ goal: "第一项" }, { goal: "第二项" }] };
    const reply = (name: string) =>
      fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
    svc.scriptFaux([reply("propose_study"), reply("other"), reply("propose_study")]);
    const run = async (enabled: boolean) =>
      (
        await collect(
          svc.stream(
            ref,
            ctx("测试"),
            enabled ? { countItems: { tool: "propose_study", field: "units" } } : {},
          ),
        )
      ).filter((e) => e.type === "tool_items");
    expect(await run(false)).toEqual([]);
    expect(await run(true)).toEqual([]);
    const counts = await run(true);
    expect(counts.at(-1)).toEqual({ type: "tool_items", count: 2, complete: true });
    expect(counts.slice(0, -1).every((e) => !e.complete && e.count < 2)).toBe(true);
    expect(JSON.stringify(counts)).not.toContain("goal");
  });

  it("保存的登录读不出来（钥匙串不让读）：照样列出提供商，原因单独报出来", async () => {
    const secrets = new MemorySecretStore();
    secrets.get = async () => {
      throw new Error("钥匙串不让读");
    };
    const svc = new ModelService({ secrets });
    const list = await svc.listProviders();
    expect(list.length).toBeGreaterThan(0);
    expect(list.some((p) => p.id !== FAUX_PROVIDER && p.configured)).toBe(false);
    expect(await svc.secretsError()).toBe("钥匙串不让读");
    expect(await new ModelService({ secrets: new MemorySecretStore() }).secretsError()).toBeNull();
  });

  it("列出内置提供商；填了 Key 之后显示已配置", async () => {
    const svc = new ModelService({ secrets: new MemorySecretStore() });
    const before = await svc.listProviders();
    const openai = before.find((p) => p.id === "openai");
    // ChatGPT 登录挪到「ChatGPT 订阅」（Codex 授权），OpenAI 卡片只填 Key
    expect(openai?.methods).toEqual(["api_key"]);
    expect(openai?.configured).toBeUndefined();
    expect(before.find((p) => p.id === "openai-codex")?.methods).toEqual(["chatgpt"]);
    expect(before.find((p) => p.id === "deepseek")?.models.length).toBeGreaterThan(0);

    await svc.setApiKey("deepseek", "  sk-abc  ");
    const after = await svc.listProviders();
    expect(after.find((p) => p.id === "deepseek")?.configured).toBe("api_key");
    await svc.logout("deepseek");
    expect(
      (await svc.listProviders()).find((p) => p.id === "deepseek")?.configured,
    ).toBeUndefined();
  });

  it("自定义 OpenAI 兼容接口出现在列表里", async () => {
    const svc = new ModelService({
      secrets: new MemorySecretStore(),
      compatible: [
        {
          id: "custom-qwen",
          name: "通义千问",
          baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
          models: [{ id: "qwen-plus" }, { id: "qwen-vl-max", vision: true }],
        },
      ],
    });
    const qwen = (await svc.listProviders()).find((p) => p.id === "custom-qwen");
    expect(qwen?.custom).toBe(true);
    expect(qwen?.models).toEqual([
      { id: "qwen-plus", name: "qwen-plus", vision: false, thinking: ["off"] },
      { id: "qwen-vl-max", name: "qwen-vl-max", vision: true, thinking: ["off"] },
    ]);
  });

  it("假模型流式输出，最后给出完整消息", async () => {
    const svc = new ModelService({ secrets: new MemorySecretStore(), withFaux: true });
    const events: ChatEvent[] = [];
    let final: string | undefined;
    for await (const ev of svc.stream(
      { provider: FAUX_PROVIDER, model: "faux-echo" },
      ctx("你好"),
      {
        onMessage: (m) => {
          final = m.content.map((c) => (c.type === "text" ? c.text : "")).join("");
        },
      },
    )) {
      events.push(ev);
    }
    const text = events.flatMap((e) => (e.type === "text" ? [e.delta] : [])).join("");
    expect(events.filter((e) => e.type === "text").length).toBeGreaterThan(1);
    expect(text).toContain("收到：「你好」");
    expect(events.at(-1)?.type).toBe("done");
    expect(final).toBe(text);
  });

  it("槽位设了思考等级也能正常调用（不支持思考的模型就近换成不思考）", async () => {
    const svc = new ModelService({ secrets: new MemorySecretStore(), withFaux: true });
    const events: ChatEvent[] = [];
    for await (const ev of svc.stream(
      { provider: FAUX_PROVIDER, model: "faux-echo", thinking: "high" },
      ctx("你好"),
    ))
      events.push(ev);
    expect(events.at(-1)?.type).toBe("done");
  });

  it("没配置凭据的模型给出错误事件，不抛异常", async () => {
    const svc = new ModelService({ secrets: new MemorySecretStore() });
    const provider = (await svc.listProviders()).find((p) => p.id === "deepseek");
    const model = provider?.models[0]?.id ?? "";
    const events: ChatEvent[] = [];
    for await (const ev of svc.stream({ provider: "deepseek", model }, ctx("hi"))) events.push(ev);
    expect(events.at(-1)?.type).toBe("error");
  });

  it("找不到模型时给出错误事件", async () => {
    const svc = new ModelService({ secrets: new MemorySecretStore() });
    const events: ChatEvent[] = [];
    for await (const ev of svc.stream({ provider: "nope", model: "x" }, ctx("hi"))) events.push(ev);
    expect(events).toEqual([{ type: "error", message: "找不到模型 nope / x" }]);
  });

  it("模拟百炼：记录缓存和推理分项，保留零与未知，Completions 不发送会话键", async () => {
    const ref = { provider: "custom-test", model: "deepseek-fixture" };
    const records: ModelUsageRecord[] = [];
    const svc = new ModelService({
      secrets: new MemorySecretStore(),
      compatible: [
        {
          id: ref.provider,
          name: "模拟百炼",
          baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
          models: [{ id: ref.model }],
        },
      ],
      onUsage: (record) => {
        records.push(record);
      },
    });
    await svc.setApiKey(ref.provider, "fixture-key");
    const response = (
      details?: { cached_tokens: number; cache_write_tokens?: number },
      reasoning?: number,
    ) => {
      const chunk = {
        id: "fixture",
        object: "chat.completion.chunk",
        model: ref.model,
        choices: [{ index: 0, delta: { content: "测试" }, finish_reason: "stop" }],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 5,
          ...(details ? { prompt_tokens_details: details } : {}),
          ...(reasoning === undefined
            ? {}
            : { completion_tokens_details: { reasoning_tokens: reasoning } }),
        },
      };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
        headers: { "Content-Type": "text/event-stream" },
      });
    };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(response({ cached_tokens: 60, cache_write_tokens: 10 }, 3))
      .mockResolvedValueOnce(response({ cached_tokens: 0 }, 0))
      .mockResolvedValueOnce(response());
    vi.stubGlobal("fetch", fetch);
    try {
      const opts = {
        slot: "main",
        purpose: "branch",
        sessionId: "branch-id",
        jobId: "job-id",
      } as const;
      const request = { ...ctx("本轮"), systemPrompt: "system" };
      const before = structuredClone(request);
      const events = await collect(svc.stream(ref, request, opts));
      await collect(svc.stream({ ...ref, thinking: "off" }, request, opts));
      await collect(svc.stream(ref, request, opts));
      expect(request).toEqual(before);
      expect(fetch).toHaveBeenCalledTimes(3);
      for (const [, init] of fetch.mock.calls) {
        expect(requestBody(init)).not.toHaveProperty("prompt_cache_key");
        expect(new Headers(init?.headers).has("x-session-affinity")).toBe(false);
      }
      expect(events.at(-1)).toEqual({
        type: "done",
        usage: { input: 30, output: 5, cacheRead: 60, cacheWrite: 10 },
      });
      expect(records).toHaveLength(3);
      expect(records[0]).toMatchObject({
        at: expect.any(Number),
        ...opts,
        provider: ref.provider,
        model: ref.model,
        usage: { input: 30, output: 5, cacheRead: 60, cacheWrite: 10, reasoning: 3 },
        cachedTokens: 60,
        cacheWriteTokens: 10,
        reasoningTokens: 3,
        contextTokens: 100,
        contextWindow: 128000,
        breakdown: { system: 2, tools: 0, history: 0, toolResults: 0, images: 0, current: 6 },
        stopReason: "stop",
        ok: true,
      });
      expect(records[0]?.ms).toBeGreaterThanOrEqual(0);
      expect(records[1]).toMatchObject({
        cachedTokens: 0,
        cacheWriteTokens: null,
        reasoningTokens: 0,
        contextTokens: 100,
      });
      expect(records[2]).toMatchObject({
        cachedTokens: null,
        cacheWriteTokens: null,
        reasoningTokens: null,
        contextTokens: 100,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("失败记录一次，回调异常保留模型事件，测试连接不记用量", async () => {
    const seen: ModelUsageRecord[] = [];
    const svc = new ModelService({
      secrets: new MemorySecretStore(),
      withFaux: { tokensPerSecond: 0 },
      onUsage: async (record) => {
        seen.push(record);
        throw new Error("用量库写入失败");
      },
    });
    const ref = { provider: FAUX_PROVIDER, model: "faux-echo" };
    svc.scriptFaux([fauxAssistantMessage("", { stopReason: "error", errorMessage: "模拟错误" })]);
    expect((await collect(svc.stream(ref, ctx("请求")))).at(-1)).toEqual({
      type: "error",
      message: "模拟错误",
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      slot: "unknown",
      purpose: "unknown",
      stopReason: "error",
      ok: false,
    });
    expect((await collect(svc.stream(ref, ctx("请求")))).at(-1)?.type).toBe("done");
    expect(
      (await collect(svc.stream({ ...ref, model: "missing" }, ctx("请求")))).at(-1)?.type,
    ).toBe("error");
    expect(seen[2]).toMatchObject({
      usage: null,
      contextTokens: null,
      contextWindow: null,
      ok: false,
    });
    expect((await svc.testConnection(FAUX_PROVIDER)).ok).toBe(true);
    expect(seen).toHaveLength(3);
  });
});

describe("测试连接", () => {
  it("假模型连得上，报出用的模型和用时", async () => {
    const svc = new ModelService({ secrets: new MemorySecretStore(), withFaux: true });
    const r = await svc.testConnection(FAUX_PROVIDER);
    expect(r.ok).toBe(true);
    expect(r.model).toBe("faux-echo");
    expect(r.ms).toBeGreaterThanOrEqual(0);
  });

  it("没填 Key 时给出失败结果，不抛异常", async () => {
    const svc = new ModelService({ secrets: new MemorySecretStore() });
    const r = await svc.testConnection("deepseek");
    expect(r.ok).toBe(false);
    expect(r.error).toBeTruthy();
  });

  it("OpenAI 默认用便宜模型测，槽位里有模型时优先测它", async () => {
    const svc = new ModelService({ secrets: new MemorySecretStore() });
    expect((await svc.testConnection("openai")).model).toBe("gpt-5.4-mini");
    expect((await svc.testConnection("openai", "gpt-5.5")).model).toBe("gpt-5.5");
  });

  it("常见错误翻成能照着做的话", () => {
    expect(explainError("401 Unauthorized")).toMatch(/^Key 不对/);
    expect(explainError("Insufficient Balance")).toMatch(/^账户余额/);
    expect(explainError("fetch failed")).toMatch(/^连不上接口/);
    // 回复到一半断开（Windows 上常见）：提示点重试
    expect(explainError("terminated")).toMatch(/^接口连接中途断了/);
    expect(explainError("read ECONNRESET")).toMatch(/^接口连接中途断了/);
    expect(explainError("Connection error.")).toMatch(/^接口连接中途断了/);
    // 自动重发认原文，也认翻译过的话；余额、Key 这类不算
    expect(isConnectionDrop("terminated: read ECONNRESET")).toBe(true);
    expect(isConnectionDrop(explainError("socket hang up"))).toBe(true);
    expect(isConnectionDrop("fetch failed")).toBe(true);
    expect(isConnectionDrop("Insufficient Balance")).toBe(false);
    expect(isConnectionDrop("401 Unauthorized")).toBe(false);
    expect(explainError("奇怪的错误")).toBe("奇怪的错误");
  });
});

describe("ChatGPT 订阅能用的模型", () => {
  it("用 ChatGPT 登录时只列 Codex 目录里的模型，API Key 时列全部", async () => {
    const secrets = new MemorySecretStore();
    const svc = new ModelService({ secrets });
    const all =
      (await svc.listProviders()).find((p) => p.id === "openai")?.models.map((m) => m.id) ?? [];
    expect(all).toContain("gpt-5.4-mini");

    // 模拟已经用 ChatGPT 登录（不发请求，只看列表）
    await new SecretCredentialStore(secrets).modify("openai", async () => ({
      type: "oauth",
      access: "a",
      refresh: "r",
      expires: Date.now() + 3_600_000,
    }));
    const sub = (await svc.listProviders()).find((p) => p.id === "openai");
    const ids = sub?.models.map((m) => m.id) ?? [];
    expect(sub?.configured).toBe("chatgpt");
    expect(ids).not.toContain("gpt-5.4-mini");
    expect(ids).toContain("gpt-5.6-luna");
    expect(await svc.isUsable({ provider: "openai", model: "gpt-5.4-mini" })).toBe(false);
    expect(await svc.isUsable({ provider: "openai", model: "gpt-5.6-luna" })).toBe(true);
    expect(svc.getModel({ provider: "openai", model: "gpt-5.6-luna" })?.api).toBe(
      "openai-responses",
    );
  });

  it("模拟 ChatGPT 订阅：会话键保持稳定，记录 Responses 总输入和推理用量", async () => {
    const secrets = new MemorySecretStore();
    const credentials = new SecretCredentialStore(secrets);
    const ref = { provider: "openai", model: "gpt-5.6-luna", thinking: "low" } as const;
    const access = "fixture-chatgpt-access";
    const clientId = "fixture-client";
    const scope = "chatgpt.tokens.use.direct";
    await credentials.modify("openai", async () => ({
      type: "oauth",
      access,
      refresh: "fixture-refresh",
      expires: 0,
      clientId,
      scopes: [scope],
    }));
    const records: ModelUsageRecord[] = [];
    const svc = new ModelService({
      secrets,
      onUsage: (record) => {
        records.push(record);
      },
    });
    const requests: Record<string, unknown>[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
      if (String(url) === "https://auth.openai.com/api/accounts/oauth/token") {
        const form = init?.body;
        if (!(form instanceof URLSearchParams)) throw new Error("缺少 OAuth 刷新表单");
        expect(form.get("grant_type")).toBe("refresh_token");
        expect(form.get("client_id")).toBe(clientId);
        return Response.json({
          access_token: access,
          refresh_token: "fixture-rotated",
          expires_in: 3600,
          scope,
        });
      }
      expect(String(url)).toBe("https://api.openai.com/v1/responses");
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${access}`);
      const request = requestBody(init);
      requests.push(request);
      const done = {
        type: "response.completed",
        response: {
          id: "resp-fixture",
          status: "completed",
          output: [],
          usage: {
            input_tokens: 200,
            input_tokens_details: { cached_tokens: 120, cache_write_tokens: 10 },
            output_tokens: 40,
            output_tokens_details: { reasoning_tokens: 27 },
            total_tokens: 240,
          },
        },
      };
      return new Response(`event: response.completed\ndata: ${JSON.stringify(done)}\n\n`, {
        headers: { "Content-Type": "text/event-stream" },
      });
    });
    vi.stubGlobal("fetch", fetch);
    try {
      const providers = await svc.listProviders();
      expect(providers.find((p) => p.id === "openai")).toMatchObject({ configured: "chatgpt" });
      // 以前存下的 ChatGPT 登录还能调用；界面上 ChatGPT 登录只在「ChatGPT 订阅」（Codex 授权）
      expect(providers.find((p) => p.id === "openai")?.methods).toEqual(["api_key"]);
      expect(providers.find((p) => p.id === "openai-codex")?.methods).toEqual(["chatgpt"]);
      expect(svc.getModel(ref)).toMatchObject({ api: "openai-responses" });
      expect(await svc.isUsable(ref)).toBe(true);
      expect(fetch).not.toHaveBeenCalled();

      const request = { ...ctx("本轮"), systemPrompt: "系统指令" };
      const opts = { slot: "main", purpose: "session", sessionId: "main-id" } as const;
      const events = await collect(svc.stream(ref, request, opts));
      await collect(svc.stream(ref, request, opts));
      await collect(
        svc.stream(ref, request, { ...opts, purpose: "branch", sessionId: "branch-id" }),
      );
      await collect(svc.stream(ref, request, { ...opts, purpose: "notes" }));
      const ping = await svc.testConnection("openai", ref.model);
      expect(ping.error).toBeUndefined();
      expect(ping.ok).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(6); // 一次刷新，四次推理和一次连接测试
      expect(requests.map((r) => r.prompt_cache_key)).toEqual([
        "main-id",
        "main-id",
        "branch-id",
        undefined,
        undefined,
      ]);
      expect(requests[1]?.input).toEqual(requests[0]?.input);
      expect(requests[2]?.input).toEqual(requests[0]?.input);
      expect(requests.every((r) => !("previous_response_id" in r))).toBe(true);
      expect(events.at(-1)).toEqual({
        type: "done",
        usage: { input: 70, output: 40, cacheRead: 120, cacheWrite: 10 },
      });
      expect(records).toHaveLength(4);
      expect(records[0]).toMatchObject({
        ...opts,
        provider: "openai",
        model: ref.model,
        usage: { input: 70, output: 40, cacheRead: 120, cacheWrite: 10, reasoning: 27 },
        cachedTokens: 120,
        cacheWriteTokens: 10,
        reasoningTokens: 27,
        contextTokens: 200,
        stopReason: "stop",
        ok: true,
      });
      expect(await credentials.read("openai")).toMatchObject({ refresh: "fixture-rotated" });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("模拟 ChatGPT 订阅（Codex 通道）：主线和支线也带会话缓存键", async () => {
    const secrets = new MemorySecretStore();
    const payload = Buffer.from(
      JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc-1" } }),
    ).toString("base64url");
    await new SecretCredentialStore(secrets).modify("openai-codex", async () => ({
      type: "oauth",
      access: `h.${payload}.s`,
      refresh: "fixture-refresh",
      expires: Date.now() + 3_600_000,
      accountId: "acc-1",
    }));
    const svc = new ModelService({ secrets });
    const ref = { provider: "openai-codex", model: "gpt-5.6-luna" } as const;
    const requests: { body: Record<string, unknown>; session: string | null }[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
      expect(String(url)).toMatch(/^https:\/\/chatgpt\.com\/backend-api\//);
      // Codex 通道的请求正文是 zstd 压缩过的字节
      const raw = init?.body;
      if (!(raw instanceof Uint8Array)) throw new Error("缺少测试请求正文");
      requests.push({
        body: JSON.parse(zstdDecompressSync(raw).toString("utf8")) as Record<string, unknown>,
        session: new Headers(init?.headers).get("session-id"),
      });
      const done = {
        type: "response.completed",
        response: {
          id: "resp-fixture",
          status: "completed",
          output: [],
          usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
        },
      };
      return new Response(`event: response.completed\ndata: ${JSON.stringify(done)}\n\n`, {
        headers: { "Content-Type": "text/event-stream" },
      });
    });
    vi.stubGlobal("fetch", fetch);
    try {
      expect(svc.getModel(ref)).toMatchObject({ api: "openai-codex-responses" });
      const request = { ...ctx("本轮"), systemPrompt: "系统指令" };
      const opts = { slot: "main", purpose: "session", sessionId: "main-id" } as const;
      await collect(svc.stream(ref, request, opts));
      await collect(
        svc.stream(ref, request, { ...opts, purpose: "branch", sessionId: "branch-id" }),
      );
      await collect(svc.stream(ref, request, { ...opts, purpose: "notes" }));
      expect(requests.map((r) => r.body.prompt_cache_key)).toEqual([
        "main-id",
        "branch-id",
        undefined,
      ]);
      expect(requests.map((r) => r.session)).toEqual(["main-id", "branch-id", null]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("ChatGPT 登录模块", () => {
  it("登录流程能加载出来（打包后也能，因为是静态注册的）", async () => {
    const svc = new ModelService({ secrets: new MemorySecretStore() });
    const abort = new AbortController();
    let url = "";
    const done = svc
      .loginChatGPT({
        signal: abort.signal,
        notify: (e) => {
          if (e.type === "auth_url") {
            url = e.url;
            abort.abort();
          }
        },
        prompt: (p) =>
          new Promise((_, reject) =>
            p.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
          ),
      })
      .catch((e: Error) => e.message);
    const msg = await done;
    expect(msg).not.toMatch(/Cannot find module/);
    expect(url).toMatch(/^https:\/\/auth\.openai\.com\//);
  }, 15_000);
});

describe("内置提供商的在线模型目录", () => {
  const codexRef = { provider: "openai-codex", model: "gpt-6.9-astra" };
  const openaiRef = { provider: "openai", model: "gpt-6.9-sol" };
  const deepseekRef = { provider: "deepseek", model: "deepseek-v5-pro" };
  const codexResponse = () =>
    Response.json(
      {
        models: [
          {
            slug: codexRef.model,
            visibility: "list",
            context_window: 456000,
            input_modalities: ["text", "image"],
            supported_reasoning_levels: [{ effort: "xhigh" }],
          },
          { slug: "gpt-6.3-astra", visibility: "list", context_window: 10 },
        ],
      },
      { headers: { etag: '"v1"' } },
    );
  const apiResponse = (id: string) => Response.json({ data: [{ id }] });

  function fixture() {
    const secrets = new MemorySecretStore();
    const fetch = vi.fn<typeof globalThis.fetch>();
    let cache: ModelCatalogCache | undefined;
    const catalog = {
      load: async () => structuredClone(cache),
      save: vi.fn(async (data: ModelCatalogCache) => {
        cache = structuredClone(data);
      }),
    };
    const options = { secrets, fetch, catalog };
    const svc = new ModelService(options);
    async function login(provider = codexRef.provider) {
      const payload = Buffer.from(
        JSON.stringify({ chatgpt_account_id: "fixture-account" }),
      ).toString("base64url");
      const access = `h.${payload}.s`;
      await new SecretCredentialStore(secrets).modify(provider, async () => ({
        type: "oauth",
        access,
        refresh: "fixture-refresh",
        expires: Date.now() + 3_600_000,
      }));
      return access;
    }
    return { svc, login, options, fetch, catalog };
  }

  it("订阅带账号和令牌，内置参数优先，重建后新模型仍可选", async () => {
    const { svc, login, fetch, catalog } = fixture();
    const token = await login();
    fetch.mockResolvedValueOnce(codexResponse());
    const builtin = { ...codexRef, model: "gpt-6.3-astra" };
    const before = svc.getModel(builtin);
    expect(await svc.refreshCatalog()).toEqual({ changed: true, errors: {} });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      "https://chatgpt.com/backend-api/codex/models?client_version=0.178.0",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    const headers = new Headers(fetch.mock.calls[0]?.[1]?.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${token}`);
    expect(headers.get("chatgpt-account-id")).toBe("fixture-account");
    expect(headers.get("originator")).toBe("pi");
    expect(headers.has("if-none-match")).toBe(false);
    expect(JSON.stringify(await catalog.load())).not.toContain(token);
    const list = (await svc.listProviders()).find((p) => p.id === codexRef.provider)?.models;
    expect(list?.filter((m) => m.id === builtin.model)).toHaveLength(1);
    expect(svc.getModel(builtin)).toBe(before);
    expect(list?.find((m) => m.id === codexRef.model)).toMatchObject({
      vision: true,
      thinking: ["minimal", "low", "medium", "high", "xhigh"],
    });
    expect(await svc.isUsable(codexRef)).toBe(true);
    svc.setCompatible([
      { id: "custom-new", name: "测试", baseUrl: "https://example.invalid", models: [{ id: "x" }] },
    ]);
    expect(svc.getModel(codexRef)).toMatchObject({
      contextWindow: 456000,
      api: "openai-codex-responses",
    });
    expect(await svc.isUsable(codexRef)).toBe(true);
  });

  it("未配置、旧 OpenAI 订阅或不匹配的凭据都不发请求", async () => {
    const { svc, login, fetch, catalog } = fixture();
    await svc.refreshCatalog();
    await login("openai");
    await login("deepseek");
    await svc.setApiKey("openai-codex", "fixture");
    expect(await svc.refreshCatalog({ force: true })).toEqual({ changed: false, errors: {} });
    expect(fetch).not.toHaveBeenCalled();
    expect(catalog.save).not.toHaveBeenCalled();
  });

  it("测试连接用新模型的 id 和模板的流式接口，重复收到同一目录不报变化", async () => {
    const { svc, fetch } = fixture();
    await svc.setApiKey("openai", "fixture-key");
    fetch.mockImplementation(async () => apiResponse(openaiRef.model));
    await svc.refreshCatalog();
    expect(await svc.refreshCatalog({ force: true })).toEqual({ changed: false, errors: {} });
    const done = {
      type: "response.completed",
      response: {
        id: "fixture",
        status: "completed",
        output: [],
        usage: { input_tokens: 2, output_tokens: 1 },
      },
    };
    const stream = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(`event: response.completed\ndata: ${JSON.stringify(done)}\n\n`, {
          headers: { "Content-Type": "text/event-stream" },
        }),
    );
    vi.stubGlobal("fetch", stream);
    try {
      expect(await svc.testConnection("openai", openaiRef.model)).toMatchObject({
        ok: true,
        model: openaiRef.model,
      });
      expect(stream.mock.calls[0]?.[0]).toBe("https://api.openai.com/v1/responses");
      expect(requestBody(stream.mock.calls[0]?.[1]).model).toBe(openaiRef.model);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("并发共用一次刷新，六小时内跳过，强制刷新和到期检查带上 ETag，304 只更新检查时间", async () => {
    const { svc, login, fetch, catalog } = fixture();
    await login();
    const now = vi.spyOn(Date, "now").mockReturnValue(100000);
    try {
      fetch
        .mockResolvedValueOnce(codexResponse())
        .mockImplementation(async () => new Response(null, { status: 304 }));
      const first = svc.refreshCatalog();
      expect(svc.refreshCatalog()).toBe(first);
      await first;
      const original = svc.getModel(codexRef);
      const ttl = 6 * 60 * 60_000;
      now.mockReturnValue(100000 + ttl - 1);
      expect((await svc.refreshCatalog()).changed).toBe(false);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(catalog.save).toHaveBeenCalledTimes(1);
      expect(await svc.refreshCatalog({ force: true })).toEqual({ changed: false, errors: {} });
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(new Headers(fetch.mock.calls[1]?.[1]?.headers).get("if-none-match")).toBe('"v1"');
      expect((await catalog.load())?.["openai-codex"]).toEqual({
        etag: '"v1"',
        checkedAt: Date.now(),
        models: [original],
      });
      expect(svc.getModel(codexRef)).toBe(original);
      now.mockReturnValue(Date.now() + ttl);
      await svc.refreshCatalog();
      expect(fetch).toHaveBeenCalledTimes(3);
    } finally {
      now.mockRestore();
    }
  });

  it("两家 API Key 各用自己的地址和凭据，缓存重启可读，退出只清掉一家", async () => {
    const { svc, fetch, options, catalog } = fixture();
    await svc.setApiKey("openai", "fixture-openai");
    await svc.setApiKey("deepseek", "fixture-deepseek");
    fetch.mockImplementation(async (url) =>
      apiResponse(String(url).includes("deepseek") ? deepseekRef.model : openaiRef.model),
    );
    expect(await svc.refreshCatalog()).toEqual({ changed: true, errors: {} });
    for (const [url, key] of [
      ["https://api.openai.com/v1/models", "fixture-openai"],
      ["https://api.deepseek.com/models", "fixture-deepseek"],
    ]) {
      expect(fetch).toHaveBeenCalledWith(
        url,
        expect.objectContaining({
          headers: expect.objectContaining({ authorization: `Bearer ${key}` }),
        }),
      );
    }
    expect(catalog.save).toHaveBeenCalledTimes(1);
    expect(svc.getModel(openaiRef)?.api).toBe("openai-responses");
    expect(svc.getModel(deepseekRef)?.api).toBe("openai-completions");
    const restored = new ModelService(options);
    await restored.loadCatalog();
    expect(await restored.isUsable(openaiRef)).toBe(true);
    expect(await restored.isUsable(deepseekRef)).toBe(true);
    await restored.refreshCatalog();
    expect(fetch).toHaveBeenCalledTimes(2);
    await restored.logout("openai");
    expect(restored.getModel(openaiRef)).toBeUndefined();
    expect(restored.getModel(deepseekRef)).toBeDefined();
    expect(Object.keys((await catalog.load()) ?? {})).toEqual(["deepseek"]);
  });

  it.each([
    [
      "断网",
      () => {
        throw new Error("断网");
      },
      /断网/,
    ],
    [
      "超时",
      () => {
        throw new DOMException("超时", "TimeoutError");
      },
      /超时/,
    ],
    ["未授权", () => new Response(null, { status: 401 }), /401/],
    ["服务出错", () => new Response(null, { status: 500 }), /500/],
    ["坏 JSON", () => new Response("不是 JSON"), /JSON/],
    ["列表格式不对", () => Response.json({ data: {} }), /格式/],
    ["没有列表", () => Response.json({ models: [] }), /格式/],
  ] as const)("一家%s时保留旧缓存，另一家正常更新", async (_label, fail, reason) => {
    const { svc, fetch, catalog } = fixture();
    await svc.setApiKey("openai", "fixture");
    await svc.setApiKey("deepseek", "fixture");
    fetch.mockResolvedValueOnce(apiResponse(openaiRef.model));
    await svc.refreshCatalog({ providers: ["openai"] });
    const cached = await catalog.load();
    fetch.mockImplementation(async (url) =>
      String(url).includes("openai") ? fail() : apiResponse(deepseekRef.model),
    );
    const result = await svc.refreshCatalog({ force: true });
    expect(result.changed).toBe(true);
    expect(result.errors).toEqual({ openai: expect.stringMatching(reason) });
    expect(svc.getModel(openaiRef)).toBeDefined();
    expect((await catalog.load())?.openai).toEqual(cached?.openai);
    expect(svc.getModel(deepseekRef)).toBeDefined();
    await svc.refreshCatalog({ force: true, providers: ["openai"] });
    expect(catalog.save).toHaveBeenCalledTimes(2);
  });

  it("退出期间返回的旧请求不会把动态模型写回来", async () => {
    const { svc, login, fetch, catalog } = fixture();
    await login();
    fetch.mockResolvedValueOnce(codexResponse());
    await svc.refreshCatalog();
    let finish!: (value: Response) => void;
    fetch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pending = svc.refreshCatalog({ force: true });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    await svc.logout(codexRef.provider);
    finish(codexResponse());
    expect((await pending).changed).toBe(false);
    expect(svc.getModel(codexRef)).toBeUndefined();
    expect(await catalog.load()).toEqual({});
  });
});
