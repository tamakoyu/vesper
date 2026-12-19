import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { SessionEngine } from "@vesper/agent";
import { migrate, openDatabase, SettingsRepo } from "@vesper/db";
import { MemorySecretStore } from "@vesper/models";
import { expect, it, vi } from "vitest";
import { SessionModels } from "./session-models.ts";

it("受限设备开场和伪造调用都不取笔记库配置、不送路径与摘录", async () => {
  const database = openDatabase(":memory:");
  const vault = mkdtempSync(join(tmpdir(), "vesper-lan-"));
  try {
    migrate(database.sqlite);
    writeFileSync(join(vault, "行列式私有.md"), "# 行列式\n仅桌面可读");
    const settings = new SettingsRepo(database.db);
    await settings.set("notes.vaultPath", vault);
    await settings.set("models.slots", { main: { provider: "faux", model: "faux-echo" } });
    const models = new SessionModels({
      secrets: new MemorySecretStore(),
      withFaux: { tokensPerSecond: 0 },
    });
    const engine = new SessionEngine({ database, settings, models });
    const get = vi.spyOn(SettingsRepo.prototype, "get");
    const requests: string[] = [];
    models.scriptFaux([
      (ctx) => {
        requests.push(JSON.stringify([ctx.messages, getCurrentTools(ctx.messages)]));
        return fauxAssistantMessage([fauxToolCall("notes_read", { path: "行列式私有.md" })], {
          stopReason: "toolUse",
        });
      },
      (ctx) => {
        requests.push(JSON.stringify(ctx.messages));
        return fauxAssistantMessage("按考纲讲。");
      },
    ]);
    await models.withoutNotes(async () => {
      const events = [];
      for await (const e of engine.send({
        text: "学行列式，可以用笔记",
        subject: "数学",
        setup: { version: 2, mode: "learn" },
        supportsArrangement: true,
      }))
        events.push(e);
      expect(events.at(-1)?.type).toBe("done");
    });
    expect(requests).toHaveLength(2);
    expect(requests.join("")).not.toMatch(/行列式私有|仅桌面可读|notes_read/);
    expect(get.mock.calls.map((a) => a[0])).not.toContain("notes.vaultPath");
  } finally {
    vi.restoreAllMocks();
    database.close();
    rmSync(vault, { recursive: true, force: true });
  }
});
