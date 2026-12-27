import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { saveImage } from "@vesper/agent";
import { migrate, openDatabase, SettingsRepo } from "@vesper/db";
import { FAUX_PROVIDER, MemorySecretStore } from "@vesper/models";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type App, createApp } from "../app.ts";

const headers = { host: "localhost", "x-vesper-token": "typo-test" };
const main = { provider: FAUX_PROVIDER, model: "faux-echo" };
const stem = "先比较 $x=1$，然后计算 $x=1$。\n\n下一段保持原文。";
const selected = "$x=1$";
const start = stem.lastIndexOf(selected);
const input = { field: "stem", start, end: start + selected.length, selected, baseline: stem };
const fixed = `${stem.slice(0, start)}$x=2$${stem.slice(input.end)}`;
const output = { field: "stem", fixed, changed: true, reason: "纠正第二个公式的等号右侧。" };
let app: App;
let database: ReturnType<typeof openDatabase>;
let root: string;
const post = (payload = input) =>
  app.fastify.inject({ method: "POST", headers, url: "/api/questions/q/ai-fix", payload });
const undo = (fixId: string) =>
  app.fastify.inject({ method: "DELETE", headers, url: `/api/questions/q/typo?fixId=${fixId}` });
const history = () => app.fastify.inject({ headers, url: "/api/questions/ai-fixes" });
const question = () =>
  database.sqlite
    .prepare("SELECT stem, answer, analysis, options, score FROM questions WHERE id='q'")
    .get();
const state = () =>
  database.sqlite.prepare("SELECT value FROM settings WHERE key='bank.typos'").get()?.value;
const log = () => join(root, "relabel", "typo-fixes.jsonl");
const script = (value: unknown) =>
  app.models.scriptFaux([fauxAssistantMessage(JSON.stringify(value))]);

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "vesper-typo-"));
  database = openDatabase(":memory:");
  migrate(database.sqlite);
  database.sqlite
    .prepare(
      "INSERT INTO questions(id,subject,source,type,stem,answer,analysis,score,options) VALUES ('q','数学','合成','单选',?,'B','第二式右侧为二。',3,?)",
    )
    .run(
      stem,
      JSON.stringify([
        { key: "A", text: "甲" },
        { key: "B", text: "乙" },
      ]),
    );
  app = await createApp({
    database,
    dataDir: root,
    filesDir: root,
    secrets: new MemorySecretStore(),
    token: headers["x-vesper-token"],
    dev: true,
  });
  await new SettingsRepo(database.db).set("models.slots", { main });
});
afterEach(async () => {
  await app.fastify.close();
  database.close();
  rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

it("主模型收到整题与原卷页，成功只改所选公式并能按快照撤销", async () => {
  const image = saveImage(root, Buffer.from("合成图"), "image/png");
  database.sqlite
    .prepare("INSERT INTO question_assets(id,question_id,kind,path) VALUES ('page','q','page',?)")
    .run(image.path);
  const before = question();
  const spy = vi.spyOn(app.models, "stream");
  script(output);
  const response = await post();
  expect(response.statusCode).toBe(200);
  expect(question()).toEqual({ ...before, stem: fixed });
  expect(JSON.parse(String(state())).q.before).toEqual(before);
  expect(JSON.parse(readFileSync(log(), "utf8"))).toMatchObject({
    source: "ai",
    reason: output.reason,
    before,
    after: question(),
  });
  const context = spy.mock.calls[0]?.[1];
  expect(context?.messages[0]?.content).toEqual([
    {
      type: "text",
      text: expect.stringContaining(
        JSON.stringify({
          stem,
          options: [
            { key: "A", text: "甲" },
            { key: "B", text: "乙" },
          ],
          answer: "B",
          analysis: "第二式右侧为二。",
          score: 3,
        }).slice(0, -1),
      ),
    },
    { type: "image", mimeType: "image/png", data: Buffer.from("合成图").toString("base64") },
  ]);
  expect(database.sqlite.prepare("SELECT purpose,slot FROM model_usage").all()).toEqual([
    { purpose: "typo-fix", slot: "main" },
  ]);
  const { fixId } = response.json();
  const entry = { fixId, questionId: "q", field: "stem", before: stem, after: fixed };
  expect((await history()).json()).toMatchObject([{ ...entry, status: "active" }]);
  expect((await undo(fixId)).statusCode).toBe(200);
  expect(question()).toEqual(before);
  expect(JSON.parse(String(state()))).toEqual({});
  expect((await history()).json()).toMatchObject([{ ...entry, status: "undone" }]);
});

it("模型把 JSON 包在代码块里也能读出", async () => {
  app.models.scriptFaux([fauxAssistantMessage(`\`\`\`json\n${JSON.stringify(output)}\n\`\`\``)]);
  expect((await post()).statusCode).toBe(200);
  expect(question()).toMatchObject({ stem: fixed });
});

it.each([
  ["没有错", { ...output, changed: false, fixed: stem }, 200],
  ["改了另一处同样的公式", { ...output, fixed: stem.replace(selected, "$x=2$") }, 400],
  ["改了另一段", { ...output, fixed: fixed.replace("原文", "改写") }, 400],
  ["缺少公式定界符", { ...output, fixed: fixed.replace("$x=2$", "$x=2") }, 400],
  ["混用公式定界符", { ...output, fixed: fixed.replace("$x=2$", "\\(x=2\\]") }, 400],
  ["丢失字段名", { ...output, field: "options.A" }, 400],
])("%s 时原题、快照和日志不动", async (_name, value, status) => {
  const before = question();
  script(value);
  const r = await post();
  expect(r.statusCode).toBe(status);
  if (status === 200) expect(r.json()).toEqual({ changed: false });
  expect(question()).toEqual(before);
  expect(state()).toBeUndefined();
  expect(existsSync(log())).toBe(false);
});

it("提交前拒绝旧基线和错位选区，模型返回后再检查一次", async () => {
  const spy = vi.spyOn(app.models, "stream");
  expect((await post({ ...input, baseline: "旧题" })).statusCode).toBe(409);
  expect((await post({ ...input, start: start + 1 })).statusCode).toBe(400);
  expect(spy).not.toHaveBeenCalled();
  app.models.scriptFaux([
    () => {
      database.sqlite.prepare("UPDATE questions SET stem='其他端改过' WHERE id='q'").run();
      return fauxAssistantMessage(JSON.stringify(output));
    },
  ]);
  expect((await post()).statusCode).toBe(409);
  expect(question()?.stem).toBe("其他端改过");
  expect(state()).toBeUndefined();
  expect(existsSync(log())).toBe(false);
});

it("只改选项正文，保留编号、顺序以及等待期间其他选项的编辑；旧按钮不能撤销新修正", async () => {
  script(output);
  const earlier = (await post()).json().fixId;
  const field = "options.B";
  app.models.scriptFaux([
    () => {
      database.sqlite.prepare("UPDATE questions SET options=? WHERE id='q'").run(
        JSON.stringify([
          { key: "A", text: "新甲" },
          { key: "B", text: "乙" },
        ]),
      );
      return fauxAssistantMessage(JSON.stringify({ ...output, field, fixed: "新乙" }));
    },
  ]);
  const r = await post({ field, start: 0, end: 1, baseline: "乙", selected: "乙" });
  expect(r.statusCode).toBe(200);
  const opts = () => JSON.parse(String(question()?.options));
  expect(opts()).toEqual([
    { key: "A", text: "新甲" },
    { key: "B", text: "新乙" },
  ]);
  expect((await undo(earlier)).statusCode).toBe(409);
  expect((await undo(r.json().fixId)).statusCode).toBe(200);
  expect(opts()).toEqual([
    { key: "A", text: "新甲" },
    { key: "B", text: "乙" },
  ]);
  expect(question()?.stem).toBe(fixed);
});

it("选区跨段也不能同时改写两段", async () => {
  script({ ...output, fixed: stem.replace("先比较", "后比较").replace("原文", "题干") });
  const r = await post({ ...input, start: 0, end: stem.length, selected: stem });
  expect(r.statusCode).toBe(400);
  expect(question()?.stem).toBe(stem);
  expect(state()).toBeUndefined();
});

it("纠错满两分钟中止，迟到的更正不写入", async () => {
  const before = question();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    let signal: AbortSignal | undefined;
    vi.spyOn(app.models, "stream").mockImplementation(async function* (_ref, _ctx, opts) {
      signal = opts?.signal;
      vi.advanceTimersByTime(120_001);
      yield { type: "text", delta: JSON.stringify(output) };
    });
    const r = await post();
    expect(signal?.aborted).toBe(true);
    expect(r.statusCode).toBe(504);
    expect(r.json().error).toContain("超时");
    expect(question()).toEqual(before);
  } finally {
    vi.useRealTimers();
  }
});

it("客户端断开时中止纠错，模型晚返回也不写库", async () => {
  let close: () => void = () => {};
  app.fastify.addHook("onRequest", async (_req, reply) => {
    close = () => reply.raw.emit("close");
  });
  let signal: AbortSignal | undefined;
  vi.spyOn(app.models, "stream").mockImplementation(async function* (_ref, _ctx, opts) {
    signal = opts?.signal;
    close();
    yield { type: "text", delta: JSON.stringify(output) };
  });
  await expect(post()).rejects.toThrow("response destroyed");
  await new Promise((resolve) => setImmediate(resolve));
  expect(signal?.aborted).toBe(true);
  expect(question()?.stem).toBe(stem);
  expect(state()).toBeUndefined();
});
