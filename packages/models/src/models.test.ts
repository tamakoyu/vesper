import type { Context } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { SecretCredentialStore } from "./credentials.ts";
import { MemorySecretStore } from "./secrets.ts";
import { FAUX_PROVIDER, ModelService } from "./service.ts";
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
      { id: "qwen-plus", name: "qwen-plus", vision: false },
      { id: "qwen-vl-max", name: "qwen-vl-max", vision: true },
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
