import type { AssistantMessage, Context, Message, Model } from "@earendil-works/pi-ai";
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  getCurrentSystemPrompt,
} from "@earendil-works/pi-ai";
import { MemorySecretStore, ModelService } from "@vesper/models";
import { expect, it } from "vitest";
import { contextPlan, estimateInput, materialBudget, summarize } from "./compaction.ts";

const model = {
  provider: "openai-codex",
  api: "openai-codex-responses",
  id: "test",
  input: ["text", "image"],
  contextWindow: 272000,
  maxTokens: 128000,
} as Model<string>;
const prefix = { system: 6000, tools: 0 };
const user = (content: Extract<Message, { role: "user" }>["content"]): Message => ({
  role: "user",
  content,
  timestamp: 0,
});
const image = (n: number) => {
  const header = Buffer.alloc(24);
  header.write("89504e470d0a1a0a", "hex");
  header.writeUInt32BE(n, 16);
  header.writeUInt32BE(n, 20);
  return { type: "image" as const, mimeType: "image/png", data: header.toString("base64") };
};
function example() {
  const reply: AssistantMessage = {
    ...fauxAssistantMessage([
      { type: "thinking", thinking: "说明", thinkingSignature: "x".repeat(360000) },
      { type: "text", text: "已讲", textSignature: "y".repeat(90000) },
    ]),
    model: model.id,
    provider: model.provider,
    api: model.api,
    usage: {
      ...fauxAssistantMessage("").usage,
      input: 107,
      cacheRead: 44000,
      cacheWrite: 1000,
      output: 700,
      reasoning: 600,
      totalTokens: 45807,
    },
  };
  const context: Context = {
    systemPrompt: "提".repeat(6000),
    messages: [
      user([...Array(12).fill(image(576)), { type: "text", text: "历史".repeat(9000) }]),
      reply,
      user("继续"),
    ],
  };
  return { reply, context };
}
const entries = (ctx: Context) => ctx.messages.map((message, seq) => ({ seq, message }));
it("同模型用实报输入含缓存，加上输出一次和增量，签名和多图不会挤掉笔记", () => {
  const { context } = example();
  expect(
    contextPlan(model, context.systemPrompt ?? "", [], entries(context), null, false, prefix),
  ).toBe(0);
  expect(materialBudget(model, context, prefix)).toBeGreaterThan(30000);
  const input = estimateInput(model, context, prefix);
  expect(input).toBeGreaterThan(45807);
  expect(input).toBeLessThan(46000);
  context.messages.push(user("新增".repeat(4000)));
  expect(estimateInput(model, context, prefix)).toBeGreaterThan(input + 7000);
});
it("换模型、缺用量、前缀变化、刚压缩后整估，不把签名作明文，不回退到更早的用量", () => {
  const { context, reply } = example();
  const full = estimateInput(model, context, null);
  expect(full).toBeLessThan(42000);
  expect(estimateInput(model, context, { system: 5, tools: 0 })).toBe(full);
  expect(estimateInput(model, context, { system: 6000, tools: 4000 })).toBe(full);
  expect(estimateInput({ ...model, id: "other" }, context, prefix)).toBeLessThanOrEqual(full);
  expect(estimateInput({ ...model, provider: "other" }, context, prefix)).toBeLessThanOrEqual(full);
  expect(
    estimateInput({ ...model, api: "openai-completions" }, context, prefix),
  ).toBeLessThanOrEqual(full);
  const smaller = { ...model, id: "small", contextWindow: 16000 };
  expect(
    contextPlan(smaller, context.systemPrompt ?? "", [], entries(context), null, false, prefix),
  ).toBeGreaterThan(0);
  context.messages.push({
    ...reply,
    usage: { ...reply.usage, input: 0, cacheRead: 0, cacheWrite: 0 },
  });
  expect(estimateInput(model, context, prefix)).toBe(estimateInput(model, context, null));
});
it("图片按尺寸、视觉能力估，未知尺寸留余量", () => {
  const count = (n: number, m = model) => estimateInput(m, { messages: [user([image(n)])] }, null);
  expect(count(320)).toBeLessThan(count(1280));
  expect(count(0)).toBeGreaterThan(800);
  expect(count(0)).toBeLessThan(3000);
  expect(count(1280, { ...model, input: ["text"] })).toBeLessThan(100);
});
it("接近上限才折叠，保留最新工具整组，强制路径不受正常用量影响", () => {
  const { context, reply } = example();
  reply.content.push({ type: "toolCall", name: "lookup", id: "t", arguments: {} });
  context.messages.splice(1, 0, user("本轮"));
  context.messages[3] = {
    role: "toolResult",
    toolName: "lookup",
    toolCallId: "t",
    content: [{ type: "text", text: "结果" }],
    isError: false,
    timestamp: 0,
  };
  const plan = (force = false) =>
    contextPlan(model, context.systemPrompt ?? "", [], entries(context), null, force, prefix);
  expect(plan()).toBe(0);
  expect(plan(true)).toBe(1);
  reply.usage.input += 170000;
  reply.usage.totalTokens += 170000;
  expect(plan()).toBe(1);
});
const ref = { provider: "faux", model: "faux-echo" };
function summaryTest() {
  const models = new ModelService({
    secrets: new MemorySecretStore(),
    withFaux: { tokensPerSecond: 0 },
  });
  return {
    models,
    run: () =>
      summarize(models, ref, "session", model, null, entries({ messages: [user("旧对话")] })),
  };
}
it("摘要截断后用较短要求重写，输出额度突破旧上限", async () => {
  const { models, run } = summaryTest();
  const limits: number[] = [];
  models.scriptFaux([
    (_, opts) => {
      limits.push(opts?.maxTokens ?? 0);
      return fauxAssistantMessage("未完", { stopReason: "length" });
    },
    (_, opts) => {
      limits.push(opts?.maxTokens ?? 0);
      return fauxAssistantMessage("重写完成。");
    },
  ]);
  const result = await run();
  expect(result.summary).toBe("重写完成。");
  expect(limits).toHaveLength(2);
  expect(limits[0]).toBeGreaterThan(1024);
});
it("两次截断只收完整段落并标出缺失，空输出和错误不当摘要", async () => {
  const { models, run } = summaryTest();
  models.scriptFaux([
    fauxAssistantMessage("无整段", { stopReason: "length" }),
    fauxAssistantMessage("完整。\n\n半截", { stopReason: "length" }),
    fauxAssistantMessage(""),
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "故障" }),
  ]);
  const result = await run();
  expect(result.summary).toContain("完整。");
  expect(result.summary).not.toContain("半截");
  expect(result.partial).toBe(true);
  await expect(run()).rejects.toThrow();
  await expect(run()).rejects.toThrow();
});

it("推理未单列时输出只算一次，Responses 不回放未签名思考，Completions 按原字段回放", () => {
  const { context, reply } = example();
  const signed = estimateInput(model, context, prefix);
  delete reply.usage.reasoning;
  reply.content[0] = {
    type: "thinking",
    thinking: "长".repeat(300),
    thinkingSignature: '{"type":"reasoning"}',
  };
  expect(estimateInput(model, context, prefix)).toBe(signed);
  reply.usage.reasoning = 600;
  reply.content[0] = { type: "thinking", thinking: "长".repeat(300) };
  expect(estimateInput(model, context, prefix)).toBe(signed - 600);
  reply.api = "openai-completions";
  const completions = { ...model, api: reply.api };
  expect(estimateInput(completions, context, prefix)).toBe(signed - 600);
  reply.content[0].thinkingSignature = "reasoning_content";
  expect(estimateInput(completions, context, prefix)).toBe(signed);
});

it("摘要的窗口、模型上限和重写篇幅都生效，累计两次用量", async () => {
  const { models } = summaryTest();
  const prompts: string[] = [];
  const limits: number[] = [];
  const record: FauxResponseFactory = (ctx, opts) => {
    prompts.push(getCurrentSystemPrompt(ctx.messages) ?? "");
    limits.push(opts?.maxTokens ?? 0);
    return prompts.length === 1
      ? fauxAssistantMessage("第一次被截断。", { stopReason: "length" })
      : fauxAssistantMessage("简短。");
  };
  models.scriptFaux([record, record, record]);
  const run = (maxTokens: number) =>
    summarize(
      models,
      ref,
      "session",
      { ...model, contextWindow: 32000, maxTokens },
      null,
      entries({ messages: [user("历史")] }),
    );
  const result = await run(3000);
  expect(result.usage.output).toBeGreaterThan(1);
  await run(700);
  expect(limits).toEqual([2000, 2000, 700]);
  expect(prompts[0]).toContain("666字");
  expect(prompts[1]).toContain("285字");
});

it("强制压缩时，未判的作答和续学指令一起留下", () => {
  const { context } = example();
  context.messages.push(example().reply, user("【作答】三"), user("【续学】先批改"));
  const all = entries(context);
  expect(contextPlan(model, "", [], all, null, true)).toBe(all.length - 2);
  // 作答长到装不下时，仍能只留最后一条。
  all[all.length - 2] = { seq: 4, message: user("长".repeat(400000)) };
  expect(contextPlan(model, "", [], all, null, true)).toBe(all.length - 1);
});
