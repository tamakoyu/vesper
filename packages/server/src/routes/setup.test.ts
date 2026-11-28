import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportPack } from "@vesper/agent";
import { migrate, openDatabase, SCORE_SETTING_KEYS, SettingsRepo } from "@vesper/db";
import { MemorySecretStore } from "@vesper/models";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { ONBOARDING_KEY, SUBJECT_COMBINATION_KEY } from "./setup.ts";

let dir: string;
let database: ReturnType<typeof openDatabase>;
let app: FastifyInstance;
let settings: SettingsRepo;
let secrets: MemorySecretStore;

const headers = { host: "localhost", "x-vesper-token": "test" };
const get = (url: string) => app.inject({ method: "GET", url, headers });
const put = (url: string, payload: object) => app.inject({ method: "PUT", url, headers, payload });
const post = (url: string, payload: object) =>
  app.inject({ method: "POST", url, headers, payload });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "vesper-setup-"));
  database = openDatabase(join(dir, "vesper.db"));
  migrate(database.sqlite);
  settings = new SettingsRepo(database.db);
  secrets = new MemorySecretStore();
  ({ fastify: app } = await createApp({
    database,
    token: "test",
    secrets,
    dev: true,
    dataDir: dir,
    setupPaths: {
      documentsDir: join(dir, "Documents"),
      obsidianConfig: join(dir, "obsidian.json"),
      learnHarnessDir: join(dir, "LearnHarness", "data"),
    },
  }));
});

afterEach(async () => {
  await app.close();
  database.close();
  await rm(dir, { recursive: true, force: true });
});

it.each(["completed", "skipped"])("新库进入向导，并持久保存 %s 状态", async (status) => {
  expect((await get("/api/onboarding")).json()).toEqual({ status: null });
  expect(await settings.get(ONBOARDING_KEY)).toBeUndefined();
  expect((await put("/api/onboarding", { status })).statusCode).toBe(200);
  expect(await settings.get(ONBOARDING_KEY)).toBe(status);
  expect((await get("/api/onboarding")).json()).toEqual({ status });
});

it("有旧会话时直接写入已有数据标记", async () => {
  database.sqlite.exec(
    "INSERT INTO sessions (id, title, updated_at, created_at) VALUES ('old', '旧会话', 1, 1)",
  );
  expect((await get("/api/onboarding")).json()).toEqual({ status: "existing" });
  expect(await settings.get(ONBOARDING_KEY)).toBe("existing");
});

it("有作答而没有会话时直接写入已有数据标记", async () => {
  database.sqlite.exec(`
    INSERT INTO questions (id, subject, source, type, stem) VALUES ('q', '数学', '习题', '单选', '合成题');
    INSERT INTO answer_events (id, question_id, at, result, context)
      VALUES ('a', 'q', 1, 'correct', 'quick');
  `);
  expect((await get("/api/onboarding")).json()).toEqual({ status: "existing" });
  expect(await settings.get(ONBOARDING_KEY)).toBe("existing");
});

it("保存科目和考试日期，分别更新，拒绝未支持科目和无效日期", async () => {
  const subjects = { math: "数学一", english: "英语一", professional: "不用", politics: false };
  expect((await put("/api/study-settings", { subjects })).statusCode).toBe(200);
  expect((await put("/api/study-settings", { examDate: "2028-02-29" })).json()).toEqual({
    subjects,
    examDate: "2028-02-29",
  });
  expect(await settings.get(SUBJECT_COMBINATION_KEY)).toEqual(subjects);
  expect(await settings.get(SCORE_SETTING_KEYS.examDate)).toBe("2028-02-29");
  expect((await put("/api/study-settings", { examDate: "2027-02-29" })).statusCode).toBe(400);
  expect(
    (await put("/api/study-settings", { subjects: { ...subjects, math: "数学二" } })).statusCode,
  ).toBe(400);
  expect((await get("/api/study-settings")).json()).toEqual({ subjects, examDate: "2028-02-29" });
});

it("列出临时 Obsidian 仓库，选择后可切到文档目录下新建的笔记库", async () => {
  const obsidian = join(dir, "已有笔记");
  const config = join(dir, "obsidian.json");
  await mkdir(obsidian);
  await writeFile(join(obsidian, "一篇笔记.md"), "临时内容");
  const original = JSON.stringify({ vaults: { one: { path: obsidian, open: true } } });
  await writeFile(config, original);
  expect((await get("/api/notes/settings")).json()).toMatchObject({ detectedVaults: [obsidian] });
  expect((await put("/api/notes/settings", { vaultPath: obsidian })).json()).toMatchObject({
    vaultPath: obsidian,
    notes: 1,
    ok: true,
  });
  const builtIn = join(dir, "Documents", "夕星笔记");
  expect((await put("/api/notes/settings", { create: true })).json()).toMatchObject({
    vaultPath: builtIn,
    notes: 0,
    ok: true,
  });
  expect((await stat(builtIn)).isDirectory()).toBe(true);
  expect(await readFile(config, "utf8")).toBe(original);
});

it("从临时 LearnHarness 导入，保存已有的墨墨 token 并识别旧库", async () => {
  const root = join(dir, "LearnHarness", "data");
  const plugin = join(root, "plugins", "kaoyan", "data");
  await mkdir(plugin, { recursive: true });
  const bank = JSON.stringify({ version: 1, items: [] });
  await writeFile(join(plugin, "bank.json"), bank);
  await writeFile(
    join(plugin, "settings.json"),
    JSON.stringify({
      version: 1,
      value: { examDate: "2027-12-18", momoToken: "old-token" },
    }),
  );
  await secrets.set("momo.token", "current-token");
  expect((await get("/api/learnharness/import")).json()).toEqual({ detectedPath: root });
  expect((await post("/api/learnharness/import", { path: dir })).statusCode).toBe(400);
  const response = await post("/api/learnharness/import", { path: join(root, "..") });
  expect(response.statusCode, response.body).toBe(200);
  expect(await secrets.get("momo.token")).toBe("current-token");
  expect(await settings.get(SCORE_SETTING_KEYS.examDate)).toBe("2027-12-18");
  expect((await get("/api/onboarding")).json()).toEqual({ status: "existing" });
  expect(await readFile(join(plugin, "bank.json"), "utf8")).toBe(bank);
});

it("重复预览时旧确认不能导入新选择的题库包", async () => {
  const source = openDatabase(":memory:");
  try {
    migrate(source.sqlite);
    source.sqlite.exec(`
      INSERT INTO questions (id, subject, source, type, stem)
      VALUES ('q', '数学', '习题', '单选', '合成题');
    `);
    const { data } = exportPack(source.sqlite, undefined, {
      subjects: ["数学"],
      labels: false,
      adapted: false,
    });
    const preview = async () =>
      (
        await app.inject({
          method: "POST",
          url: "/api/bank/pack/preview",
          headers: { ...headers, "content-type": "application/zip" },
          payload: data,
        })
      ).json<{ previewId: string }>();
    const first = await preview();
    const second = await preview();
    expect(first.previewId).not.toEqual(second.previewId);
    expect((await post("/api/bank/pack/import", first)).statusCode).toBe(409);
    expect((await post("/api/bank/pack/import", second)).json()).toMatchObject({ added: 1 });
  } finally {
    source.close();
  }
});
