import { type Database, type MessagePart, messages, sessions } from "@vesper/db";
import { asc, desc, eq, isNull } from "drizzle-orm";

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

export { sessionTitle } from "@vesper/agent";

const textOf = (parts: MessagePart[]) =>
  parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");

/**
 * 会话列表和消息的读取、删除。发消息、作答、纠正在 @vesper/agent 的会话引擎（SessionEngine）里。
 */
export class ChatService {
  constructor(private readonly database: Database) {}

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

  /** 删会话连同从它开出去的支线 */
  async deleteSession(sessionId: string) {
    await this.db.delete(sessions).where(eq(sessions.parentId, sessionId));
    await this.db.delete(sessions).where(eq(sessions.id, sessionId));
  }
}
