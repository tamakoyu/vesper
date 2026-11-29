import { eq } from "drizzle-orm";
import type { Db } from "./client.ts";
import { settings } from "./schema.ts";

export const TYPO_SETTING = "bank.typos";
export const STUDY_SETUP_KEY = "study.setup";

/** 键值设置的读写。值是任意 JSON。密钥不要放这里，放钥匙串。 */
export class SettingsRepo {
  constructor(private readonly db: Db) {}

  async get<T>(key: string): Promise<T | undefined>;
  async get<T>(key: string, fallback: T): Promise<T>;
  async get<T>(key: string, fallback?: T): Promise<T | undefined> {
    const row = await this.db.select().from(settings).where(eq(settings.key, key)).get();
    return row ? (row.value as T) : fallback;
  }

  async set(key: string, value: unknown): Promise<void> {
    await this.upsert(key, value);
  }

  /** 构建写入语句，也可以放进调用方的批量事务。 */
  upsert(key: string, value: unknown) {
    const now = new Date();
    return this.db
      .insert(settings)
      .values({ key, value, updatedAt: now })
      .onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: now } });
  }

  async delete(key: string): Promise<void> {
    await this.db.delete(settings).where(eq(settings.key, key));
  }

  async all(): Promise<Record<string, unknown>> {
    const rows = await this.db.select().from(settings).all();
    return Object.fromEntries(rows.map((r) => [r.key, r.value]));
  }
}
