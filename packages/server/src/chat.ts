import type { AssistantMessage, Context, Message } from "@earendil-works/pi-ai";
import { newId } from "@vesper/core";
import { type Database, type MessagePart, messages, type SettingsRepo, sessions } from "@vesper/db";
import type { ChatEvent, ModelService, SlotConfig } from "@vesper/models";
import { and, asc, desc, eq, isNull, max } from "drizzle-orm";

export interface SessionSummary {
  id: string;
  title: string;
  updatedAt: number;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  model?: string | undefined;
  createdAt: number;
}

/** 用第一句话当会话标题：最多 24 个字，不留半截公式。M3 改成让模型起标题。 */
export function sessionTitle(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= 24) return flat;
  let cut = flat.slice(0, 24);
  const dollars = (cut.match(/\$/g) ?? []).length;
  if (dollars % 2 === 1) cut = cut.slice(0, cut.lastIndexOf("$"));
  return `${cut.trimEnd()}…`;
}

const textOf = (parts: MessagePart[]) =>
  parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");

/**
 * M1 的最小会话：存进 sessions / messages 两张表，用主模型槽位流式回复。
 * 阶段、控件、工具这些在 M3 的会话引擎里加。
 */
export class ChatService {
  constructor(
    private readonly database: Database,
    private readonly models: ModelService,
    private readonly settings: SettingsRepo,
  ) {}

  private get db() {
    return this.database.db;
  }

  async listSessions(): Promise<SessionSummary[]> {
    const rows = await this.db
      .select({ id: sessions.id, title: sessions.title, updatedAt: sessions.updatedAt })
      .from(sessions)
      .where(isNull(sessions.parentId))
      .orderBy(desc(sessions.updatedAt))
      .limit(200)
      .all();
    return rows.map((r) => ({ ...r, updatedAt: r.updatedAt.getTime() }));
  }

  async getMessages(sessionId: string): Promise<ChatMessage[]> {
    const rows = await this.db
      .select()
      .from(messages)
      .where(eq(messages.sessionId, sessionId))
      .orderBy(asc(messages.seq))
      .all();
    return rows
      .filter((r) => r.role === "user" || r.role === "assistant")
      .map((r) => ({
        id: r.id,
        role: r.role as "user" | "assistant",
        text: textOf(r.parts),
        model: r.model ?? undefined,
        createdAt: r.createdAt.getTime(),
      }));
  }

  async deleteSession(sessionId: string) {
    await this.db.delete(sessions).where(eq(sessions.id, sessionId));
  }

  /**
   * 发一条消息并流式产出回复。新会话会先通过 onSession 交回会话 id。
   */
  async *send(
    input: { sessionId?: string | undefined; text: string },
    opts: { signal?: AbortSignal; onSession?: (id: string) => void } = {},
  ): AsyncGenerator<ChatEvent> {
    const text = input.text.trim();
    if (!text) {
      yield { type: "error", message: "消息是空的" };
      return;
    }
    const slots = await this.settings.get<SlotConfig>("models.slots", {});
    const ref = slots.main;
    if (!ref || !this.models.getModel(ref)) {
      yield {
        type: "error",
        message: "还没选主模型。去「设置 → 模型」登录或填 API Key，再选一个主模型。",
      };
      return;
    }

    const now = new Date();
    let sessionId = input.sessionId;
    if (sessionId) {
      const exists = await this.db
        .select({ id: sessions.id, archivedFrom: sessions.archivedFrom })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .get();
      if (!exists) {
        yield { type: "error", message: "会话不存在" };
        return;
      }
      if (exists.archivedFrom) {
        yield { type: "error", message: "这是只读的存档会话，不能接着聊" };
        return;
      }
    } else {
      sessionId = newId();
      await this.db.insert(sessions).values({
        id: sessionId,
        title: sessionTitle(text),
        createdAt: now,
        updatedAt: now,
      });
      opts.onSession?.(sessionId);
    }

    const history = await this.history(sessionId);
    await this.append(sessionId, "user", [{ type: "text", text }], now);

    const context: Context = {
      systemPrompt:
        "你是夕星，一个陪考研学生学习的助手。用简体中文回答，数学公式用 $…$ 或 $$…$$ 写成 LaTeX。",
      messages: [...history, { role: "user", content: text, timestamp: now.getTime() }],
    };

    let reply = "";
    let final: AssistantMessage | undefined;
    for await (const ev of this.models.stream(ref, context, {
      ...(opts.signal ? { signal: opts.signal } : {}),
      onMessage: (m) => {
        final = m;
      },
    })) {
      if (ev.type === "text") reply += ev.delta;
      yield ev;
    }

    if (reply || final) {
      const parts: MessagePart[] = [{ type: "text", text: reply }];
      if (final && final.stopReason !== "error")
        parts.push({ type: "provider_message", message: final });
      await this.append(sessionId, "assistant", parts, new Date(), {
        model: `${ref.provider}/${ref.model}`,
        inputTokens: final?.usage.input,
        outputTokens: final?.usage.output,
      });
    }
    await this.db.update(sessions).set({ updatedAt: new Date() }).where(eq(sessions.id, sessionId));
  }

  /** 把已有消息还原成模型上下文。助手消息优先用存下来的原始消息。 */
  private async history(sessionId: string): Promise<Message[]> {
    const rows = await this.db
      .select()
      .from(messages)
      .where(and(eq(messages.sessionId, sessionId)))
      .orderBy(asc(messages.seq))
      .all();
    const out: Message[] = [];
    for (const r of rows) {
      const t = r.createdAt.getTime();
      if (r.role === "user") out.push({ role: "user", content: textOf(r.parts), timestamp: t });
      else if (r.role === "assistant") {
        const raw = r.parts.find((p) => p.type === "provider_message");
        if (raw && raw.type === "provider_message") out.push(raw.message as AssistantMessage);
        // 出错中断、没有原始消息的回复不放回上下文，免得半句话干扰模型
      }
    }
    return out;
  }

  private async append(
    sessionId: string,
    role: "user" | "assistant",
    parts: MessagePart[],
    at: Date,
    extra: {
      model?: string;
      inputTokens?: number | undefined;
      outputTokens?: number | undefined;
    } = {},
  ) {
    const row = await this.db
      .select({ seq: max(messages.seq) })
      .from(messages)
      .where(eq(messages.sessionId, sessionId))
      .get();
    await this.db.insert(messages).values({
      id: newId(),
      sessionId,
      seq: (row?.seq ?? -1) + 1,
      role,
      parts,
      createdAt: at,
      model: extra.model ?? null,
      inputTokens: extra.inputTokens ?? null,
      outputTokens: extra.outputTokens ?? null,
    });
  }
}
