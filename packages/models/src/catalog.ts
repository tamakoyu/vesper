import type { Api, Model } from "@earendil-works/pi-ai";

export type CatalogProvider = "openai" | "openai-codex" | "deepseek";
export interface CatalogEntry {
  models: Model<Api>[];
  checkedAt: number;
  etag?: string;
}
export type ModelCatalogCache = Partial<Record<CatalogProvider, CatalogEntry>>;

const VERSION = /\d+(?:\.\d+)*/;
const NOT_CHAT = /realtime|audio|tts|transcribe|search|embed|moderation|image|instruct|oss/i;

export function seriesSignature(id: string): string {
  return id.replace(/\d+(?:\.\d+)*/g, "#");
}

function version(id: string) {
  return id.match(VERSION)?.[0];
}

function compareVersions(a: string, b: string) {
  const left = version(a)?.split(".").map(Number) ?? [];
  const right = version(b)?.split(".").map(Number) ?? [];
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const diff = (left[i] ?? -1) - (right[i] ?? -1);
    if (diff) return diff;
  }
  return 0;
}

function prefix(id: string) {
  // deepseek-v4-pro 和 deepseek-flash 共用前缀。没有版本的别名也按前缀找模板。
  if (id.startsWith("deepseek")) return "deepseek";
  const index = id.search(/\d/);
  return index >= 0 ? id.slice(0, index) : (id.match(/^[^-]+-/)?.[0] ?? id);
}

/** 只从当前提供商的内置目录挑，避免新模型接连套用上次猜出来的参数。 */
export function pickTemplate(id: string, builtins: readonly Model<Api>[]) {
  const signature = seriesSignature(id);
  const family = prefix(id);
  const sameSeries = builtins.filter((m) => seriesSignature(m.id) === signature);
  const candidates = sameSeries.length
    ? sameSeries
    : builtins.filter((m) => prefix(m.id) === family);
  let best: Model<Api> | undefined;
  for (const model of candidates) {
    if (!best || compareVersions(model.id, best.id) > 0 || !version(best.id)) best = model;
  }
  return best;
}

function modelName(template: Model<Api>, id: string, fallback: string) {
  const oldVersion = version(template.id);
  const newVersion = version(id);
  // 只有同系列才换版本号：gpt-7-nova 借 gpt-6.2-astra 的参数时不能叫「GPT-7 Astra」
  return seriesSignature(template.id) === seriesSignature(id) &&
    oldVersion &&
    newVersion &&
    template.name.includes(oldVersion)
    ? template.name.replace(oldVersion, newVersion)
    : fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function applyCodexFields(model: Model<Api>, item: Record<string, unknown>) {
  const {
    context_window: window,
    input_modalities: inputs,
    supported_reasoning_levels: levels,
  } = item;
  if (typeof window === "number" && Number.isSafeInteger(window) && window > 0)
    model.contextWindow = window;
  model.input = Array.isArray(inputs) && inputs.includes("image") ? ["text", "image"] : ["text"];
  if (model.thinkingLevelMap) {
    const efforts = new Set(
      Array.isArray(levels) ? levels.filter(isRecord).map((level) => level.effort) : [],
    );
    // pi-ai 只在有映射时才开放这两档，不能改到内置模板或同系列的其他模型。
    model.thinkingLevelMap = { ...model.thinkingLevelMap };
    if (!efforts.has("xhigh")) delete model.thinkingLevelMap.xhigh;
    if (!efforts.has("max")) delete model.thinkingLevelMap.max;
  }
}

/**
 * 整份列表格式不对时抛错，让调用方保留旧缓存，不能当成远端主动撤下了全部模型。
 * 单个条目不认识就跳过：远端加一条新格式的条目，不该让其余新模型都拉不到。
 */
export function parseCatalog(
  provider: CatalogProvider,
  body: unknown,
  builtins: readonly Model<Api>[],
): Model<Api>[] {
  const codex = provider === "openai-codex";
  const items: unknown = isRecord(body) ? body[codex ? "models" : "data"] : undefined;
  if (!Array.isArray(items)) throw new Error("模型列表格式不对");
  const seen = new Set(builtins.map((m) => m.id));
  const models: Model<Api>[] = [];
  for (const item of items) {
    if (!isRecord(item)) continue;
    const id = codex ? item.slug : item.id;
    if (typeof id !== "string" || !id.trim()) continue;
    if (seen.has(id)) continue;
    if (codex && item.visibility !== "list") continue;
    if (
      provider === "openai" &&
      (!id.startsWith("gpt-") || NOT_CHAT.test(id) || /-\d{4}-\d{2}-\d{2}$/.test(id))
    )
      continue;
    if (provider === "deepseek" && !id.startsWith("deepseek")) continue;
    const template = pickTemplate(id, builtins);
    if (!template) continue;
    const fallback = codex && typeof item.display_name === "string" ? item.display_name : id;
    const model = { ...template, id, name: modelName(template, id, fallback) };
    if (codex) applyCodexFields(model, item);
    models.push(model);
    seen.add(id);
  }
  return models;
}
