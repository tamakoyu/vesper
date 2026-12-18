import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { describe, expect, it } from "vitest";
import { parseCatalog, pickTemplate, seriesSignature } from "./catalog.ts";

const codex = openaiCodexProvider()
  .getModels()
  .filter((m) => m.id !== "gpt-6.3-astra");
const astra = codex.find((m) => m.id === "gpt-6.2-astra");
if (!astra) throw new Error("测试需要内置的 gpt-6.2-astra");
const deepseek = deepseekProvider().getModels();

describe("从内置目录挑模板", () => {
  it("同系列优先，版本按数字逐段比", () => {
    expect(seriesSignature("gpt-6.3-astra")).toBe("gpt-#-astra");
    expect(seriesSignature("deepseek-v5-pro")).toBe("deepseek-v#-pro");
    expect(pickTemplate("gpt-6.3-astra", codex)).toBe(astra);
    expect(pickTemplate("deepseek-v5-pro", deepseek)?.id).toBe("deepseek-v4-pro");
    const newer = { ...astra, id: "gpt-6.10-astra" };
    const models = [newer, ...codex, { ...astra, id: "gpt-7-sol" }];
    expect(pickTemplate("gpt-8-astra", models)).toBe(newer);
    expect(pickTemplate("gpt-7-nova", models)?.id).toBe("gpt-7-sol");
  });

  it("同前缀都没有版本取最后一个，前缀也不匹配就跳过", () => {
    const aliases = ["deepseek-a", "deepseek-b"].map((id) => ({ ...astra, id }));
    expect(pickTemplate("deepseek-chat", aliases)).toBe(aliases[1]);
    expect(pickTemplate("gpt-nova-latest", [astra])).toBe(astra);
    expect(pickTemplate("other-1", codex)).toBeUndefined();
    expect(parseCatalog("openai", { data: [{ id: "gpt-7-nova" }] }, [])).toEqual([]);
  });
});

describe("把远端目录补到内置模型后面", () => {
  it("ChatGPT 只收可见的新模型，沿用模板并收窄输入和思考档位", () => {
    const entry = {
      slug: "gpt-6.3-astra",
      display_name: "远端名",
      visibility: "list",
      context_window: 400000,
      input_modalities: ["text", "image", "audio"],
      supported_reasoning_levels: [
        { effort: "xhigh" },
        { effort: "ultra" },
        { effort: "persistent" },
      ],
    };
    const models = parseCatalog(
      "openai-codex",
      {
        models: [
          entry,
          entry,
          { ...entry, slug: astra.id },
          { ...entry, slug: "gpt-8-astra", visibility: "hide" },
          {
            slug: "gpt-9-astra",
            visibility: "list",
            supported_reasoning_levels: [{ effort: "max" }],
          },
        ],
      },
      codex,
    );
    expect(models).toHaveLength(2);
    const [first, second] = models;
    if (!first || !second) throw new Error("缺少动态模型");
    expect(first).toMatchObject({
      id: entry.slug,
      name: "GPT-6.3 Astra",
      contextWindow: 400000,
      input: ["text", "image"],
      provider: astra.provider,
      baseUrl: astra.baseUrl,
      api: astra.api,
      maxTokens: astra.maxTokens,
      compat: astra.compat,
      cost: astra.cost,
      inputLimits: astra.inputLimits,
    });
    expect(getSupportedThinkingLevels(first)).toEqual([
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    expect(second.input).toEqual(["text"]);
    expect(second.contextWindow).toBe(astra.contextWindow);
    expect(getSupportedThinkingLevels(second)).toEqual(["minimal", "low", "medium", "high", "max"]);
    expect(astra.thinkingLevelMap).toMatchObject({ xhigh: "xhigh", max: "max" });
  });

  it("模板名没有版本时订阅用显示名，其他用 id，模板没有的思考等级不添加", () => {
    const templates = [{ ...astra, name: "Astra", thinkingLevelMap: { high: "high" } }];
    const item = {
      slug: "gpt-6.3-astra",
      display_name: "新模型",
      visibility: "list",
      supported_reasoning_levels: [{ effort: "max" }],
    };
    const [model] = parseCatalog("openai-codex", { models: [item] }, templates);
    expect(model?.name).toBe("新模型");
    expect(model?.thinkingLevelMap).toEqual({ high: "high" });
    expect(parseCatalog("openai", { data: [{ id: item.slug }] }, templates)[0]?.name).toBe(
      item.slug,
    );
  });

  it("OpenAI 去掉非对话模型、快照和非 gpt 系列", () => {
    const data = [
      "gpt-7-astra",
      "gpt-7-astra-2026-12-01",
      "o9",
      "text-embedding-3",
      ...[
        "realtime",
        "audio",
        "tts",
        "transcribe",
        "search",
        "embedding",
        "moderation",
        "image",
        "instruct",
        "oss",
      ].map((suffix) => `gpt-7-${suffix}`),
    ].map((id) => ({ id }));
    expect(parseCatalog("openai", { data }, openaiProvider().getModels()).map((m) => m.id)).toEqual(
      ["gpt-7-astra"],
    );
  });

  it("跨系列借参数时不套模板的名字", () => {
    const [model] = parseCatalog("openai", { data: [{ id: "gpt-7-nova" }] }, [astra]);
    expect(model?.contextWindow).toBe(astra.contextWindow);
    expect(model?.name).toBe("gpt-7-nova");
    const [remote] = parseCatalog(
      "openai-codex",
      { models: [{ slug: "gpt-7-nova", display_name: "GPT-7-Nova", visibility: "list" }] },
      [astra],
    );
    expect(remote?.name).toBe("GPT-7-Nova");
  });

  it("单个条目不认识只跳过它，整份格式不对才报错", () => {
    const data = [null, { id: 42 }, { object: "model" }, { id: "gpt-6.9-astra" }];
    expect(parseCatalog("openai", { data }, [astra]).map((m) => m.id)).toEqual(["gpt-6.9-astra"]);
    expect(() => parseCatalog("openai", { models: [] }, [astra])).toThrow("格式不对");
  });

  it("DeepSeek 保留别名和新版本，跳过其他厂商", () => {
    const data = ["deepseek-v5-pro", "deepseek-chat", "gpt-7"].map((id) => ({ id }));
    expect(parseCatalog("deepseek", { data }, deepseek).map((m) => m.name)).toEqual([
      "DeepSeek V5 Pro",
      "deepseek-chat",
    ]);
  });
});
