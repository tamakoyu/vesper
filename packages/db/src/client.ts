/**
 * 打开数据库。用 Node 自带的 node:sqlite（Electron 45 里的 Node 24 已带），不需要原生模块。
 * Drizzle 没有 node:sqlite 的官方适配，这里用 sqlite-proxy 接上。
 */
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { type AsyncRemoteCallback, drizzle } from "drizzle-orm/sqlite-proxy";
import { MIGRATIONS } from "./migrations.gen.ts";
import * as schema from "./schema.ts";

export type Db = ReturnType<typeof createDrizzle>;

export interface Database {
  /** 底层连接，给迁移、全文检索这类 Drizzle 管不到的地方用 */
  sqlite: DatabaseSync;
  db: Db;
  close(): void;
}

/** 同步事务中复用 Drizzle 构造的写入，避免 await 让另一个请求插进来。 */
export function runSync(
  sqlite: DatabaseSync,
  query: { toSQL(): { sql: string; params: unknown[] } },
) {
  const { sql, params } = query.toSQL();
  return sqlite.prepare(sql).run(...(params as SQLInputValue[]));
}

function createDrizzle(sqlite: DatabaseSync) {
  const execute = (sql: string, params: unknown[], method: Parameters<AsyncRemoteCallback>[2]) => {
    const stmt = sqlite.prepare(sql);
    const args = params as SQLInputValue[];
    if (method === "run") {
      stmt.run(...args);
      return { rows: [] };
    }
    stmt.setReturnArrays(true);
    if (method === "get") {
      const row = stmt.get(...args) as unknown[] | undefined;
      // sqlite-proxy 约定：get 返回单行；没有结果时返回空，Drizzle 会给出 undefined
      return { rows: (row ?? undefined) as unknown as unknown[] };
    }
    return { rows: stmt.all(...args) as unknown as unknown[] };
  };
  return drizzle(
    async (sql, params, method) => execute(sql, params, method),
    async (batch) => {
      sqlite.exec("BEGIN");
      try {
        const results = batch.map(({ sql, params, method }) => {
          const { rows } = execute(sql, params, method);
          return { rows: method === "get" ? (rows === undefined ? [] : [rows]) : rows };
        });
        sqlite.exec("COMMIT");
        return results;
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
    },
    { schema },
  );
}

/** path 传 ":memory:" 得到内存库（测试用）。 */
export function openDatabase(path: string): Database {
  const sqlite = new DatabaseSync(path);
  sqlite.exec("PRAGMA foreign_keys = ON");
  sqlite.exec("PRAGMA busy_timeout = 5000");
  if (path !== ":memory:") sqlite.exec("PRAGMA journal_mode = WAL");
  return { sqlite, db: createDrizzle(sqlite), close: () => sqlite.close() };
}

/**
 * 执行还没执行过的迁移，返回这次执行了哪些。每个迁移在一个事务里，失败就整个回滚。
 */
export function migrate(sqlite: DatabaseSync): string[] {
  sqlite.exec(
    "CREATE TABLE IF NOT EXISTS _migrations (tag TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)",
  );
  const done = new Set(
    (sqlite.prepare("SELECT tag FROM _migrations").all() as { tag: string }[]).map((r) => r.tag),
  );
  const applied: string[] = [];
  for (const m of MIGRATIONS) {
    if (done.has(m.tag)) continue;
    sqlite.exec("BEGIN");
    try {
      for (const statement of m.statements) {
        try {
          sqlite.exec(statement);
        } catch (error) {
          if (m.tag !== "0001_notes_fts" || !String(error).includes("no such tokenizer: trigram"))
            throw error;
          sqlite.exec(statement.replace("tokenize = 'trigram'", "tokenize = 'unicode61'"));
        }
      }
      sqlite
        .prepare("INSERT INTO _migrations (tag, applied_at) VALUES (?, ?)")
        .run(m.tag, Date.now());
      sqlite.exec("COMMIT");
    } catch (err) {
      sqlite.exec("ROLLBACK");
      throw new Error(`迁移 ${m.tag} 失败：${(err as Error).message}`, { cause: err });
    }
    applied.push(m.tag);
  }
  return applied;
}
