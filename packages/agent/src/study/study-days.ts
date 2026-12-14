import type { DatabaseSync } from "node:sqlite";
import { localDay } from "@vesper/core";

export const midnight = (day: string) => new Date(`${day}T00:00:00`).getTime();

export function dayOffset(day: string, offset: number) {
  const date = new Date(midnight(day));
  date.setDate(date.getDate() + offset);
  return localDay(date);
}

export const dayDistance = (from: string, to: string) =>
  (Date.parse(to) - Date.parse(from)) / 86400000;

export function monday(now: Date) {
  return dayOffset(localDay(now), -((now.getDay() + 6) % 7));
}

/** 只包同步写入，模型请求必须先结束。组卷可嵌套在停表或周测事务中。 */
export function atomic<T>(sqlite: DatabaseSync, write: () => T): T {
  const nested = sqlite.isTransaction;
  sqlite.exec(nested ? "SAVEPOINT practice_write" : "BEGIN IMMEDIATE");
  try {
    const result = write();
    sqlite.exec(nested ? "RELEASE practice_write" : "COMMIT");
    return result;
  } catch (error) {
    sqlite.exec(nested ? "ROLLBACK TO practice_write; RELEASE practice_write" : "ROLLBACK");
    throw error;
  }
}
