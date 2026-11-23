/**
 * LearnHarness 的会话（data/chats/*.json，pi-ai 的消息格式）→ 夕星的只读存档会话。
 * 消息拆成块（文字 / 思考 / 工具调用 / 工具结果 / 图片），图片从 base64 落成文件；
 * 题目控件（quiz、ask_user_question）转成静态的 widgets（status = expired）；计划图（tree）转成 plans。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { MessagePart } from "@vesper/db";

interface PiContent {
  type: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  arguments?: unknown;
  data?: string;
  mimeType?: string;
}
interface PiMessage {
  id?: string;
  role: "user" | "assistant" | "toolResult" | "custom";
  content: string | PiContent[];
  timestamp?: number;
  provider?: string;
  model?: string;
  usage?: { input?: number; output?: number };
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  customType?: string;
  display?: boolean;
  details?: unknown;
}
export interface LhChat {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messages: PiMessage[];
  tree?: {
    nodes?: { id: string; title: string; status?: string }[];
    edges?: { from: string; to: string }[];
  };
}

export function readChats(chatsDir: string): LhChat[] {
  if (!existsSync(chatsDir)) return [];
  return readdirSync(chatsDir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(chatsDir, f), "utf8")) as LhChat);
}

export interface ConvertedMessage {
  id: string;
  seq: number;
  role: "user" | "assistant" | "tool" | "system";
  parts: MessagePart[];
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  createdAt: number;
}
export interface ConvertedWidget {
  id: string;
  messageId: string;
  kind: "choice" | "confirm";
  payload: unknown;
  state: unknown;
  createdAt: number;
}

const EXT: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
};

/** 把一个会话的消息转成块；图片写到 filesDir/sessions/<会话 id>/ 下，返回相对 filesDir 的路径。 */
export function convertChat(chat: LhChat, filesDir: string | null) {
  const saveImage = (data: string, mime: string): string => {
    const buf = Buffer.from(data, "base64");
    const name = `${createHash("sha1").update(buf).digest("hex")}.${EXT[mime] ?? "bin"}`;
    const rel = `sessions/${chat.id}/${name}`;
    if (filesDir) {
      const abs = join(filesDir, rel);
      if (!existsSync(abs)) {
        mkdirSync(join(filesDir, "sessions", chat.id), { recursive: true });
        writeFileSync(abs, buf);
      }
    }
    return rel;
  };
  const textOf = (content: PiMessage["content"]) =>
    typeof content === "string"
      ? content
      : content
          .filter((c) => c.type === "text")
          .map((c) => c.text ?? "")
          .join("\n");

  const messages: ConvertedMessage[] = [];
  const widgets: ConvertedWidget[] = [];
  const widgetCalls = new Map<string, ConvertedWidget>(); // toolCallId → widget
  let last = Date.parse(chat.createdAt) || 0;
  chat.messages.forEach((m, seq) => {
    const id = `${chat.id}#${seq}`;
    const at = m.timestamp ?? last;
    last = at;
    const parts: MessagePart[] = [];
    let role: ConvertedMessage["role"];
    if (m.role === "user" || m.role === "assistant") {
      role = m.role;
      const content =
        typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content;
      for (const c of content) {
        if (c.type === "text" && c.text) parts.push({ type: "text", text: c.text });
        else if (c.type === "thinking" && c.thinking)
          parts.push({ type: "reasoning", text: c.thinking });
        else if (c.type === "image" && c.data)
          parts.push({
            type: "image",
            path: saveImage(c.data, c.mimeType ?? ""),
            mime: c.mimeType ?? "",
          });
        else if (c.type === "toolCall") {
          parts.push({
            type: "tool_call",
            id: c.id ?? "",
            name: c.name ?? "",
            input: c.arguments ?? {},
          });
          if (c.name === "quiz" || c.name === "ask_user_question") {
            const w: ConvertedWidget = {
              id: `${chat.id}:${c.id}`,
              messageId: id,
              kind: c.name === "quiz" ? "choice" : "confirm",
              payload: c.arguments ?? {},
              state: null,
              createdAt: at,
            };
            widgets.push(w);
            widgetCalls.set(c.id ?? "", w);
            parts.push({ type: "widget", widgetId: w.id });
          }
        }
      }
    } else if (m.role === "toolResult") {
      role = "tool";
      const content =
        typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content;
      parts.push({
        type: "tool_result",
        id: m.toolCallId ?? "",
        output: textOf(content),
        ...(m.isError ? { isError: true } : {}),
      });
      for (const c of content)
        if (c.type === "image" && c.data)
          parts.push({
            type: "image",
            path: saveImage(c.data, c.mimeType ?? ""),
            mime: c.mimeType ?? "",
          });
      const w = widgetCalls.get(m.toolCallId ?? "");
      if (w) w.state = { output: textOf(content), details: m.details ?? null };
    } else {
      // 宿主插进来的提示（探底交接、计划块、支线追问记录……）：文字照留，原始信息放在 provider_message 里
      role = "system";
      const text = textOf(m.content);
      if (text) parts.push({ type: "text", text });
      parts.push({
        type: "provider_message",
        message: {
          customType: m.customType,
          display: m.display ?? false,
          details: m.details ?? null,
        },
      });
    }
    messages.push({
      id,
      seq,
      role,
      parts,
      model: m.role === "assistant" && m.model ? `${m.provider ?? ""}:${m.model}` : null,
      inputTokens: m.usage?.input ?? null,
      outputTokens: m.usage?.output ?? null,
      createdAt: at,
    });
  });
  return { messages, widgets };
}

/** 计划图：tree.nodes / edges → plan_nodes / plan_edges。 */
export function convertTree(chat: LhChat) {
  const nodes = chat.tree?.nodes ?? [];
  if (!nodes.length) return null;
  const statusOf = (s: string | undefined) =>
    s === "done" || s === "completed"
      ? "done"
      : s === "current" || s === "active"
        ? "doing"
        : "todo";
  return {
    nodes: nodes.map((n, ord) => ({
      id: `${chat.id}:${n.id}`,
      label: n.title.replace(/<br\s*\/?>/g, "\n"),
      status: statusOf(n.status) as "todo" | "doing" | "done",
      ord,
    })),
    edges: (chat.tree?.edges ?? []).map((e) => ({
      fromId: `${chat.id}:${e.from}`,
      toId: `${chat.id}:${e.to}`,
    })),
  };
}
