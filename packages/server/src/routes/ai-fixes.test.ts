import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate, openDatabase } from "@vesper/db";
import { MemorySecretStore } from "@vesper/models";
import { afterEach, beforeEach, expect, it } from "vitest";
import { type App, createApp } from "../app.ts";

const headers = { host: "localhost", "x-vesper-token": "i2-test" };
const snapshot = { stem: "合成题干", answer: null, analysis: null, options: null, score: null };
let root: string;
let database: ReturnType<typeof openDatabase>;
let app: App;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "vesper-ai-fixes-"));
  database = openDatabase(":memory:");
  migrate(database.sqlite);
  app = await createApp({
    database,
    dataDir: root,
    filesDir: root,
    token: headers["x-vesper-token"],
    secrets: new MemorySecretStore(),
    dev: true,
  });
});

afterEach(async () => {
  await app.fastify.close();
  database.close();
  rmSync(root, { recursive: true, force: true });
});

const list = () => app.fastify.inject({ url: "/api/questions/ai-fixes", headers });
const fix = (questionId: string, at: number, before: object, after: object) => ({
  source: "ai",
  fixId: `fix-${questionId}`,
  questionId,
  at,
  reason: "修正合成题的公式",
  before: { ...snapshot, ...before },
  after: { ...snapshot, ...after },
});

it("从现行字段判定状态，按时间倒排并跳过坏行及手工勘误", async () => {
  const { sqlite } = database;
  sqlite.exec(`INSERT INTO questions (id, subject, source, type, paper, book, number, stem, analysis)
    VALUES ('exam', '数学', '真题', '解答', '合成试卷', NULL, '7', '求 $x^2$', NULL),
           ('book', '408', '习题', '解答', NULL, '合成习题册', '2-4', '之后改了题干', NULL),
           ('later', '数学', '真题', '解答', '合成试卷', NULL, '8', '合成题干', '第三种写法')`);
  const options = (a: string, b: string) =>
    JSON.stringify([
      { key: "A", text: a },
      { key: "B", text: b },
    ]);
  sqlite.prepare("UPDATE questions SET options = ? WHERE id = 'book'").run(options("甲", "另改乙"));
  const exam = fix("exam", 30, { stem: "求 $x^3$" }, { stem: "求 $x^2$" });
  const book = fix(
    "book",
    20,
    { options: options("甲", "乙") },
    { options: options("新甲", "乙") },
  );
  const later = fix("later", 10, { analysis: "原解析" }, { analysis: "AI 解析" });
  const deleted = fix("deleted", 20, { answer: null }, { answer: "$x=1$" });
  mkdirSync(join(root, "relabel"));
  writeFileSync(
    join(root, "relabel", "typo-fixes.jsonl"),
    [
      JSON.stringify(exam),
      "{坏行",
      JSON.stringify(book),
      JSON.stringify({ ...exam, source: undefined }),
      JSON.stringify({ ...exam, source: "manual" }),
      JSON.stringify({ ...exam, before: null }),
      JSON.stringify(fix("bad-options", 40, { options: "{}" }, { options: "[]" })),
      "",
      "null",
      JSON.stringify(later),
      JSON.stringify(deleted),
    ].join("\r\n"),
  );

  const response = await list();
  expect(response.statusCode).toBe(200);
  const summary = (entry: ReturnType<typeof fix>) => ({
    fixId: entry.fixId,
    questionId: entry.questionId,
    at: entry.at,
    reason: entry.reason,
  });
  expect(response.json()).toEqual([
    {
      ...summary(exam),
      title: "合成试卷 第 7 题",
      field: "stem",
      before: "求 $x^3$",
      after: "求 $x^2$",
      status: "active",
    },
    {
      ...summary(deleted),
      title: "deleted",
      field: "answer",
      before: null,
      after: "$x=1$",
      status: "deleted",
    },
    {
      ...summary(book),
      title: "合成习题册 2-4",
      field: "options.A",
      before: "甲",
      after: "新甲",
      status: "undone",
    },
    {
      ...summary(later),
      title: "合成试卷 第 8 题",
      field: "analysis",
      before: "原解析",
      after: "AI 解析",
      status: "changed",
    },
  ]);

  sqlite.prepare("UPDATE questions SET stem = ? WHERE id = 'exam'").run(exam.before.stem);
  expect((await list()).json()[0].status).toBe("undone");
});

it("没有日志文件时返回空列表", async () => {
  const response = await list();
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual([]);
});
