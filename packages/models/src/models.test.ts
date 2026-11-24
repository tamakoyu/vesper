import type { Context } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { SecretCredentialStore } from "./credentials.ts";
import { MemorySecretStore } from "./secrets.ts";
import { explainError, FAUX_PROVIDER, ModelService } from "./service.ts";
import type { ChatEvent } from "./types.ts";

const ctx = (text: string): Context => ({
  messages: [{ role: "user", content: text, timestamp: Date.now() }],
});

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
    expect(openai?.methods).toEqual(["chatgpt", "api_key"]);
    expect(openai?.configured).toBeUndefined();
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
