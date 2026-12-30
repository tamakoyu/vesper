import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Database, migrate, openDatabase, SettingsRepo } from "@vesper/db";
import { MemorySecretStore } from "@vesper/models";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.ts";
import type { NoteDocument, NoteRename, NoteTree } from "./notes.ts";

const token = "notes-fixture";
const headers = { "x-vesper-token": token, host: "127.0.0.1:4321" };
const api = "/api/notes";
const prefix = "\uFEFF---\r\n# 原样保留\r\ntags: [测试, 高数]\r\ntitle: '不改 YAML'\r\n---\r\n";
const path = "数学/极限.md";
const other = "数学/习题.md";
const encoding = "utf8";
let dir: string;
let root: string;
let db: Database;
let app: FastifyInstance;
let vault: string;
let settings: SettingsRepo;

function put(name: string, body: string | Buffer) {
  writeFileSync(join(root, name), body);
}
function get(name: string) {
  return readFileSync(join(root, name), encoding);
}
function url(endpoint: string, p = path) {
  return `${api}/${endpoint}?${new URLSearchParams({ vault, path: p })}`;
}
async function doc(p = path) {
  const res = await app.inject({ url: url("document", p), headers });
  expect(res.statusCode).toBe(200);
  return res.json<NoteDocument>();
}
async function search(q: string) {
  const res = await app.inject({
    url: `${api}/search?${new URLSearchParams({ q, vault })}`,
    headers,
  });
  expect(res.statusCode).toBe(200);
  return res.json<{ path: string; snippet: string }[]>().map((r) => r.path);
}
async function start(configured = true) {
  if (configured) await settings.set("notes.vaultPath", root);
  const result = await createApp({
    database: db,
    secrets: new MemorySecretStore(),
    token,
    dataDir: dir,
  });
  app = result.fastify;
  const tree = await app.inject({ url: `${api}/tree`, headers });
  expect(tree.statusCode).toBe(200);
  const resultTree = tree.json<NoteTree>();
  vault = resultTree.id;
  return resultTree;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vesper-notes-c4-"));
  root = join(dir, "合成 Obsidian");
  mkdirSync(join(root, "数学"), { recursive: true });
  db = openDatabase(":memory:");
  migrate(db.sqlite);
  settings = new SettingsRepo(db.db);
});
afterEach(async () => {
  await app?.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("C4 笔记库", () => {
  it("扫描中文和子目录，索引中文长短词，保留 YAML 与 CRLF，识别别名和标题的双链", async () => {
    put(path, `${prefix}## 第一节\r\n连续函数极限定理\r\n`);
    put(other, "[[极限|复习这节]]、[[数学/极限#第一节]]\n");
    for (const hidden of [".git", ".obsidian", ".trash"]) {
      mkdirSync(join(root, hidden));
      put(`${hidden}/隐藏.md`, "连续函数");
    }
    mkdirSync(join(root, "附件目录"));
    put("附件目录/附件.png", Buffer.from([137, 80, 78, 71]));
    const tree = await start();
    expect(new Set(tree.paths)).toEqual(new Set([path, other]));
    expect(await search("连续函数")).toEqual([path]);
    expect(await search("极限")).toEqual([path, other]);
    expect(await search("连续函数 极限")).toEqual([path]);
    expect(await search("%_")).toEqual([]);
    const backlinks = await app.inject({ url: url("backlinks"), headers });
    expect(backlinks.json()).toEqual([expect.objectContaining({ path: other })]);
    const opened = await doc("数学\\极限.md");
    expect(opened).toMatchObject({ path, prefix, body: "## 第一节\r\n连续函数极限定理\r\n" });
    const res = await app.inject({
      method: "PUT",
      url: `${api}/document`,
      headers,
      payload: { vault, path, version: opened.version, body: "## 第一节\n泰勒公式示例\n" },
    });
    expect(res.statusCode).toBe(200);
    expect(get(path)).toBe(`${prefix}## 第一节\r\n泰勒公式示例\r\n`);
    expect(readdirSync(join(root, "数学")).sort()).toEqual(["习题.md", "极限.md"]);
    expect(await search("泰勒公式")).toEqual([path]);
    expect(await search("连续函数")).toEqual([]);
    const attachment = await app.inject({ url: `${url("image", "附件.png")}&wiki=1`, headers });
    expect(attachment.statusCode).toBe(200);
    expect(attachment.headers["content-type"]).toBe("image/png");
    expect(attachment.rawPayload).toEqual(Buffer.from([137, 80, 78, 71]));
  });

  it("SQLite 只有 unicode61 时用 LIKE 查中文子串", async () => {
    db.sqlite.exec(`DROP TABLE notes_fts;
      CREATE VIRTUAL TABLE notes_fts USING fts5(path UNINDEXED, title, body, tokenize = 'unicode61')`);
    put(path, "连续函数极限定理");
    await start();
    expect(await search("连续函数")).toEqual([path]);
    expect(await search("定理")).toEqual([path]);
  });

  it("外部修改冲突，即使恢复时间戳也检查哈希；监听独立于读取更新索引", async () => {
    put(path, "旧版关键词");
    await start();
    const opened = await doc();
    const times = statSync(join(root, path));
    put(path, "外部关键词");
    utimesSync(join(root, path), times.atime, times.mtimeMs / 1000);
    const res = await app.inject({
      method: "PUT",
      url: `${api}/document`,
      headers,
      payload: { vault, path, version: opened.version, body: "本地关键词" },
    });
    expect(res.statusCode).toBe(409);
    expect(get(path)).toBe("外部关键词");
    await vi.waitFor(async () => expect(await search("外部关键词")).toEqual([path]), {
      timeout: 3000,
    });
    expect(await search("旧版关键词")).toEqual([]);
    expect((await doc()).body).toBe("外部关键词");
    const now = await doc();
    // 即使正文相同，修改时间变了也要拒绝旧版本。
    utimesSync(join(root, path), times.atime, Date.now() / 1000 + 1);
    const timeConflict = await app.inject({
      method: "PUT",
      url: `${api}/document`,
      headers,
      payload: { vault, path, version: now.version, body: "本地关键词" },
    });
    expect(timeConflict.statusCode).toBe(409);
    rmSync(join(root, path));
    await vi.waitFor(async () => expect(await search("外部关键词")).toEqual([]), { timeout: 3000 });
    expect(await doc()).toBeNull();
  });

  it("改名连带改准确指向的双链，撤销恢复原文件字节", async () => {
    const links =
      "[[极限|别名]] [[极限#第一节]] [[数学/极限.md#第一节|目录]]\r\n`[[极限]]`\r\n~~~md\r\n[[极限]]\r\n~~~\r\n";
    put(path, `${prefix}## 第一节\r\n[[极限#第一节]]\r\n`);
    put(other, prefix + links);
    put("极限.md", "重名的笔记");
    put("总览.md", "[[极限]] [[数学/极限]]");
    await start();
    const rename = await app.inject({
      method: "POST",
      url: `${api}/rename`,
      headers,
      payload: { vault, path, version: (await doc()).version, name: "函数极限" },
    });
    expect(rename.statusCode, rename.body).toBe(200);
    const result = rename.json<NoteRename>();
    expect(result.links).toBe(5);
    expect(get(other)).toBe(
      prefix +
        links
          .replace("[[极限|", "[[函数极限|")
          .replace("[[极限#", "[[函数极限#")
          .replace("[[数学/极限.md", "[[数学/函数极限.md"),
    );
    expect(get("总览.md")).toBe("[[极限]] [[数学/函数极限]]");
    expect(get(result.note.path)).toBe(`${prefix}## 第一节\r\n[[函数极限#第一节]]\r\n`);
    const undo = await app.inject({
      method: "POST",
      url: `${api}/rename/undo`,
      headers,
      payload: { vault, undo: result.undo },
    });
    expect(undo.statusCode, undo.body).toBe(200);
    expect(get(path)).toBe(`${prefix}## 第一节\r\n[[极限#第一节]]\r\n`);
    expect(get(other)).toBe(prefix + links);
    expect(get("总览.md")).toBe("[[极限]] [[数学/极限]]");
    expect(await doc(result.note.path)).toBeNull();
  });

  it("根目录笔记改成与子目录同名时，更新双链仍指向原目标", async () => {
    put("旧名.md", "根目录正文");
    put(path, "同名的子目录笔记");
    put(other, "[[旧名]] [[../旧名#本节|目录]] [[极限]]");
    await start();
    const original = await doc("旧名.md");
    const rename = await app.inject({
      method: "POST",
      url: `${api}/rename`,
      headers,
      payload: { vault, path: original.path, version: original.version, name: "极限" },
    });
    expect(rename.statusCode, rename.body).toBe(200);
    expect(get(other)).toBe("[[../极限]] [[../极限#本节|目录]] [[极限]]");
    const rootLinks = await app.inject({ url: url("backlinks", "极限.md"), headers });
    expect(rootLinks.json()).toEqual([expect.objectContaining({ path: other })]);
  });

  it("撤销不会覆盖后来对相关笔记的编辑", async () => {
    put(path, "正文");
    put(other, "[[极限]]");
    await start();
    const rename = await app.inject({
      method: "POST",
      url: `${api}/rename`,
      headers,
      payload: { vault, path, version: (await doc()).version, name: "改名" },
    });
    const result = rename.json<NoteRename>();
    put(other, "随后改了 [[改名]]");
    const undo = await app.inject({
      method: "POST",
      url: `${api}/rename/undo`,
      headers,
      payload: { vault, undo: result.undo },
    });
    expect(undo.statusCode).toBe(409);
    expect(get(other)).toBe("随后改了 [[改名]]");
    expect(get(result.note.path)).toBe("正文");
  });

  it("拒绝路径穿越、绝对路径、保留目录及符号链接，内置库新建后移入 .trash", async () => {
    const tree = await start(false);
    root = join(dir, "notes");
    expect(tree.kind).toBe("内置");
    const outside = join(dir, "外部.md");
    writeFileSync(outside, "外部原文");
    symlinkSync(outside, join(root, "符号链接.md"), "file");
    symlinkSync(dir, join(root, "外部目录"), "junction");
    for (const unsafe of [
      "../外部.md",
      "目录\\..\\外部.md",
      "/外部.md",
      "C:\\外部.md",
      "\\\\share\\外部.md",
      ".obsidian/配置.md",
      "符号链接.md",
      "外部目录/外部.md",
    ]) {
      const get = await app.inject({ url: url("document", unsafe), headers });
      const post = await app.inject({
        method: "POST",
        url: `${api}/document`,
        headers,
        payload: { vault, path: unsafe, source: "被改了" },
      });
      expect(get.statusCode, unsafe).toBe(400);
      expect(post.statusCode, unsafe).toBe(400);
    }
    const newPath = "新目录\\中文.md";
    const create = await app.inject({
      method: "POST",
      url: `${api}/document`,
      headers,
      payload: { vault, path: newPath, source: "新笔记" },
    });
    expect(create.statusCode).toBe(200);
    expect(create.json<NoteDocument>().path).toBe("新目录/中文.md");
    const deleted = await app.inject({
      method: "DELETE",
      url: `${api}/document`,
      headers,
      payload: { vault, path: newPath, version: create.json<NoteDocument>().version },
    });
    expect(deleted.statusCode).toBe(200);
    const trash = readdirSync(join(root, ".trash"))[0];
    expect(get(`.trash/${trash}/新目录/中文.md`)).toBe("新笔记");
    expect(await search("新笔记")).toEqual([]);
    expect(readFileSync(outside, encoding)).toBe("外部原文");
  });

  it("只有在 Obsidian 仓库里的笔记库才用 Obsidian 打开，选了子文件夹也算", async () => {
    await start();
    const info = async () =>
      (await app.inject({ url: `${api}/settings`, headers })).json<{ opensInObsidian: boolean }>()
        .opensInObsidian;
    expect(await info()).toBe(false);
    mkdirSync(join(root, "..", ".obsidian"));
    expect(await info()).toBe(true);
  });

  it("换库后不返回旧索引，也拒绝旧笔记库的写入", async () => {
    put(path, "旧文件夹");
    await start();
    const oldId = vault;
    await app.inject({
      method: "PUT",
      url: `${api}/settings`,
      headers,
      payload: { vaultPath: "" },
    });
    const tree = (await app.inject({ url: `${api}/tree`, headers })).json<NoteTree>();
    vault = tree.id;
    expect(tree.paths).toEqual([]);
    expect(await search("旧文件夹")).toEqual([]);
    const late = await app.inject({
      method: "POST",
      url: `${api}/document`,
      headers,
      payload: { vault: oldId, path: "过期请求.md" },
    });
    expect(late.statusCode).toBe(409);
    expect(get(path)).toBe("旧文件夹");
  });
});

it("附件下的讲解图可以按文件名打开，不混进笔记列表", async () => {
  const name = "夕星图-0123456789.png";
  const png = Buffer.from([137, 80, 78, 71]);
  mkdirSync(join(root, "附件"));
  put(`附件/${name}`, png);
  put(path, `![[${name}|584]]\n\n图注`);
  expect((await start()).paths).toEqual([path]);
  const res = await app.inject({ url: `${url("image", name)}&wiki=1`, headers });
  expect(res.rawPayload).toEqual(png);
});
