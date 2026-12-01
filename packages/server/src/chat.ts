import { figureCaption } from "@vesper/core";
import { type Database, DELETED_SESSION, type MessagePart, messages, sessions } from "@vesper/db";
import { and, asc, desc, eq, isNull, ne, or } from "drizzle-orm";

export interface SessionSummary {
  id: string;
  title: string;
  updatedAt: number;
  /** 这个会话一共学了多久（计时器） */
  studySeconds: number;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  model?: string | undefined;
  createdAt: number;
}

/** 一次会话（连同支线）留下的学习记录：删除时可以一起回退 */
export interface SessionFootprint {
  /** 作答记录条数（计入拾星） */
  answers: number;
  /** 回退后会移出错题本的错题（只在这次会话里错过的） */
  mistakes: number;
  /** 结算次数 */
  settlements: number;
  /** 记下「讲过 / 练过」的知识点条数 */
  taught: number;
}

export { sessionTitle } from "@vesper/agent";

const textOf = (parts: MessagePart[]) =>
  parts
    .flatMap((p) => {
      if (p.type === "text") return [p.text];
      if (p.type === "figure") return [`\n${figureCaption(p.caption)}\n`];
      return [];
    })
    .join("");

/**
 * 会话列表和消息的读取、删除。发消息、作答、纠正在 @vesper/agent 的会话引擎（SessionEngine）里。
 */
export class ChatService {
  constructor(private readonly database: Database) {}

  private get db() {
    return this.database.db;
  }

  async listSessions(): Promise<SessionSummary[]> {
    const spent = new Map(
      this.database.sqlite
        .prepare("SELECT session_id, sum(seconds) AS s FROM study_time GROUP BY session_id")
        .all()
        .map((r) => [String(r.session_id), Number(r.s)]),
    );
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
    return rows.map((r) => ({
      ...r,
      updatedAt: r.updatedAt.getTime(),
      studySeconds: spent.get(r.id) ?? 0,
    }));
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

  /** 会话和它的全部支线 */
  private tree(sessionId: string): string[] {
    return (
      this.database.sqlite
        .prepare(`WITH RECURSIVE tree(id) AS (
        SELECT id FROM sessions WHERE id = ? AND (archived_from IS NULL OR archived_from != ?)
        UNION
        SELECT s.id FROM sessions s JOIN tree t ON s.parent_id = t.id
      ) SELECT id FROM tree`)
        .all(sessionId, DELETED_SESSION) as { id: string }[]
    ).map(({ id }) => id);
  }

  /**
   * 这次会话的错题本记录：第一次答错就在这次会话里的错题。
   * 别处（其他会话、快练、错题重做……）也答错过的保留，改指别处最早那次；没有别处的，回退时移出错题本。
   */
  private sessionMistakes(jsonIds: string) {
    return this.database.sqlite
      .prepare(`SELECT m.id, (
        SELECT e.id FROM answer_events e
        WHERE e.question_id = m.question_id AND e.result IN ('wrong','careless')
          AND (e.session_id IS NULL OR e.session_id NOT IN (SELECT value FROM json_each(?1)))
        ORDER BY e.at LIMIT 1) AS other
      FROM mistakes m JOIN answer_events f ON f.id = m.first_event_id
      WHERE f.session_id IN (SELECT value FROM json_each(?1))`)
      .all(jsonIds) as { id: string; other: string | null }[];
  }

  /** 删除前给学生看：这次会话（连同支线）记了多少作答、错题、结算、讲过的知识点。 */
  footprint(sessionId: string): SessionFootprint | null {
    const ids = this.tree(sessionId);
    if (!ids.length) return null;
    const jsonIds = JSON.stringify(ids);
    const count = (table: string) =>
      Number(
        (
          this.database.sqlite
            .prepare(
              `SELECT count(*) AS n FROM ${table} WHERE session_id IN (SELECT value FROM json_each(?))`,
            )
            .get(jsonIds) as { n: number }
        ).n,
      );
    return {
      answers: count("answer_events"),
      mistakes: this.sessionMistakes(jsonIds).filter((m) => !m.other).length,
      settlements: count("settlements"),
      taught: count("coverage"),
    };
  }

  /**
   * 清除会话和支线的聊天内容。保留会话 ID，让作答与结算仍能对上。
   * rollback 时连学习记录一起回退：作答记录、结算、讲过的知识点删掉，拾星按剩下的重算；
   * 只在这次会话里错过的题移出错题本（别处也错过的留着）。
   */
  deleteSession(sessionId: string, busy: Iterable<string>, opts: { rollback?: boolean } = {}) {
    const sqlite = this.database.sqlite;
    sqlite.exec("BEGIN IMMEDIATE");
    try {
      const targets = new Set(this.tree(sessionId));
      for (const id of busy) {
        if (targets.has(id)) throw new Error("会话正在处理消息，请停止回复或等它完成后再删除");
      }
      const jsonIds = JSON.stringify([...targets]);
      for (const table of ["session_marks", "widgets", "messages", "plans", "session_phases"]) {
        sqlite
          .prepare(`DELETE FROM ${table} WHERE session_id IN (SELECT value FROM json_each(?))`)
          .run(jsonIds);
      }
      sqlite
        .prepare(`UPDATE sessions SET title = '', phase = NULL, pinned = 0, summary = NULL,
        summary_up_to = NULL, branch_quote = NULL, branch_from_message_id = NULL, merged_at = NULL, setup = NULL, timer = NULL,
        archived_from = ? WHERE id IN (SELECT value FROM json_each(?))`)
        .run(DELETED_SESSION, jsonIds);
      if (opts.rollback) this.rollback(jsonIds);
      sqlite.exec("COMMIT");
    } catch (err) {
      sqlite.exec("ROLLBACK");
      throw err;
    }
  }

  /** 回退会话留下的学习记录（在 deleteSession 的事务里调用；控件已经先删了） */
  private rollback(jsonIds: string) {
    const sqlite = this.database.sqlite;
    const run = (sql: string, ...args: (string | null)[]) => sqlite.prepare(sql).run(...args);
    for (const m of this.sessionMistakes(jsonIds)) {
      if (m.other) {
        run("UPDATE mistakes SET first_event_id = ? WHERE id = ?", m.other, m.id);
        continue;
      }
      // 后来在错题本里重做过的作答是学生真做的，留着，只是不再挂在这道错题上；复习记录随错题删掉
      run("UPDATE answer_events SET mistake_id = NULL WHERE mistake_id = ?", m.id);
      run("DELETE FROM mistakes WHERE id = ?", m.id);
    }
    const inSession = "session_id IN (SELECT value FROM json_each(?))";
    run(
      `UPDATE mistake_reviews SET event_id = NULL
       WHERE event_id IN (SELECT id FROM answer_events WHERE ${inSession})`,
      jsonIds,
    );
    for (const table of [
      "answer_events",
      "settlements",
      "coverage",
      "imported_grading_reports",
      "study_time",
    ])
      run(`DELETE FROM ${table} WHERE ${inSession}`, jsonIds);
  }
}
