/**
 * 页面上的一次性模型调用（判分、错因、识别照片）：按槽位挑模型，带图片，要回一个 JSON 对象。
 * 会话之外的调用都走这里，和会话引擎互不影响。
 */
import type { Context } from "@earendil-works/pi-ai";
import type { SettingsRepo } from "@vesper/db";
import type { ModelPurpose, ModelService, SlotConfig } from "@vesper/models";
import { type ImageRef, readImageBase64 } from "../files.ts";

export interface AskJson {
  /** 用哪个槽位；没设就退回主模型 */
  attempts?: 1 | 2;
  slot?: "main" | "cheap" | "vision";
  purpose: Extract<
    ModelPurpose,
    "grade" | "diagnose" | "mistake_diagnose" | "english_review" | "english_drill" | "ocr"
  >;
  system: string;
  text: string;
  images?: ImageRef[];
  signal?: AbortSignal;
}

export class ModelUnavailable extends Error {}

async function pickModel(
  models: ModelService,
  settings: SettingsRepo,
  slot: AskJson["slot"] = "main",
) {
  const slots = await settings.get<SlotConfig>("models.slots", {});
  const selected = slots[slot] ? slot : "main";
  const ref = slots[selected];
  if (!ref || !models.getModel(ref))
    throw new ModelUnavailable("还没选模型，去「设置 → 模型」选一个主模型");
  if (!(await models.isUsable(ref)))
    throw new ModelUnavailable("模型还没登录或没填 API Key，去「设置 → 模型」看一下");
  return { ref, slot: selected };
}

export const parseJson = (raw: string) => {
  const t = raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
  const i = t.indexOf("{");
  const j = t.lastIndexOf("}");
  return JSON.parse(i >= 0 && j > i ? t.slice(i, j + 1) : t) as Record<string, unknown>;
};

export async function askJson(
  deps: { models: ModelService; settings: SettingsRepo; filesDir?: string | undefined },
  a: AskJson,
): Promise<Record<string, unknown>> {
  const { ref, slot } = await pickModel(deps.models, deps.settings, a.slot);
  const content: Exclude<
    Extract<Context["messages"][number], { role: "user" }>["content"],
    string
  > = [{ type: "text", text: a.text }];
  for (const img of a.images ?? []) {
    const data = readImageBase64(deps.filesDir, img.path);
    if (data) content.push({ type: "image", data, mimeType: img.mime });
  }
  const ctx: Context = {
    systemPrompt: `${a.system}\n\n只输出一个 JSON 对象，不要别的文字。`,
    messages: [{ role: "user", content, timestamp: Date.now() }],
  };
  let lastErr: Error | null = null;
  // JSON 偶尔写坏：再要一次
  for (let attempt = 0; attempt < (a.attempts ?? 2); attempt++) {
    let out = "";
    let err = "";
    for await (const ev of deps.models.stream(ref, ctx, {
      purpose: a.purpose,
      slot,
      ...(a.signal ? { signal: a.signal } : {}),
    })) {
      if (ev.type === "text") out += ev.delta;
      else if (ev.type === "error") err = ev.message;
    }
    if (err) throw new Error(err);
    try {
      return parseJson(out);
    } catch (e) {
      lastErr = e as Error;
    }
  }
  throw new Error(`模型回的不是 JSON：${lastErr?.message ?? ""}`);
}
