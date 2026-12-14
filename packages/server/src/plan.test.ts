import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localDay } from "@vesper/core";
import { migrate, openDatabase, SCORE_SETTING_KEYS, SettingsRepo } from "@vesper/db";
import { MemorySecretStore } from "@vesper/models";
import { afterEach, beforeEach, expect, it } from "vitest";
import { type App, createApp } from "./app.ts";
import { allowedIpadRoute } from "./ipad.ts";

const headers = { host: "127.0.0.1:4321", "x-vesper-token": "test" };
const start = "2030-12-16";
const url = "/api/plan?from=2030-12-16&to=2030-12-22";
const path = "计划/2030-12/2030-12-第3周-周计划.md";
const original =
  "\uFEFF# 计划（12/16–12/22）\r\n## 本周任务\r\n### 数学\r\n- [ ] 12/16 行列式\r\n### 英语\r\n- [ ] 每日 150 词  ";
const edit = { op: "update", line: 3, raw: "- [ ] 12/16 行列式", done: true };
let app: App;
let db: ReturnType<typeof openDatabase>;
let settings: SettingsRepo;
let dir: string;
let root: string;
let file: string;
let backup: string;
const get = () => app.fastify.inject({ url, headers });
const post = (name: string, payload: Record<string, unknown>) =>
  app.fastify.inject({ method: "POST", url: `/api/${name}`, headers, payload });
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "vesper-plan-server-"));
  root = join(dir, "vault");
  file = join(root, path);
  backup = join(dir, "plan-backups", localDay(), path);
  mkdirSync(join(root, "计划", "2030-12"), { recursive: true });
  writeFileSync(file, original);
  db = openDatabase(":memory:");
  migrate(db.sqlite);
  settings = new SettingsRepo(db.db);
  await settings.set("notes.vaultPath", root);
  await settings.set(SCORE_SETTING_KEYS.examDate, "2031-12-21");
  app = await createApp({
    database: db,
    secrets: new MemorySecretStore(),
    token: "test",
    dev: true,
    dataDir: dir,
  });
});
afterEach(async () => {
  await app.fastify.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});
it("读取阶段，已配对设备不能读写，目录未配置返回 400", async () => {
  expect((await get()).json()).toMatchObject({
    examDate: "2031-12-21",
    stages: expect.arrayContaining([{ name: "基础奠基", from: "2030-09-01", to: "2030-12-31" }]),
    weeks: [{ path, start }],
  });
  expect(allowedIpadRoute("GET", "/api/plan")).toBe(false);
  for (const n of ["edit", "week", "undo"])
    expect(allowedIpadRoute("POST", `/api/plan/${n}`)).toBe(false);
  await settings.set("notes.vaultPath", "");
  const response = await get();
  expect(response.statusCode).toBe(400);
  expect(response.json()).toEqual({ error: "还没设笔记库" });
});
it("首次编辑前备份，今日页和计划页共用，撤销只一次且不覆盖后续修改", async () => {
  const { undo } = (await post("plan/edit", { path, edits: [edit] })).json();
  expect(undo).toBeTruthy();
  expect(readFileSync(backup, "utf8")).toBe(original);
  const after = readFileSync(file, "utf8");
  expect(after).toContain(`✅ ${localDay()}`);
  const second = (
    await post("plan/edit", { path, edits: [{ op: "reflect", field: "next", text: "甲" }] })
  ).json();
  expect((await post("plan/undo", { undo })).statusCode).toBe(409);
  expect(readFileSync(file, "utf8")).toContain("甲");
  expect((await post("plan/undo", { undo: second.undo })).statusCode).toBe(200);
  expect(readFileSync(file, "utf8")).toBe(after);
  expect((await post("plan/undo", { undo })).statusCode).toBe(200);
  expect((await post("plan/undo", { undo })).statusCode).toBe(400);
  expect(readFileSync(file, "utf8")).toBe(original);
  expect((await post("today/task", { path, ...edit })).statusCode).toBe(200);
  expect(readFileSync(file, "utf8")).toBe(after);
  expect(readFileSync(backup, "utf8")).toBe(original);
});
it("备份失败、文件版本过期都不覆盖原文", async () => {
  const version = (await get()).json().weeks[0].version;
  writeFileSync(file, `${original}外部改动`);
  const edits = [{ op: "reflect", field: "done", text: "复盘" }];
  expect((await post("plan/edit", { path, version, edits })).statusCode).toBe(409);
  expect(existsSync(backup)).toBe(false);
  writeFileSync(join(dir, "plan-backups"), "不能建目录");
  expect((await post("plan/edit", { path, edits })).statusCode).toBe(400);
  expect(readFileSync(file, "utf8")).toBe(`${original}外部改动`);
});
it("每日任务逐日读写，省略日期默认今天，改名后旧键仍在，不改笔记", async () => {
  const key = "英语|每日 150 词  ";
  for (const date of [start, "2030-12-17"])
    expect((await post("today/daily", { key, date, done: true })).statusCode).toBe(200);
  const single = await app.fastify.inject({ url: `/api/plan?date=${start}`, headers });
  expect(single.json().dailyDone).toEqual([{ date: start, key }]);
  await post("today/daily", { key, date: start, done: false });
  expect((await get()).json().dailyDone).toEqual([{ date: "2030-12-17", key }]);
  expect((await post("today/daily", { key, date: "2030-02-30", done: true })).statusCode).toBe(400);
  await post("today/daily", { key: "今天", done: true });
  expect(db.sqlite.prepare("SELECT date FROM daily_done WHERE task_key=?").get("今天")?.date).toBe(
    localDay(),
  );
  expect(readFileSync(file, "utf8")).toBe(original);
  expect(existsSync(backup)).toBe(false);
  await post("plan/edit", {
    path,
    edits: [{ op: "update", line: 5, raw: original.split("\r\n")[5], text: "每日 200 词" }],
  });
  expect((await get()).json().dailyDone).toEqual([{ date: "2030-12-17", key }]);
});
it("只保留最近 50 个撤销编号，不可跨库撤销", async () => {
  const ids: string[] = [];
  for (let i = 0; i < 51; i++)
    ids.push(
      (
        await post("plan/edit", {
          path,
          edits: [{ op: "reflect", field: "done", text: String(i) }],
        })
      ).json().undo,
    );
  expect((await post("plan/undo", { undo: ids[0] })).statusCode).toBe(400);
  await settings.set("notes.vaultPath", dir);
  expect((await post("plan/undo", { undo: ids[50] })).statusCode).toBe(400);
  await settings.set("notes.vaultPath", root);
  expect((await post("plan/undo", { undo: ids[50] })).statusCode).toBe(200);
});
it("新建不能覆盖，拒绝无效日期和伪造操作", async () => {
  expect((await post("plan/week", { start: "2030-12-23" })).json().week.start).toBe("2030-12-23");
  expect((await post("plan/week", { start })).statusCode).toBe(400);
  for (const e of [
    { op: "未知" },
    { ...edit, done: "是" },
    { ...edit, subject: "\n###" },
    { op: "reflect", field: "错", text: "甲" },
  ])
    expect((await post("plan/edit", { path, edits: [e] })).statusCode).toBe(400);
  expect(readFileSync(file, "utf8")).toBe(original);
});
