import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { localDay, newId } from "@vesper/core";
import { type Database, modelUsage } from "@vesper/db";
import type { ModelTraceRecord, ModelUsageRecord } from "@vesper/models";

export async function writeModelUsage(database: Database, record: ModelUsageRecord) {
  const { at, usage, slot, provider, model, purpose, sessionId, jobId } = record;
  await database.db.insert(modelUsage).values({
    id: newId(at),
    at: new Date(at),
    slot,
    provider,
    model,
    purpose,
    sessionId,
    jobId,
    inputTokens: usage?.input ?? 0,
    outputTokens: usage?.output ?? 0,
    cachedTokens: record.cachedTokens,
    cacheWriteTokens: record.cacheWriteTokens,
    reasoningTokens: record.reasoningTokens,
    contextTokens: record.contextTokens,
    contextWindow: record.contextWindow,
    breakdown: record.breakdown,
    ms: record.ms,
    stopReason: record.stopReason,
    ok: record.ok,
  });
}

export function appendModelTrace(dataDir: string, record: ModelTraceRecord) {
  const dir = join(dataDir, "traces");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  appendFileSync(
    join(dir, `${localDay(new Date(record.at))}.jsonl`),
    `${JSON.stringify(record)}\n`,
    {
      mode: 0o600,
    },
  );
}
