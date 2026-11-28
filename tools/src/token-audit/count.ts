import { createHash } from "node:crypto";
import type { AssistantMessage, Context, ImageContent, ToolCall } from "@earendil-works/pi-ai";

export const inputKinds = [
  "system",
  "tools",
  "current",
  "history",
  "toolResults",
  "images",
  "summary",
] as const;
type InputKind = (typeof inputKinds)[number];
type Measure = Record<InputKind, number>;
type Piece = { kind: InputKind; key: string; tokens: number };
type Parts = ReturnType<typeof inputParts>;

export function textTokens(text: string, json = false) {
  let quarters = 0;
  for (const char of text) {
    if (char.charCodeAt(0) > 127) quarters += 4;
    else if (json && '{}[]:,"\\'.includes(char)) quarters += 2;
    else quarters++;
  }
  return Math.ceil(quarters / 4);
}

function toolCallTokens({ id, name, arguments: args }: ToolCall) {
  return textTokens(JSON.stringify({ id, name, arguments: args }), true);
}

function isJson(text: string) {
  const first = text.trimStart()[0];
  if (first !== "{" && first !== "[") return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function imageSize(block: ImageContent) {
  const png = Buffer.from(block.data, "base64");
  if (
    block.mimeType !== "image/png" ||
    png.length < 24 ||
    png.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a" ||
    png.subarray(12, 16).toString() !== "IHDR"
  ) {
    throw new Error("测量样例需要带尺寸的 PNG");
  }
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  return {
    key: createHash("sha256").update(png).digest("hex"),
    width,
    height,
    bytes: png.length,
    tokens: Math.ceil(width / 32) * Math.ceil(height / 32),
  };
}

const SUMMARY_HEADER = "【早期学习会话摘要】\n";
const OLD_SUMMARY_END = "\n\n新增历史：\n";

export function inputParts(context: Context, compacting: boolean) {
  const pieces: Piece[] = [];
  const images: ReturnType<typeof imageSize>[] = [];
  const toolResults: { name: string; tokens: number }[] = [];
  const add = (kind: InputKind, key: string, tokens: number) => {
    pieces.push({ kind, key, tokens });
    return tokens;
  };
  // 逐行匹配系统提示词，统计阶段切换后仍重复发送的规则。
  for (const line of context.systemPrompt?.split(/(?<=\n)/) ?? []) {
    add("system", line, textTokens(line));
  }
  for (const tool of context.tools ?? []) {
    const json = JSON.stringify(tool);
    add("tools", json, textTokens(json, true));
  }
  const lastUser = context.messages.findLastIndex((message) => message.role === "user");
  for (const [index, message] of context.messages.entries()) {
    const isSummary =
      message.role === "user" &&
      typeof message.content === "string" &&
      message.content.startsWith(SUMMARY_HEADER);
    const kind = isSummary
      ? "summary"
      : message.role === "toolResult"
        ? "toolResults"
        : message.role === "user" && index === lastUser && !compacting
          ? "current"
          : "history";
    const addText = (text: string) => {
      // A3 的滚动整理把旧摘要和待整理原文放在同一条 user 消息。
      if (compacting && text.startsWith("旧摘要：\n")) {
        const split = text.indexOf(OLD_SUMMARY_END);
        if (split >= 0) {
          const previous = text.slice(0, split);
          add("summary", previous, textTokens(previous));
          text = text.slice(split);
        }
      }
      if (!compacting && !context.tools?.length && kind === "current" && !isJson(text)) {
        // 独立判分/复盘的整条消息通常不同，逐行可识别重复发送的材料、题干和选项。
        return text
          .split(/(?<=\n)/)
          .reduce((sum, line) => sum + add(kind, `${message.role}:${line}`, textTokens(line)), 0);
      }
      return add(kind, `${message.role}:${text}`, textTokens(text, isJson(text)));
    };
    let tokens = add(
      kind,
      message.role === "toolResult"
        ? `${message.role}:${message.toolName}:${message.toolCallId}`
        : `${message.role}:${JSON.stringify(message.content)}`,
      message.role === "toolResult"
        ? 4 + textTokens(`${message.toolName}:${message.toolCallId}`)
        : 4,
    );
    if (typeof message.content === "string") tokens += addText(message.content);
    else {
      for (const block of message.content) {
        if (block.type === "text") tokens += addText(block.text);
        if (block.type === "toolCall") {
          tokens += add(kind, JSON.stringify(block), toolCallTokens(block));
        }
        if (block.type === "thinking") {
          tokens += add(kind, block.thinking, textTokens(block.thinking));
        }
        if (block.type === "image") {
          const image = imageSize(block);
          add("images", image.key, image.tokens);
          images.push(image);
        }
      }
    }
    if (message.role === "toolResult") toolResults.push({ name: message.toolName, tokens });
  }
  return { pieces, images, toolResults };
}

export function outputParts(message: AssistantMessage) {
  const output = { text: 0, toolCalls: 0, thinking: 0 };
  for (const block of message.content) {
    if (block.type === "text") output.text += textTokens(block.text, isJson(block.text));
    if (block.type === "toolCall") output.toolCalls += toolCallTokens(block);
    if (block.type === "thinking") output.thinking += textTokens(block.thinking);
  }
  return output;
}

const zeros = (): Measure => ({
  system: 0,
  tools: 0,
  current: 0,
  history: 0,
  toolResults: 0,
  images: 0,
  summary: 0,
});
export const total = (counts: Record<string, number>) =>
  Object.values(counts).reduce((sum, n) => sum + n, 0);

export function countInput({ pieces, images, toolResults }: Parts, seen: Map<string, number>) {
  const input = zeros();
  const repeated = zeros();
  const occurrences = new Map<string, number>();
  for (const { kind, key, tokens } of pieces) {
    // 本轮用户消息下一轮成为历史，仍可匹配。按出现次数计算，避免同一请求内的重复冒充重发。
    const id = `${kind === "current" ? "history" : kind}\0${key}`;
    const count = (occurrences.get(id) ?? 0) + 1;
    occurrences.set(id, count);
    input[kind] += tokens;
    if (count <= (seen.get(id) ?? 0)) repeated[kind] += tokens;
  }
  for (const [key, count] of occurrences) seen.set(key, Math.max(count, seen.get(key) ?? 0));
  return { input, repeated, images, toolResults };
}

export function systemPrefixTokens(left: string, right: string) {
  let i = 0;
  while (i < left.length && i < right.length && left[i] === right[i]) i++;
  return textTokens(right.slice(0, i));
}
