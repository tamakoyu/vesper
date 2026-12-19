import { createHash } from "node:crypto";
import type { Context, ImageContent, StopReason, Usage } from "@earendil-works/pi-ai";
import type { ModelPurpose, SlotId, ThinkingLevel } from "./types.ts";

export interface ModelUsageRecord {
  at: number;
  slot: SlotId | "unknown";
  provider: string;
  model: string;
  purpose: ModelPurpose | "unknown";
  sessionId: string | null;
  jobId: string | null;
  usage: Usage | null;
  cachedTokens: number | null;
  cacheWriteTokens: number | null;
  reasoningTokens: number | null;
  contextTokens: number | null;
  contextWindow: number | null;
  breakdown: ReturnType<typeof estimateContext> | null;
  ms: number;
  stopReason: StopReason;
  ok: boolean;
}

export interface ModelTraceRecord extends ModelUsageRecord {
  request: ReturnType<typeof traceRequest> | null;
}

/** 保留供应商总输入，并区分分项缺失和明确返回 0。 */
export function reportedTokenFields(api: string, event: unknown) {
  const data = event as {
    usage?: Record<string, unknown>;
    choices?: { usage?: Record<string, unknown> }[];
    type?: string;
    response?: { usage?: Record<string, unknown> };
  } | null;
  if (api === "openai-completions") {
    const usage = data?.usage ?? data?.choices?.[0]?.usage;
    if (!usage) return;
    const details = usage.prompt_tokens_details as Record<string, unknown> | null;
    const output = usage.completion_tokens_details as Record<string, unknown> | null;
    return {
      input: typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : null,
      cacheRead:
        typeof (details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? usage.cached_tokens) ===
        "number",
      cacheWrite: typeof details?.cache_write_tokens === "number",
      reasoning:
        typeof output?.reasoning_tokens === "number" || typeof usage.reasoning_tokens === "number",
    };
  }
  if (
    data?.type === "response.completed" ||
    data?.type === "response.incomplete" ||
    (api === "openai-codex-responses" && data?.type === "response.done")
  ) {
    const usage = data.response?.usage;
    if (!usage) return;
    const details = usage.input_tokens_details as Record<string, unknown> | null;
    const output = usage.output_tokens_details as Record<string, unknown> | null;
    return {
      input: typeof usage.input_tokens === "number" ? usage.input_tokens : null,
      cacheRead: typeof details?.cached_tokens === "number",
      cacheWrite: typeof details?.cache_write_tokens === "number",
      reasoning: typeof output?.reasoning_tokens === "number",
    };
  }
}

function textTokens(text: string, json = false) {
  let quarters = 0;
  for (const char of text) {
    if (char.charCodeAt(0) > 127) quarters += 4;
    else if (json && '{}[]:,"\\'.includes(char)) quarters += 2;
    else quarters++;
  }
  return Math.ceil(quarters / 4);
}

export function contentTokens(text: string) {
  const first = text.trimStart()[0];
  if (first === "{" || first === "[") {
    try {
      JSON.parse(text);
      return textTokens(text, true);
    } catch {
      // Markdown 等普通文本也可能以括号开头。
    }
  }
  return textTokens(text);
}

export function imageDimensions(bytes: Buffer) {
  if (bytes.length >= 24 && bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a")
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  if (bytes.length >= 10 && /^GIF8[79]a$/.test(bytes.toString("ascii", 0, 6)))
    return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
  if (
    bytes.length >= 25 &&
    bytes.toString("ascii", 0, 4) === "RIFF" &&
    bytes.toString("ascii", 8, 12) === "WEBP"
  ) {
    const chunk = bytes.toString("ascii", 12, 16);
    if (chunk === "VP8X" && bytes.length >= 30)
      return { width: 1 + bytes.readUIntLE(24, 3), height: 1 + bytes.readUIntLE(27, 3) };
    if (chunk === "VP8L" && bytes[20] === 0x2f) {
      const size = bytes.readUInt32LE(21);
      return { width: 1 + (size & 0x3fff), height: 1 + ((size >>> 14) & 0x3fff) };
    }
    if (
      chunk === "VP8 " &&
      bytes.length >= 30 &&
      bytes.subarray(23, 26).toString("hex") === "9d012a"
    )
      return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    for (let i = 2; i + 3 < bytes.length && bytes[i] === 0xff; ) {
      if (bytes[i + 1] === 0xff) {
        i++;
        continue;
      }
      const marker = bytes[i + 1] as number;
      if (marker === 0xda || marker === 0xd9) break;
      const size = bytes.readUInt16BE(i + 2);
      if (size < 2 || i + 2 + size > bytes.length) break;
      if (size >= 8 && marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
        return { width: bytes.readUInt16BE(i + 7), height: bytes.readUInt16BE(i + 5) };
      i += 2 + size;
    }
  }
}

/** 只比较请求前缀时无需扫描整段历史或解码图片。 */
export function estimatePrefix(context: Pick<Context, "systemPrompt" | "tools">) {
  let system = 0;
  let tools = 0;
  for (const line of context.systemPrompt?.split(/(?<=\n)/) ?? []) system += textTokens(line);
  for (const tool of context.tools ?? []) tools += textTokens(JSON.stringify(tool), true);
  return { system, tools };
}

/** 沿用 A6 的文字和图片估算口径，保留用量明细的历史可比性。 */
export function estimateContext(context: Context, purpose: ModelUsageRecord["purpose"]) {
  const counts = { ...estimatePrefix(context), history: 0, toolResults: 0, images: 0, current: 0 };
  const lastUser =
    purpose === "compaction"
      ? -1
      : context.messages.findLastIndex((message) => message.role === "user");
  for (const [i, message] of context.messages.entries()) {
    const kind =
      message.role === "toolResult" ? "toolResults" : i === lastUser ? "current" : "history";
    counts[kind] += 4;
    if (message.role === "toolResult")
      counts[kind] += textTokens(`${message.toolName}:${message.toolCallId}`);
    if (typeof message.content === "string") {
      counts[kind] += contentTokens(message.content);
      continue;
    }
    for (const block of message.content) {
      if (block.type === "image") {
        const size = imageDimensions(Buffer.from(block.data, "base64"));
        counts.images +=
          size?.width && size.height
            ? Math.ceil(size.width / 32) * Math.ceil(size.height / 32)
            : 4096;
      } else if (block.type === "text") counts[kind] += contentTokens(block.text);
      else if (block.type === "thinking") counts[kind] += textTokens(block.thinking);
      else if (block.type === "toolCall") {
        const { id, name, arguments: args } = block;
        counts[kind] += textTokens(JSON.stringify({ id, name, arguments: args }), true);
      }
    }
  }
  return counts;
}

/** 拍下适配前的请求。图片块只保留格式、尺寸、字节数和内容哈希。 */
export function traceRequest(context: Context, thinking?: ThinkingLevel, maxTokens?: number) {
  const request = {
    system: context.systemPrompt ?? null,
    tools: context.tools ?? [],
    messages: context.messages,
    thinking,
    maxTokens,
  };
  return JSON.parse(
    JSON.stringify(request, (_key, value) => {
      const image = value as Partial<ImageContent> | null | undefined;
      if (image?.type !== "image" || typeof image.data !== "string") return value;
      const bytes = Buffer.from(image.data, "base64");
      return {
        type: "image",
        mimeType: image.mimeType,
        bytes: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        ...imageDimensions(bytes),
      };
    }),
  ) as Record<string, unknown>;
}
