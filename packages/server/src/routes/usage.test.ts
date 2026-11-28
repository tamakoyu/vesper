import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { localDay } from "@vesper/core";
import { migrate, openDatabase } from "@vesper/db";
import { type ChatEvent, FAUX_PROVIDER, MemorySecretStore } from "@vesper/models";
import { afterEach, expect, it, vi } from "vitest";
import { createApp } from "../app.ts";

const headers = { host: "localhost", "x-vesper-token": "usage-test" };
const ref = { provider: FAUX_PROVIDER, model: "faux-echo" };
const database = () => {
  const db = openDatabase(":memory:");
  migrate(db.sqlite);
  return db;
};

async function lastEvent(stream: AsyncIterable<ChatEvent>) {
  let last: ChatEvent | undefined;
  for await (const event of stream) last = event;
  return last;
}

afterEach(() => vi.unstubAllEnvs());

it("用量按本地日、槽位、提供商、模型和用途汇总，会话明细保留上下文信息", async () => {
  const db = database();
  const { fastify } = await createApp({
    database: db,
    secrets: new MemorySecretStore(),
    token: headers["x-vesper-token"],
  });
  try {
    const morning = new Date();
    morning.setHours(0, 0, 0, 0);
    const earlier = new Date(morning);
    earlier.setDate(earlier.getDate() - 8);
    const old = new Date(morning);
    old.setDate(old.getDate() - 30);
    const insert = db.sqlite.prepare(`INSERT INTO model_usage
      (id, at, slot, provider, model, purpose, input_tokens, cached_tokens, cache_write_tokens,
       output_tokens, context_tokens, context_window, session_id, breakdown, ms, stop_reason, ok)
      VALUES (?, ?, ?, 'fake', 'model', ?, ?, ?, ?, ?, ?, 128000, ?, '{"system":12}', 42, 'stop', 1)`);
    insert.run("main", +morning, "main", "session", 10, 30, 5, 7, 45, "s");
    insert.run("second", +morning + 1, "main", "session", 40, 0, 10, 7, 50, "s");
    insert.run("compaction", +morning + 2, "main", "compaction", 20, null, 0, 7, 20, "s");
    insert.run("cheap", +morning, "cheap", "diagnose", 10, 0, 0, 7, 10, null);
    insert.run("earlier", +earlier, "main", "grade", 5, 0, 0, 5, 5, null);
    insert.run("old", +old, "main", "grade", 1, 0, 0, 1, 1, null);
    db.sqlite.exec(`UPDATE model_usage SET reasoning_tokens = 5 WHERE id = 'main';
      UPDATE model_usage SET reasoning_tokens = 0 WHERE id = 'second';`);
    const get = (url: string) => fastify.inject({ url, headers });
    expect(
      (await fastify.inject({ url: "/api/usage", headers: { host: headers.host } })).statusCode,
    ).toBe(401);
    expect((await get("/api/usage?days=0")).statusCode).toBe(400);
    const recent = (await get("/api/usage?days=7")).json();
    expect(recent).toHaveLength(3);
    expect(recent).toContainEqual({
      day: localDay(morning),
      slot: "main",
      provider: "fake",
      model: "model",
      purpose: "session",
      calls: 2,
      inputTokens: 50,
      contextTokens: 95,
      cachedTokens: 30,
      cacheWriteTokens: 15,
      outputTokens: 14,
      reasoningTokens: 5,
      cacheHitRate: 30 / 95,
    });
    expect(recent).toContainEqual(
      expect.objectContaining({
        purpose: "compaction",
        cachedTokens: null,
        reasoningTokens: null,
        cacheHitRate: null,
      }),
    );
    expect((await get("/api/usage")).json()).toHaveLength(4);
    const calls = (await get("/api/usage/session/s")).json();
    expect(calls.map((row: { id: string }) => row.id)).toEqual(["compaction", "second", "main"]);
    expect(calls[2]).toMatchObject({
      at: +morning,
      purpose: "session",
      reasoningTokens: 5,
      contextTokens: 45,
      contextWindow: 128000,
      breakdown: { system: 12 },
      ms: 42,
      stopReason: "stop",
      ok: true,
    });
    expect((await get("/api/usage/session/s?latest=main")).json()).toEqual([calls[1]]);
    expect((await get("/api/usage/session/missing")).json()).toEqual([]);
  } finally {
    await fastify.close();
    db.close();
  }
});

it("默认只落库；开启留档后记录完整请求、错误和图片摘要", async () => {
  const db = database();
  const dir = mkdtempSync(join(tmpdir(), "vesper-usage-"));
  const options = {
    database: db,
    dataDir: dir,
    dev: true,
    secrets: new MemorySecretStore(),
    token: headers["x-vesper-token"],
  };
  const image = Buffer.alloc(24);
  image.write("89504e470d0a1a0a", "hex");
  image.write("IHDR", 12);
  image.writeUInt32BE(64, 16);
  image.writeUInt32BE(96, 20);
  const data = image.toString("base64");
  const ctx = {
    systemPrompt: "合成提示词",
    tools: [
      { name: "fixture", description: "合成工具", parameters: { type: "object", properties: {} } },
    ],
    messages: [
      {
        role: "user" as const,
        timestamp: Date.now(),
        content: [
          { type: "image" as const, data, mimeType: "image/png" },
          { type: "text" as const, text: "合成图片" },
        ],
      },
    ],
  };
  const run = async () => {
    const app = await createApp(options);
    try {
      app.models.scriptFaux([
        fauxAssistantMessage("好"),
        fauxAssistantMessage("", { stopReason: "error", errorMessage: "模拟错误" }),
      ]);
      const opts = { slot: "main", purpose: "session", sessionId: "fixture" } as const;
      expect((await lastEvent(app.models.stream(ref, ctx, opts)))?.type).toBe("done");
      expect((await lastEvent(app.models.stream(ref, ctx, opts)))?.type).toBe("error");
      const result = await app.fastify.inject({ url: "/api/usage/session/fixture", headers });
      return result.json();
    } finally {
      await app.fastify.close();
    }
  };
  try {
    vi.stubEnv("VESPER_TRACE_MODEL", "0");
    expect(await run()).toMatchObject([{ ok: false, stopReason: "error" }, { ok: true }]);
    expect(existsSync(join(dir, "traces"))).toBe(false);
    vi.stubEnv("VESPER_TRACE_MODEL", "1");
    const calls = await run();
    expect(calls).toHaveLength(4);
    const log = readFileSync(
      join(dir, "traces", `${localDay(new Date(calls[0].at))}.jsonl`),
      "utf8",
    );
    expect(log).not.toContain(data);
    const records = log
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({
      purpose: "session",
      sessionId: "fixture",
      ok: true,
      usage: { output: calls[1].outputTokens },
      breakdown: { images: 6 },
      request: {
        system: ctx.systemPrompt,
        tools: ctx.tools,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "image",
                mimeType: "image/png",
                width: 64,
                height: 96,
                bytes: 24,
                sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
              },
              { type: "text", text: "合成图片" },
            ],
          },
        ],
      },
    });
    expect(records[1]).toMatchObject({ ok: false, stopReason: "error" });
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
