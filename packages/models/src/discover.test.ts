import { expect, it } from "vitest";
import { classifyModel, discoverModels } from "./discover.ts";

const reply = (status: number, body: unknown) =>
  (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

it("读模型列表：带上 Key，只留能对话的模型，按名字推测看图和思考", async () => {
  let auth = "";
  let url = "";
  const fetchImpl = (async (u: string, init: RequestInit) => {
    url = u;
    auth = (init.headers as Record<string, string>).Authorization ?? "";
    return new Response(
      JSON.stringify({
        data: [
          { id: "qwen-plus" },
          { id: "qwen-vl-max" },
          { id: "text-embedding-v3" },
          { id: "qwq-plus" },
          { id: "cosyvoice-v1" },
          { id: "qwen-plus" },
          { id: "wanx2.1-t2i-turbo" },
        ],
      }),
    );
  }) as unknown as typeof fetch;
  const models = await discoverModels("https://x.test/v1/", " sk-1 ", fetchImpl);
  expect(url).toBe("https://x.test/v1/models");
  expect(auth).toBe("Bearer sk-1");
  expect(models).toEqual([
    { id: "qwen-plus", vision: false, reasoning: false },
    { id: "qwen-vl-max", vision: true, reasoning: false },
    { id: "qwq-plus", vision: false, reasoning: true },
  ]);
});

it("Key 错、没有列表、连不上都给出能看懂的原因", async () => {
  await expect(discoverModels("https://x.test/v1", "k", reply(401, {}))).rejects.toThrow("Key");
  await expect(discoverModels("https://x.test/v1", "k", reply(404, {}))).rejects.toThrow(
    "模型列表",
  );
  await expect(discoverModels("https://x.test/v1", "k", reply(200, { ok: 1 }))).rejects.toThrow(
    "模型列表",
  );
  const down = (async () => {
    throw new TypeError("fetch failed");
  }) as unknown as typeof fetch;
  await expect(discoverModels("https://x.test/v1", "k", down)).rejects.toThrow("连不上");
  await expect(discoverModels("ftp://x", "k", down)).rejects.toThrow("http");
});

it("看图模型的推测不把版本号当成视觉标记", () => {
  expect(classifyModel("glm-4v-plus").vision).toBe(true);
  expect(classifyModel("deepseek-v3").vision).toBe(false);
  expect(classifyModel("moonshot-v1-8k").vision).toBe(false);
  expect(classifyModel("deepseek-reasoner").reasoning).toBe(true);
});
