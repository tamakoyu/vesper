import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { type SolutionState, saveImage } from "@vesper/agent";
import { migrate, openDatabase, SettingsRepo } from "@vesper/db";
import { FAUX_PROVIDER, MemorySecretStore } from "@vesper/models";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type App, createApp } from "../app.ts";

const headers = { host: "localhost", "x-vesper-token": "solution-test" };
const main = { provider: FAUX_PROVIDER, model: "faux-echo" };
const output = `=== 答案 ===
合成答案
=== 小问 ===
--- 步骤：求值
写出过程。
=== 考法 ===
名称：求值
怎么出：给条件求值。
特征：有等式。
=== 知识点 ===
- 等式 | 代数 | 第一步列式。
=== 技巧 ===
- 代回验算。`;

let app: App;
let database: ReturnType<typeof openDatabase>;
let filesDir: string;
let settings: SettingsRepo;

beforeEach(async () => {
  filesDir = mkdtempSync(join(tmpdir(), "vesper-solution-"));
  database = openDatabase(":memory:");
  migrate(database.sqlite);
  database.sqlite.exec(`INSERT INTO questions (id, subject, source, type, stem, answer, analysis)
    VALUES ('q', '数学', '会话', '解答', '合成题面', '原始答案', '原始解析');`);
  settings = new SettingsRepo(database.db);
  app = await createApp({
    database,
    filesDir,
    secrets: new MemorySecretStore(),
    token: headers["x-vesper-token"],
    dev: true,
  });
});

afterEach(async () => {
  await app.fastify.close();
  database.close();
  rmSync(filesDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const url = (id = "q") => `/api/questions/${id}/solution`;
const get = async (id?: string) =>
  (await app.fastify.inject({ url: url(id), headers })).json<SolutionState>();
const post = async (id?: string, again = false) =>
  (
    await app.fastify.inject({ method: "POST", url: url(id), headers, payload: { again } })
  ).json<SolutionState>();
const row = () =>
  database.sqlite.prepare("SELECT * FROM question_solutions WHERE question_id = 'q'").get();
const until = (status: SolutionState["status"], id?: string) =>
  vi.waitFor(
    async () => {
      const state = await get(id);
      expect(state.status).toBe(status);
      return state;
    },
    { timeout: 6000 },
  );

it("后台生成按题去重，缓存命中并记主模型用量，勘误后可重写", async () => {
  await settings.set("models.slots", { main });
  let complete!: (reply: ReturnType<typeof fauxAssistantMessage>) => void;
  const response = new Promise<ReturnType<typeof fauxAssistantMessage>>((resolve) => {
    complete = resolve;
  });
  app.models.scriptFaux([() => response]);
  const stream = vi.spyOn(app.models, "stream");
  expect(await get()).toEqual({ status: "none" });
  try {
    expect(await Promise.all([post(), post(undefined, true)])).toEqual([
      { status: "running" },
      { status: "running" },
    ]);
    await vi.waitFor(() => expect(stream).toHaveBeenCalledTimes(1));
    expect(await get()).toEqual({ status: "running" });
    expect(stream).toHaveBeenCalledTimes(1);
  } finally {
    complete(fauxAssistantMessage(output));
  }
  const ready = await until("ready");
  expect(ready).toMatchObject({ stale: false, content: { answer: "合成答案" } });
  expect(await post()).toEqual(ready);
  expect(stream).toHaveBeenCalledTimes(1);
  expect(row()).toMatchObject({
    basis: expect.stringMatching(/^[0-9a-f]{64}$/),
    model: `${main.provider}/${main.model}`,
    prompt_version: 1,
    created_at: expect.any(Number),
  });
  expect(database.sqlite.prepare("SELECT purpose, slot FROM model_usage").all()).toEqual([
    { purpose: "solution", slot: "main" },
  ]);

  const edit = await app.fastify.inject({
    method: "POST",
    url: "/api/questions/q/typo",
    headers,
    payload: { stem: "勘误后的合成题面" },
  });
  expect(edit.statusCode).toBe(200);
  expect(await get()).toEqual({ ...ready, stale: true });
  app.models.scriptFaux([fauxAssistantMessage(output.replace("合成答案", "勘误后答案"))]);
  expect(await post()).toEqual({ ...ready, status: "running", stale: true });
  expect(await until("ready")).toMatchObject({ stale: false, content: { answer: "勘误后答案" } });
  expect(stream).toHaveBeenCalledTimes(2);
  expect(
    database.sqlite.prepare("SELECT answer, analysis FROM questions WHERE id = 'q'").get(),
  ).toEqual({ answer: "原始答案", analysis: "原始解析" });
}, 15000);

it("格式错误重试一次，两次失败不写入，强制重写失败也保留原答案", async () => {
  await settings.set("models.slots", { main });
  const stream = vi.spyOn(app.models, "stream");
  const invalid = fauxAssistantMessage("缺步骤");
  app.models.scriptFaux([invalid, invalid]);
  expect(await post()).toEqual({ status: "running" });
  expect(await until("failed")).toMatchObject({ error: expect.stringContaining("格式不完整") });
  expect(row()).toBeUndefined();
  expect(stream).toHaveBeenCalledTimes(2);
  app.models.scriptFaux([invalid, fauxAssistantMessage(output)]);
  await post();
  const ready = await until("ready");
  expect(stream).toHaveBeenCalledTimes(4);
  const saved = row();

  app.models.scriptFaux([invalid, invalid]);
  expect(await post(undefined, true)).toEqual({ ...ready, status: "running" });
  expect(await until("failed")).toMatchObject({
    content: ready.content,
    stale: false,
    error: expect.stringContaining("格式不完整"),
  });
  expect(stream).toHaveBeenCalledTimes(6);
  expect(row()).toEqual(saved);
  expect(await post()).toEqual(ready);

  app.models.scriptFaux([fauxAssistantMessage(output.replace("合成答案", "重写答案"))]);
  expect(await post(undefined, true)).toEqual({ ...ready, status: "running" });
  expect(await until("ready")).toMatchObject({ stale: false, content: { answer: "重写答案" } });
  expect(stream).toHaveBeenCalledTimes(7);
}, 15000);

it("缺主模型和未知题目给出错误", async () => {
  await settings.set("models.slots", { cheap: main });
  expect(await post()).toEqual({ status: "running" });
  expect(await until("failed")).toEqual({ status: "failed", error: "先在设置里选主模型" });
  expect(row()).toBeUndefined();
  for (const method of ["GET", "POST"] as const) {
    const response = await app.fastify.inject({ method, url: url("unknown"), headers });
    expect(response.statusCode).toBe(404);
  }
});

it("照片、材料、公共题干和小问标注随题发送，缺图时留说明", async () => {
  await settings.set("models.slots", { main });
  const photo = saveImage(filesDir, Buffer.from("合成图"), "image/png");
  database.sqlite.exec(`
    INSERT INTO materials (id, subject, key, kind, body, directions) VALUES
      ('eng', '英语', 'Text 1', '阅读', 'Article text.', 'Choose the best answer.'),
      ('common', '408', '综合题', '综合题', '共享的链表描述', NULL);
    INSERT INTO questions (id, subject, source, type, stem, material_id, options, score, figure_missing) VALUES
      ('en', '英语', '真题', '阅读', 'Which is true?', 'eng', '[{"key":"A","text":"A choice"}]', 2, 0),
      ('cs', '408', '真题', '解答', '求链表长度', 'common', NULL, 10, 1);
    INSERT INTO questions (id, subject, source, type, stem, topics) VALUES
      ('photo', '数学', '自编', '解答', '题面见照片', '["旧归类示例"]');
    INSERT INTO question_labels (question_id, part, tested, methods, pattern, status, version, at)
      VALUES ('cs', '(1)', '["408/数据结构/线性表/链表#单链表的基本操作"]',
      '["408/数据结构/线性表/链表#双链表"]', '链表计数', '已复核', 1, 1);
    INSERT INTO question_assets (id, question_id, kind, path) VALUES ('figure', 'cs', 'figure', 'questions/missing.jpg');`);
  database.sqlite
    .prepare(
      "INSERT INTO question_assets (id, question_id, kind, path) VALUES ('p', 'photo', 'page', ?)",
    )
    .run(photo.path);
  const stream = vi.spyOn(app.models, "stream").mockImplementation(async function* () {
    yield { type: "text", delta: output };
  });
  const input = async (id: string) => {
    await post(id, true);
    await until("ready", id);
    const content = stream.mock.lastCall?.[1].messages[0]?.content;
    if (!Array.isArray(content)) throw new Error("没有模型输入");
    const first = content[0];
    if (first?.type !== "text") throw new Error("没有题目文字");
    return { text: first.text, images: content.slice(1) };
  };
  const english = await input("en");
  for (const text of [
    "科目：英语",
    "题型：阅读",
    "分值：2",
    "Article text.",
    "Choose the best answer.",
    "A. A choice",
    "没有标准答案",
  ])
    expect(english.text).toContain(text);
  const common = await input("cs");
  for (const text of [
    "公共题干：\n共享的链表描述",
    "(1)",
    "主考点：单链表的基本操作（所属考点：链表）",
    "方法：双链表",
    "考法：链表计数",
    "题目有图片看不到",
  ])
    expect(common.text).toContain(text);
  const photographed = await input("photo");
  expect(photographed.text).toContain("没有标准答案");
  expect(photographed.text).toContain("旧归类示例");
  expect(photographed.images).toEqual([
    { type: "image", mimeType: "image/png", data: Buffer.from("合成图").toString("base64") },
  ]);

  const model = app.models.getModel(main);
  if (!model) throw new Error("没有假模型");
  vi.spyOn(app.models, "getModel").mockReturnValue({ ...model, input: ["text"] });
  const textOnly = await input("photo");
  expect(textOnly.text).toContain("主模型不支持看图");
  expect(textOnly.images).toEqual([]);
});

it("题面在生成途中改过时，丢弃按旧题面生成的结果", async () => {
  await settings.set("models.slots", { main });
  let complete!: () => void;
  const response = new Promise<void>((resolve) => {
    complete = resolve;
  });
  vi.spyOn(app.models, "stream").mockImplementation(async function* () {
    await response;
    yield { type: "text", delta: output };
  });
  try {
    expect(await post()).toEqual({ status: "running" });
    database.sqlite.exec("UPDATE questions SET answer = '已勘误' WHERE id = 'q'");
  } finally {
    complete();
  }
  expect(await until("failed")).toMatchObject({ error: "题目在生成期间已修改，请重试" });
  expect(row()).toBeUndefined();
});

it("服务关闭时中止生成，收到中止后的文字也不会写入", async () => {
  await settings.set("models.slots", { main });
  const stream = vi
    .spyOn(app.models, "stream")
    .mockImplementation(async function* (_ref, _context, opts) {
      const signal = opts?.signal;
      if (!signal) throw new Error("没有中止信号");
      const aborted = new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      await aborted;
      yield { type: "text", delta: output };
    });
  expect(await post()).toEqual({ status: "running" });
  await vi.waitFor(() => expect(stream).toHaveBeenCalledTimes(1));
  const signal = stream.mock.lastCall?.[2]?.signal;
  await app.fastify.close();
  expect(signal?.aborted).toBe(true);
  expect(row()).toBeUndefined();
});
