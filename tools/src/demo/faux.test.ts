import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate, openDatabase, SettingsRepo } from "@vesper/db";
import { FAUX_PROVIDER, MemorySecretStore, ModelService } from "@vesper/models";
import { createApp } from "@vesper/server";
import { expect, it } from "vitest";
import { demoFauxReply } from "./faux.ts";

const main = { provider: FAUX_PROVIDER, model: "faux-echo" };

it("假模型通过纠错接口修改选中的公式和选项正文", async () => {
  const root = mkdtempSync(join(tmpdir(), "vesper-demo-faux-test-"));
  const database = openDatabase(":memory:");
  try {
    migrate(database.sqlite);
    const stem = "先比较 $x=1$，再比较 $x=1$。";
    const options = [{ key: "A", text: "选项文字" }];
    database.sqlite
      .prepare(
        "INSERT INTO questions(id,subject,source,type,stem,options) VALUES ('q','数学','合成','单选',?,?)",
      )
      .run(stem, JSON.stringify(options));
    await new SettingsRepo(database.db).set("models.slots", { main });
    const app = await createApp({
      database,
      dataDir: root,
      dev: true,
      fauxReply: demoFauxReply,
      secrets: new MemorySecretStore(),
      token: "demo-test",
    });
    try {
      const edit = (field: string, baseline: string, selected: string, start: number) =>
        app.fastify.inject({
          method: "POST",
          url: "/api/questions/q/ai-fix",
          headers: { host: "localhost", "x-vesper-token": "demo-test" },
          payload: { field, baseline, selected, start, end: start + selected.length },
        });
      const formula = await edit("stem", stem, "$x=1$", stem.lastIndexOf("$x=1$"));
      const text = await edit("options.A", "选项文字", "文字", 2);
      expect(formula.json()).toMatchObject({ changed: true });
      expect(text.json()).toMatchObject({ changed: true });
      const updated = database.sqlite
        .prepare("SELECT stem, options FROM questions WHERE id='q'")
        .get();
      expect(updated?.stem).toBe("先比较 $x=1$，再比较 $x=1+0$。");
      expect(updated?.options).toBe(JSON.stringify([{ key: "A", text: "选项〔纠〕文字" }]));
    } finally {
      await app.fastify.close();
    }
  } finally {
    database.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 15_000);

it("普通请求仍使用内置回声", async () => {
  const models = new ModelService({
    withFaux: { tokensPerSecond: 0 },
    fauxReply: demoFauxReply,
    secrets: new MemorySecretStore(),
  });
  const events = models.stream(
    main,
    { messages: [{ role: "user", content: "演示问答", timestamp: 0 }] },
    { purpose: "session" },
  );
  let reply = "";
  for await (const event of events) {
    if (event.type === "text") reply += event.delta;
  }
  expect(reply).toContain("收到：「演示问答」");
});
