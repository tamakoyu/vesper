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
const notesSettings = "/api/notes/settings";
const previewVault = (payload: object) => post(`${notesSettings}/preview`, payload);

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
    release: { current: "0.1.6" },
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
  expect((await get("/api/release/seen")).json()).toEqual({ seenVersion: null });
  expect(await settings.get(ONBOARDING_KEY)).toBeUndefined();
  expect((await put("/api/onboarding", { status })).statusCode).toBe(200);
  expect(await settings.get(ONBOARDING_KEY)).toBe(status);
  expect((await get("/api/onboarding")).json()).toEqual({ status });
  expect((await get("/api/release/seen")).json()).toEqual({ seenVersion: "0.1.6" });
});

it.each(["completed", "skipped"])("已经 %s 的老用户重跑向导时保留未读状态", async (status) => {
  await settings.set(ONBOARDING_KEY, status);
  expect((await put("/api/onboarding", { status: "skipped" })).statusCode).toBe(200);
  expect((await get("/api/release/seen")).json()).toEqual({ seenVersion: null });
});

it("有旧会话时直接写入已有数据标记", async () => {
  database.sqlite.exec(
    "INSERT INTO sessions (id, title, updated_at, created_at) VALUES ('old', '旧会话', 1, 1)",
  );
  expect((await get("/api/onboarding")).json()).toEqual({ status: "existing" });
  expect(await settings.get(ONBOARDING_KEY)).toBe("existing");
  expect((await get("/api/release/seen")).json()).toEqual({ seenVersion: null });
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
  await mkdir(join(obsidian, ".obsidian"));
  await writeFile(join(obsidian, "一篇笔记.md"), "临时内容");
  const original = JSON.stringify({ vaults: { one: { path: obsidian, open: true } } });
  await writeFile(config, original);
  expect((await get(notesSettings)).json()).toMatchObject({ detectedVaults: [obsidian] });
  expect((await put(notesSettings, { vaultPath: obsidian })).json()).toMatchObject({
    vaultPath: obsidian,
    notes: 1,
    ok: true,
    obsidian: true,
  });
  const builtIn = join(dir, "Documents", "夕星笔记");
  expect((await previewVault({ create: true })).json()).toEqual({
    vaultPath: builtIn,
    exists: false,
    obsidian: false,
  });
  expect((await put(notesSettings, { create: true })).json()).toMatchObject({
    vaultPath: builtIn,
    notes: 0,
    ok: true,
  });
  expect((await stat(builtIn)).isDirectory()).toBe(true);
  expect(await readFile(config, "utf8")).toBe(original);
});

it("在带中文和空格的自选目录中新建笔记库并读写笔记", async () => {
  const parentDir = join(dir, "学习 资料");
  const name = "数学 笔记";
  const vaultPath = join(parentDir, name);
  const input = { create: true, parentDir, name };
  await mkdir(parentDir);

  expect((await previewVault(input)).json()).toEqual({ vaultPath, exists: false, obsidian: false });
  await expect(stat(vaultPath)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await settings.get("notes.vaultPath")).toBeUndefined();

  expect((await put(notesSettings, input)).json()).toMatchObject({
    vaultPath,
    ok: true,
    obsidian: false,
  });
  expect(await settings.get("notes.vaultPath")).toBe(vaultPath);
  const tree = (await get("/api/notes/tree")).json();
  expect(tree).toMatchObject({ name, kind: "文件夹", paths: [] });
  const path = "高数 例题.md";
  const source = "临时笔记正文";
  expect((await post("/api/notes/document", { vault: tree.id, path, source })).statusCode).toBe(
    200,
  );
  expect(await readFile(join(vaultPath, path), "utf8")).toBe(source);
  const query = new URLSearchParams({ vault: tree.id, path });
  expect((await get(`/api/notes/document?${query}`)).json()).toMatchObject({ body: source });
});

it("选已有普通文件夹并识别未被自动检测的 Obsidian 仓库，重名时复用原文件", async () => {
  const name = "已有 笔记";
  const vaultPath = join(dir, name);
  const note = join(vaultPath, "要保留.md");
  const marker = join(vaultPath, ".obsidian");
  const existing = { vaultPath };
  await mkdir(vaultPath);
  await writeFile(note, "原内容");
  await writeFile(marker, "普通文件");
  expect((await previewVault(existing)).json()).toEqual({
    vaultPath,
    exists: true,
    obsidian: false,
  });
  expect((await put(notesSettings, existing)).json()).toMatchObject({ vaultPath, ok: true });

  await rm(marker);
  await mkdir(marker);
  const create = { create: true, parentDir: dir, name };
  expect((await previewVault(existing)).json()).toEqual({
    vaultPath,
    exists: true,
    obsidian: true,
  });
  expect((await previewVault(create)).json()).toEqual({ vaultPath, exists: true, obsidian: true });
  expect((await put(notesSettings, create)).json()).toMatchObject({
    detectedVaults: [],
    vaultPath,
    notes: 1,
    ok: true,
    obsidian: true,
  });
  expect((await get("/api/notes/tree")).json()).toMatchObject({ kind: "Obsidian" });
  expect(await readFile(note, "utf8")).toBe("原内容");
});

it("拒绝无效名称、无效上级目录和同名文件，保留原笔记库", async () => {
  await settings.set("notes.vaultPath", dir);
  await writeFile(join(dir, "同名"), "原内容");
  const attempts = [
    ...[
      "",
      " ",
      ".",
      "..",
      "../逃逸",
      "一级\\二级",
      "D:笔记",
      "NUL.md",
      "COM¹",
      "笔记?",
      "笔记.",
      "笔记 ",
      "笔记\0",
    ].map((name) => ({ parentDir: dir, name })),
    { parentDir: join(dir, "不存在"), name: "有效" },
    { parentDir: ".", name: "有效" },
    { parentDir: dir, name: "同名" },
  ];
  for (const attempt of attempts) {
    const input = { create: true, ...attempt };
    expect((await previewVault(input)).statusCode, JSON.stringify(attempt)).toBe(400);
    expect((await put(notesSettings, input)).statusCode, JSON.stringify(attempt)).toBe(400);
  }
  expect((await previewVault({ vaultPath: join(dir, "不存在") })).statusCode).toBe(400);
  expect(await settings.get("notes.vaultPath")).toBe(dir);
  expect(await readFile(join(dir, "同名"), "utf8")).toBe("原内容");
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
