import type { DatabaseSync } from "node:sqlite";
import type { SessionMark } from "@vesper/agent";
import { newId } from "@vesper/core";
import type { FastifyInstance } from "fastify";

interface MarkBody {
  messageId?: unknown;
  kind?: unknown;
  quote?: unknown;
  occurrence?: unknown;
}

const isKind = (kind: unknown): kind is SessionMark["kind"] => kind === "weak" || kind === "key";

export function sessionMarkRoutes(
  app: FastifyInstance,
  sqlite: DatabaseSync,
  changed: (sessionId: string) => void,
) {
  const editable = "archived_from IS NULL AND parent_id IS NULL";
  const message = sqlite.prepare(
    `SELECT m.id FROM messages m JOIN sessions s ON s.id = m.session_id
     WHERE m.id = ? AND s.id = ? AND m.role = 'assistant' AND ${editable}`,
  );
  const list = sqlite.prepare(
    `SELECT id, message_id AS messageId, kind, quote, occurrence, point_ids AS pointIds, created_at AS createdAt
     FROM session_marks WHERE session_id = ?`,
  );
  // 标「薄弱」时正在学的节点：它的知识点下次先确认（H8）
  const studying = sqlite.prepare(
    `SELECT n.point_ids FROM plan_nodes n JOIN plans p ON p.id = n.plan_id
     WHERE p.session_id = ? AND p.active = 1 AND n.status = 'doing' ORDER BY n.ord LIMIT 1`,
  );
  const insert = sqlite.prepare(
    `INSERT INTO session_marks (id, session_id, message_id, kind, quote, occurrence, point_ids, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const visible = `WHERE id = ? AND session_id IN (SELECT id FROM sessions WHERE ${editable})`;
  const update = sqlite.prepare(
    `UPDATE session_marks SET kind = ? ${visible} RETURNING session_id AS sessionId`,
  );
  const remove = sqlite.prepare(
    `DELETE FROM session_marks ${visible} RETURNING session_id AS sessionId`,
  );

  function saveMark(
    input: Pick<SessionMark, "sessionId" | "messageId" | "kind" | "quote" | "occurrence">,
  ) {
    const { sessionId, messageId, kind, quote, occurrence } = input;
    if (!message.get(messageId, sessionId)) return "只能标注主线会话里的夕星回复";
    const rows = (
      list.all(sessionId) as (Omit<SessionMark, "sessionId" | "pointIds"> & {
        pointIds: string | null;
      })[]
    ).map((row) => ({ ...row, pointIds: JSON.parse(row.pointIds ?? "null") as string[] | null }));
    const compact = quote.replace(/\s/g, "");
    const same = rows.find(
      (row) =>
        row.messageId === messageId &&
        row.occurrence === occurrence &&
        row.quote.replace(/\s/g, "") === compact,
    );
    if (same) {
      update.get(kind, same.id);
      return { ...same, sessionId, kind };
    }
    if (rows.length >= 200) return "一条会话最多保存 200 条标注";
    const id = newId();
    const createdAt = Date.now();
    const points = studying.get(sessionId)?.point_ids;
    const pointIds = JSON.parse(String(points ?? "null")) as string[] | null;
    insert.run(
      id,
      sessionId,
      messageId,
      kind,
      quote,
      occurrence,
      pointIds?.length ? JSON.stringify(pointIds) : null,
      createdAt,
    );
    return { ...input, id, pointIds, createdAt };
  }

  app.post<{ Params: { id: string }; Body: MarkBody }>("/api/sessions/:id/marks", (req, reply) => {
    const sessionId = req.params.id;
    const { messageId, kind, occurrence } = req.body ?? {};
    const rawQuote = req.body?.quote;
    if (typeof messageId !== "string" || !messageId || !isKind(kind))
      return reply.code(400).send({ error: "标注的消息或类型不对" });
    if (typeof rawQuote !== "string" || rawQuote.length > 4000 || !rawQuote.trim())
      return reply.code(400).send({ error: "标注文字须为 1–4000 字" });
    const quote = rawQuote.trim();
    if (typeof occurrence !== "number" || !Number.isSafeInteger(occurrence) || occurrence < 0)
      return reply.code(400).send({ error: "标注的出现次数不对" });

    // 查重、检查上限和写入在一个事务里，两端同时标同一段也只留一条。
    sqlite.exec("BEGIN IMMEDIATE");
    let mark: SessionMark | string;
    try {
      mark = saveMark({ sessionId, messageId, kind, quote, occurrence });
      sqlite.exec("COMMIT");
    } catch (err) {
      sqlite.exec("ROLLBACK");
      throw err;
    }
    if (typeof mark === "string") return reply.code(400).send({ error: mark });
    changed(sessionId);
    return mark;
  });

  app.patch<{ Params: { id: string }; Body: { kind?: unknown } }>(
    "/api/marks/:id",
    (req, reply) => {
      const kind = req.body?.kind;
      if (!isKind(kind)) return reply.code(400).send({ error: "标注类型不对" });
      const row = update.get(kind, req.params.id) as { sessionId: string } | undefined;
      if (!row) return reply.code(404).send({ error: "标注不存在" });
      changed(row.sessionId);
      return { ok: true };
    },
  );

  app.delete<{ Params: { id: string } }>("/api/marks/:id", (req, reply) => {
    const row = remove.get(req.params.id) as { sessionId: string } | undefined;
    if (!row) return reply.code(404).send({ error: "标注不存在" });
    changed(row.sessionId);
    return { ok: true };
  });
}
