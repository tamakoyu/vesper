import { type Database, DELETED_SESSION, type MessagePart, messages, sessions } from "@vesper/db";
import { and, asc, desc, eq, isNull, ne, or } from "drizzle-orm";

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
      .where(
        and(
          isNull(sessions.parentId),
          or(isNull(sessions.archivedFrom), ne(sessions.archivedFrom, DELETED_SESSION)),
        ),
      )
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

  renameSession(sessionId: string, title: string): boolean {
    return (
      this.database.sqlite
        .prepare(`UPDATE sessions SET title = ? WHERE id = ?
      AND archived_from IS NOT ?`)
        .run(title, sessionId, DELETED_SESSION).changes > 0
    );
  }

  /** 清除会话和支线的聊天内容。保留会话 ID，让作答与结算仍能对上。 */
  deleteSession(sessionId: string, busy: Iterable<string>) {
    const sqlite = this.database.sqlite;
    sqlite.exec("BEGIN IMMEDIATE");
    try {
      const ids = sqlite
        .prepare(`WITH RECURSIVE tree(id) AS (
        SELECT id FROM sessions WHERE id = ?
        UNION
        SELECT s.id FROM sessions s JOIN tree t ON s.parent_id = t.id
      ) SELECT id FROM tree`)
        .all(sessionId) as { id: string }[];
      const targets = new Set(ids.map(({ id }) => id));
      for (const id of busy) {
        if (targets.has(id)) throw new Error("会话正在处理消息，请停止回复或等它完成后再删除");
      }
      const jsonIds = JSON.stringify([...targets]);
      for (const table of ["widgets", "messages", "plans", "session_phases"]) {
        sqlite
          .prepare(`DELETE FROM ${table} WHERE session_id IN (SELECT value FROM json_each(?))`)
          .run(jsonIds);
      }
      sqlite
        .prepare(`UPDATE sessions SET title = '', phase = NULL, pinned = 0, summary = NULL,
        summary_up_to = NULL, branch_quote = NULL, branch_from_message_id = NULL, merged_at = NULL,
        archived_from = ? WHERE id IN (SELECT value FROM json_each(?))`)
        .run(DELETED_SESSION, jsonIds);
      sqlite.exec("COMMIT");
    } catch (err) {
      sqlite.exec("ROLLBACK");
      throw err;
    }
  }
}
