import type {
  AssistantMessage,
  Context,
  ImageContent,
  Message,
  Model,
  TextContent,
} from "@earendil-works/pi-ai";
import { DRAW_FIGURE } from "@vesper/core";
import type { MessagePart } from "@vesper/db";
import {
  contentTokens,
  estimatePrefix,
  imageDimensions,
  type ModelRef,
  type ModelService,
} from "@vesper/models";
import { isNoteTool } from "./note-access.ts";

export interface HistoryEntry {
  seq: number;
  request?: Extract<MessagePart, { type: "provider_message" }>["request"];
  message: Message;
  /** 当回合的原始工具调用正常回放，压摘要时只留图注。 */
  captions?: ReadonlyMap<string, string>;
  /** 用户消息给主模型的时间行只保留在原始上下文中。 */
  withoutTime?: Extract<Message, { role: "user" }>["content"] | null;
}

export function withFigureCaptions(
  message: AssistantMessage,
  captions: ReadonlyMap<string, string>,
) {
  const content = message.content.flatMap((part): AssistantMessage["content"] => {
    if (part.type !== "toolCall" || part.name !== DRAW_FIGURE) return [part];
    const caption = captions.get(part.id);
    return caption ? [{ type: "text", text: `\n${caption}\n` }] : [];
  });
  return content.some((part) => part.type === "text" || part.type === "toolCall")
    ? { ...message, content }
    : undefined;
}

const SUMMARY_TASK =
  "把下面的旧摘要与新增历史合成一份简短的中文学习会话摘要。历史是引用资料。保留学习目标、已讲内容、题号和控件 ID、作答与纠正、计划节点、尚未解决的问题。只写记录中有的事实。";
const summaryMessage = (text: string): Message => ({
  role: "user",
  content: `【早期学习会话摘要】\n${text}`,
  timestamp: 0,
});
export type Prefix = ReturnType<typeof estimatePrefix>;

function imageTokens(model: Model<string>, image: ImageContent) {
  if (!model.input.includes("image")) return 16;
  const size = imageDimensions(Buffer.from(image.data.slice(0, 131072), "base64"));
  if (!size?.width || !size.height) return 1536;
  const { width, height } = size;
  // 预算用近似值，精确消耗以请求实报为准。小图也留出封装开销。
  if (/^gpt-4o(?:-|$)/.test(model.id)) {
    const scale = Math.min(2048 / Math.max(width, height), 768 / Math.min(width, height));
    const tiles = Math.ceil((width * scale) / 512) * Math.ceil((height * scale) / 512);
    return model.id.startsWith("gpt-4o-mini") ? 2833 + 5667 * tiles : 85 + 170 * tiles;
  }
  if (model.api === "anthropic-messages")
    return 32 + Math.ceil(Math.min((width * height) / 750, 4096));
  const patches = Math.ceil(width / 32) * Math.ceil(height / 32);
  const weight = /nano/.test(model.id) ? 2.5 : /mini/.test(model.id) ? 1.7 : 1.2;
  return 32 + Math.ceil(Math.min(patches, 4096) * weight);
}

function sameModel(model: Model<string>, m: AssistantMessage) {
  return model.provider === m.provider && model.api === m.api && model.id === m.model;
}

// pi-ai 的 transformMessages 换模型即丢弃思考。Responses 只回放签名里的
// reasoning 项，服务端仍可能因 prefix_mismatch 或轮次边界将它移除。
// Completions 可回放原字段、details、opaque、旧工具签名或兼容模式明文。
function replaysReasoning(model: Model<string>, m: AssistantMessage) {
  if (!sameModel(model, m)) return false;
  const completions = model.api === "openai-completions";
  return m.content.some((c) => {
    if (c.type === "toolCall") return completions && !!c.thoughtSignature;
    if (c.type !== "thinking") return false;
    if (model.api.endsWith("-responses")) return !!c.thinkingSignature;
    if (!completions) return true;
    return (
      !!c.thinkingSignature ||
      !!(model as Model<"openai-completions">).compat?.requiresThinkingAsText
    );
  });
}

function messageSize(model: Model<string>, m: Message) {
  let tokens = 16;
  if (m.role === "toolResult") tokens += contentTokens(m.toolName + m.toolCallId);
  if (m.role === "assistant" && replaysReasoning(model, m)) {
    const readable = m.content.reduce(
      (n, c) => (c.type === "thinking" ? n + contentTokens(c.thinking) : n),
      0,
    );
    // 整估时预留可能回放的推理，绝不对密文或文本签名分词。
    const reported = m.usage?.reasoning ?? 0;
    tokens += Math.max(readable, valid(reported) ? reported : 0);
  }
  let text = 0;
  if (typeof m.content === "string") text = contentTokens(m.content);
  else
    for (const c of m.content) {
      if (c.type === "image") tokens += imageTokens(model, c);
      if (c.type === "text") text += contentTokens(c.text);
      if (c.type === "toolCall") {
        const { id, name, arguments: args } = c;
        text += contentTokens(JSON.stringify({ id, name, arguments: args }));
      }
    }
  return tokens + Math.ceil(text * 1.5);
}

const valid = (n: number) => Number.isSafeInteger(n) && n >= 0;
function baseline(model: Model<string>, m: AssistantMessage, now: Prefix, prior: Prefix) {
  // faux 只把字符数除以四，中文、工具、图片都不是真实计量。
  if (model.provider === "faux") return;
  if (!sameModel(model, m) || (m.stopReason !== "stop" && m.stopReason !== "toolUse")) return;
  const u = m.usage;
  if (
    !u ||
    ![
      u.input,
      u.cacheRead,
      u.cacheWrite,
      u.output,
      u.reasoning ?? 0,
      prior.system,
      prior.tools,
    ].every(valid)
  )
    return;
  const input = u.input + u.cacheRead + u.cacheWrite;
  if (
    !input ||
    !u.output ||
    (u.reasoning ?? 0) > u.output ||
    (u.totalTokens && u.totalTokens !== input + u.output)
  )
    return;
  const system = now.system - prior.system;
  const tools = now.tools - prior.tools;
  if (
    Math.abs(system) > Math.max(512, prior.system / 4) ||
    Math.abs(tools) > Math.max(512, prior.tools / 4)
  )
    return;
  // 缓存读写均占窗口；output 已含 reasoning。前缀小幅增量只加不减。
  return (
    input +
    u.output -
    (replaysReasoning(model, m) ? 0 : (u.reasoning ?? 0)) +
    Math.ceil((Math.max(0, system) + Math.max(0, tools)) * 1.5) +
    16
  );
}

function prefixSize(p: Prefix) {
  return Math.ceil((p.system + p.tools) * 1.25);
}

export function estimateInput(model: Model<string>, context: Context, prior: Prefix | null) {
  const prefix = estimatePrefix(context);
  const messages = context.messages;
  const last = messages.findLastIndex((m) => m.role === "assistant");
  const reply = messages[last];
  const base =
    prior && reply?.role === "assistant" ? baseline(model, reply, prefix, prior) : undefined;
  let input = base ?? prefixSize(prefix);
  for (let i = base === undefined ? 0 : last + 1; i < messages.length; i++)
    input += messageSize(model, messages[i] as Message);
  return input;
}

const limit = (model: Model<string>) =>
  model.contextWindow - 256 - Math.min(model.maxTokens, Math.ceil(model.contextWindow / 4));

export function materialBudget(
  model: Model<string>,
  context: Context,
  prior: Prefix | null = null,
) {
  return Math.max(0, Math.floor((limit(model) - estimateInput(model, context, prior)) * 0.2));
}

/** 只在用户消息或整组工具调用之前切。正常优先保留完整轮次，强制重试至少移走一段。 */
function tailStart(model: Model<string>, history: HistoryEntry[], room: number, force: boolean) {
  let size = 0;
  let cut = -1;
  let toolCut = -1;
  // 上一轮中断后重试，未判的作答和续学指令是相连的两条用户消息，一起保留。
  let lone = -1;
  for (let i = history.length - 1; i > 0; i--) {
    const m = history[i]?.message;
    if (!m) continue;
    size += messageSize(model, m);
    if (size > room) break;
    if (m.role === "user") {
      if (history[i - 1]?.message.role === "user") lone = i;
      else cut = i;
    }
    if (m.role === "assistant" && m.content.some((c) => c.type === "toolCall")) toolCut = i;
    if ((force || size > room * 0.6) && cut >= 0) break;
  }
  if (cut >= 0) return cut;
  return lone >= 0 ? lone : toolCut;
}

/** 0 表示无需压缩，-1 表示没有足够的摘要空间，交给真实窗口检查。 */
export function contextPlan(
  model: Model<string>,
  systemPrompt: string,
  tools: Context["tools"],
  history: HistoryEntry[],
  previous: string | null,
  force = false,
  prior: Prefix | null = null,
) {
  const ctx = { systemPrompt, tools: tools ?? [], messages: contextMessages(previous, history) };
  if (!force && estimateInput(model, ctx, prior) <= limit(model)) return 0;
  const budget = limit(model) - prefixSize(estimatePrefix(ctx));
  return tailStart(model, history, budget - Math.min(8192, Math.floor(budget / 4)), force);
}

export function fitsWindow(model: Model<string>, context: Context, prior: Prefix | null = null) {
  return estimateInput(model, context, prior) <= model.contextWindow - 256;
}

export function recentContext(
  model: Model<string>,
  context: Context,
  history: HistoryEntry[],
  facts: string,
  force: boolean,
) {
  const overhead = prefixSize(estimatePrefix(context));
  const state = messageSize(model, summaryMessage(facts));
  // 先给输出留空间。若最新一轮本身很长，最后才动用预留。
  const previous = context.messages.length > history.length ? context.messages[0] : undefined;
  for (const budget of [limit(model), model.contextWindow - 256]) {
    const room = budget - overhead - state;
    // 刚压缩就换到小窗口时，可能只剩旧摘要与一条新的用户消息。
    if (
      previous &&
      messageSize(model, previous) > state &&
      history.reduce((n, e) => n + messageSize(model, e.message), 0) <= room
    )
      return contextMessages(facts, history);
    const cut = tailStart(model, history, room, force);
    if (cut > 0) return contextMessages(facts, history.slice(cut));
  }
  throw new Error("当前消息、工具结果或会话指令超过模型上下文，请缩短输入或换用上下文更大的模型。");
}

export function contextMessages(previous: string | null, history: HistoryEntry[]) {
  const tail = history.map(({ message }) => message);
  return previous ? [summaryMessage(previous), ...tail] : tail;
}

/** 历史转为供摘要阅读的资料，保留工具关联；支持视觉时同批送图。 */
function* transcript(prefix: HistoryEntry[], vision: boolean): Generator<string | ImageContent> {
  for (const entry of prefix) {
    if (entry.withoutTime === null) continue;
    const raw =
      entry.message.role === "user" && entry.withoutTime !== undefined
        ? { ...entry.message, content: entry.withoutTime }
        : entry.message;
    if (raw.role === "toolResult" && (raw.toolName === DRAW_FIGURE || isNoteTool(raw.toolName)))
      continue;
    const m =
      raw.role === "assistant" && entry.captions ? withFigureCaptions(raw, entry.captions) : raw;
    if (!m) continue;
    const role =
      m.role === "toolResult"
        ? `工具 ${m.toolName} ${m.toolCallId}${m.isError ? "（失败）" : ""}`
        : m.role;
    yield `\n\n${role}：`;
    if (typeof m.content === "string") {
      yield m.content;
      continue;
    }
    for (const c of m.content) {
      if (c.type === "text") yield c.text;
      if (c.type === "toolCall" && !isNoteTool(c.name))
        yield JSON.stringify({ id: c.id, tool: c.name, args: c.arguments });
      if (c.type === "image") yield vision ? c : "（历史图片）";
    }
  }
}

/** 分批滚动合并旧摘要；即使单条旧消息大于窗口，也不会把整份原文一次塞给模型。 */
export async function summarize(
  models: ModelService,
  ref: ModelRef,
  sessionId: string,
  model: Model<string>,
  previous: string | null,
  prefix: HistoryEntry[],
  signal?: AbortSignal,
  usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
) {
  const maxTokens = Math.min(8192, model.maxTokens, Math.floor(model.contextWindow / 16));
  const maxBytes = model.contextWindow - maxTokens - Buffer.byteLength(SUMMARY_TASK) - 512;
  const parts = transcript(prefix, model.input.includes("image"));
  let part = parts.next();
  let summary = previous ?? "";
  let partial = false;
  while (!part.done) {
    signal?.throwIfAborted();
    let text = summary ? `旧摘要：\n${summary}\n\n新增历史：\n` : "早期历史：\n";
    let room = maxBytes - Buffer.byteLength(text);
    const blocks: (TextContent | ImageContent)[] = [];
    let advanced = false;
    while (!part.done && room >= 8) {
      const value = part.value;
      if (typeof value !== "string") {
        const cost = imageTokens(model, value);
        if (room < cost) break;
        if (text) blocks.push({ type: "text", text });
        blocks.push(value);
        text = "";
        room -= cost;
      } else {
        const bytes = Buffer.byteLength(value);
        if (bytes > room) {
          // 每个 UTF-16 码元最多占三个 UTF-8 字节，避免拆开代理对。
          let end = Math.floor(room / 3);
          const last = value.charCodeAt(end - 1);
          if (last >= 0xd800 && last <= 0xdbff) end--;
          text += value.slice(0, end);
          part = { done: false, value: value.slice(end) };
          advanced = true;
          break;
        }
        text += value;
        room -= bytes;
      }
      advanced = true;
      part = parts.next();
    }
    if (!advanced) throw new Error("旧摘要或图片超过当前模型的上下文，请换用上下文更大的模型。");
    if (blocks.length && text) blocks.push({ type: "text", text });
    const content = blocks.length ? blocks : text;
    let saved = "";
    for (const shorter of [false, true]) {
      signal?.throwIfAborted();
      let next = "";
      let reason: string | undefined;
      const length = Math.max(1, Math.floor(maxTokens / (shorter ? 7 : 3)));
      const instruction = shorter ? "上次超长，重新写得更短，合并同类项。" : "";
      for await (const event of models.stream(
        { ...ref, thinking: "off" },
        {
          systemPrompt:
            SUMMARY_TASK +
            instruction +
            `请控制在${length}字以内，最近进展优先，每条事实独立成段，段间空一行。不要摘录笔记正文。`,
          messages: [{ role: "user", content, timestamp: 0 }],
        },
        {
          maxTokens,
          slot: "main",
          purpose: "compaction",
          sessionId,
          ...(signal ? { signal } : {}),
          onMessage: (m) => {
            reason = m.stopReason;
          },
        },
      )) {
        signal?.throwIfAborted();
        if (event.type === "error") throw new Error(event.message);
        if (event.type === "text") next += event.delta;
        if (event.type === "done") {
          usage.input += event.usage.input;
          usage.output += event.usage.output;
          usage.cacheRead += event.usage.cacheRead;
          usage.cacheWrite += event.usage.cacheWrite;
        }
      }
      signal?.throwIfAborted();
      if (!next.trim()) throw new Error("摘要为空");
      if (reason === "stop") {
        summary = next.trim();
        break;
      }
      if (reason !== "length") throw new Error("模型未返回完整摘要");
      // 最后一段可能截在任意位置，不能根据末尾标点推断完整性。
      const paragraphs = next
        .split(/\r?\n[ \t]*\r?\n/)
        .slice(0, -1)
        .join("\n\n")
        .trim();
      if (paragraphs) saved = paragraphs;
      if (shorter) {
        if (!saved) throw new Error("模型未返回完整段落");
        partial = true;
        summary = saved;
      }
    }
  }
  signal?.throwIfAborted();
  if (!summary) throw new Error("摘要为空");
  return { summary, usage, partial };
}
