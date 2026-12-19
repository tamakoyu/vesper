import type {
  AssistantMessage,
  Context,
  ImageContent,
  Message,
  Model,
  TextContent,
} from "@earendil-works/pi-ai";
import { DRAW_FIGURE } from "@vesper/core";
import type { ModelRef, ModelService } from "@vesper/models";

export interface HistoryEntry {
  seq: number;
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
const IMAGE_TOKENS = 4096;

function textTokens(text: string) {
  // 英文按约三个字符一个 token，汉字与数学符号用额外的 UTF-8 字节估算。
  return Math.ceil(text.length / 3 + (Buffer.byteLength(text) - text.length) * 0.75);
}
function messageSize(m: Message) {
  let images = 0;
  const body = JSON.stringify(m.content, (_key, value) => {
    if (value?.type !== "image") return value;
    images++;
    return "[图片]";
  });
  return 16 + textTokens(body) + images * IMAGE_TOKENS;
}

function contextBudget(model: Model<string>, systemPrompt: string, tools: Context["tools"]) {
  const reserve = Math.min(model.maxTokens, Math.ceil(model.contextWindow / 4));
  return (
    model.contextWindow -
    reserve -
    256 -
    textTokens(systemPrompt) -
    textTokens(JSON.stringify(tools ?? []))
  );
}

export function materialBudget(model: Model<string>, context: Context) {
  const remaining =
    contextBudget(model, context.systemPrompt ?? "", context.tools) -
    context.messages.reduce((sum, m) => sum + messageSize(m), 0);
  return Math.max(0, Math.floor(remaining * 0.2));
}

/** 返回需要折入摘要的历史前缀长度；工具调用和整组结果始终一起保留。 */
export function contextPlan(
  model: Model<string>,
  systemPrompt: string,
  tools: Context["tools"],
  history: HistoryEntry[],
  previous: string | null,
  force = false,
) {
  const budget = contextBudget(model, systemPrompt, tools);
  const sizes = history.map(({ message }) => messageSize(message));
  const summarySize = previous ? messageSize(summaryMessage(previous)) : 0;
  if (!force && sizes.reduce((sum, n) => sum + n, summarySize) <= budget) return 0;
  const room = budget - Math.min(8192, Math.floor(budget / 4));
  let size = 0;
  let cut = -1;
  let toolCut = -1;
  for (let i = history.length - 1; i > 0; i--) {
    size += sizes[i] ?? 0;
    if (size > room) break;
    const m = history[i]?.message;
    if (m?.role === "user") cut = i;
    if (m?.role === "assistant" && m.content.some((c) => c.type === "toolCall")) toolCut = i;
    if ((force || size > room * 0.6) && cut >= 0) break;
  }
  if (cut < 0) cut = toolCut;
  if (cut < 0)
    throw new Error(
      "当前消息、工具结果或会话指令超过模型上下文，请缩短输入或换用上下文更大的模型。",
    );
  return cut;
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
    if (raw.role === "toolResult" && raw.toolName === DRAW_FIGURE) continue;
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
      if (c.type === "toolCall")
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
) {
  const maxTokens = Math.min(1024, model.maxTokens, Math.floor(model.contextWindow / 8));
  const maxBytes = model.contextWindow - maxTokens - Buffer.byteLength(SUMMARY_TASK) - 512;
  const parts = transcript(prefix, model.input.includes("image"));
  let part = parts.next();
  let summary = previous ?? "";
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  while (!part.done) {
    signal?.throwIfAborted();
    let text = summary ? `旧摘要：\n${summary}\n\n新增历史：\n` : "早期历史：\n";
    let room = maxBytes - Buffer.byteLength(text);
    const blocks: (TextContent | ImageContent)[] = [];
    let advanced = false;
    while (!part.done && room >= 8) {
      const value = part.value;
      if (typeof value !== "string") {
        if (room < IMAGE_TOKENS) break;
        if (text) blocks.push({ type: "text", text });
        blocks.push(value);
        text = "";
        room -= IMAGE_TOKENS;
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
    let next = "";
    let complete = false;
    for await (const event of models.stream(
      { ...ref, thinking: "off" },
      {
        systemPrompt: SUMMARY_TASK,
        messages: [{ role: "user", content, timestamp: 0 }],
      },
      {
        maxTokens,
        slot: "main",
        purpose: "compaction",
        sessionId,
        ...(signal ? { signal } : {}),
        onMessage: (m) => {
          complete = m.stopReason === "stop";
        },
      },
    )) {
      if (event.type === "error") throw new Error(event.message);
      if (event.type === "text") next += event.delta;
      if (event.type === "done") {
        usage.input += event.usage.input;
        usage.output += event.usage.output;
        usage.cacheRead += event.usage.cacheRead;
        usage.cacheWrite += event.usage.cacheWrite;
      }
    }
    if (!complete || !next.trim()) throw new Error("模型未返回完整摘要");
    summary = next.trim();
  }
  signal?.throwIfAborted();
  return { summary, usage };
}
