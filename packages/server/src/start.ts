import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { migrate, openDatabase } from "@vesper/db";
import type { SecretStore } from "@vesper/models";
import { type AppOptions, createApp } from "./app.ts";
import { recoverTransfer } from "./transfer/recovery.ts";

export interface StartOptions extends Omit<AppOptions, "database"> {
  /** 数据目录：库文件和图片都放这里 */
  dataDir: string;
  /** 0 = 让系统挑一个空闲端口 */
  port?: number;
  /** 是否恢复库里记录的 iPad 局域网监听。 */
  restoreIpad?: boolean;
  secrets: SecretStore;
}

export async function startServer(opts: StartOptions) {
  await recoverTransfer(opts.dataDir, opts.secrets);
  mkdirSync(join(opts.dataDir, "files"), { recursive: true });
  const database = openDatabase(join(opts.dataDir, "vesper.db"));
  try {
    const applied = migrate(database.sqlite);
    const { fastify, ipad } = await createApp({
      ...opts,
      database,
      filesDir: join(opts.dataDir, "files"),
    });
    try {
      await fastify.listen({ port: opts.port ?? 0, host: "127.0.0.1" });
      if (opts.restoreIpad !== false) await ipad.restore();
    } catch (err) {
      await fastify.close();
      throw err;
    }
    const addr = fastify.server.address();
    const port = typeof addr === "object" && addr ? addr.port : (opts.port ?? 0);
    return {
      port,
      applied,
      async close() {
        try {
          await fastify.close();
        } finally {
          database.close();
        }
      },
    };
  } catch (err) {
    database.close();
    throw err;
  }
}
