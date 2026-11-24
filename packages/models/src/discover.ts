/**
 * 读 OpenAI 兼容接口的模型列表（GET {baseUrl}/models），只留能对话的模型，
 * 并按模型名推测能不能看图、是不是思考模型。推测不了的，用户加完后可以删掉重加。
 */

export interface DiscoveredModel {
  id: string;
  vision: boolean;
  reasoning: boolean;
}

/** 向量、语音、画图、审核、重排这类模型不能用来对话。 */
const NOT_CHAT =
  /embed|rerank|tts|asr|whisper|speech|audio|paraformer|sambert|cosyvoice|wanx|wan2|flux|stable-diffusion|dall-e|image-|-image|moderation|transcri|realtime|gte-|text-similarity|sensevoice/i;
const VISION =
  /(?:^|[-_.])vl|vision|(?:^|[-_.])\d*v(?:$|[-_.])|4v|4\.\dv|omni|qvq|kimi-latest|moonshot-v1-[\w-]*vision/i;
const REASONING = /qwq|qvq|reasoner|thinking|(?:^|[-_])r1(?:$|[-_])|deepseek-r/i;

export function classifyModel(id: string): DiscoveredModel {
  return { id, vision: VISION.test(id), reasoning: REASONING.test(id) };
}

export async function discoverModels(
  baseUrl: string,
  key: string,
  fetchImpl: typeof fetch = fetch,
): Promise<DiscoveredModel[]> {
  const url = `${baseUrl.trim().replace(/\/+$/, "")}/models`;
  if (!/^https?:\/\//.test(url)) throw new Error("地址要以 http(s):// 开头");
  let res: Response;
  try {
    res = await fetchImpl(url, {
      headers: key.trim() ? { Authorization: `Bearer ${key.trim()}` } : {},
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    const timeout = (err as Error).name === "TimeoutError";
    throw new Error(timeout ? "接口 10 秒没有回应" : "连不上这个地址");
  }
  if (res.status === 401 || res.status === 403) throw new Error("Key 不对，或者没有权限");
  if (res.status === 404) throw new Error("这个接口不提供模型列表");
  if (!res.ok) throw new Error(`接口返回 ${res.status}`);
  const body = (await res.json().catch(() => null)) as {
    data?: unknown[];
    models?: unknown[];
  } | null;
  const items = Array.isArray(body?.data)
    ? body.data
    : Array.isArray(body?.models)
      ? body.models
      : null;
  if (!items) throw new Error("这个接口不提供模型列表");
  const ids = items
    .map((m) =>
      typeof m === "string"
        ? m
        : typeof m === "object" && m
          ? String(
              (m as { id?: unknown; name?: unknown }).id ?? (m as { name?: unknown }).name ?? "",
            )
          : "",
    )
    .map((id) => id.trim())
    .filter((id) => id && !NOT_CHAT.test(id));
  return [...new Set(ids)].sort((a, b) => a.localeCompare(b)).map(classifyModel);
}
