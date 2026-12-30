import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SessionEngine } from "@vesper/agent";
import { migrate, openDatabase, SettingsRepo } from "@vesper/db";
import { MemorySecretStore } from "@vesper/models";
import { afterEach, expect, it, vi } from "vitest";
import { noteHistory } from "../../../agent/src/note-session.ts";
import { hashText } from "../../../agent/src/notes.ts";
import { readZip, writeZip } from "../../../agent/src/study/zip.ts";
import { createApp } from "../app.ts";
import { recoverTransfer } from "./recovery.ts";
import { decrypt } from "./secrets.ts";
import { safePath, sizeLimit, space } from "./zip.ts";

function entry(entries: ReturnType<typeof readZip>, name: string) {
  const read = entries.get(name);
  if (!read) throw new Error("缺少测试条目");
  return read();
}
const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup.length = 0;
});
function temp() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "vesper-transfer-")));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const password = "试验密码abcdefgh",
  key = "secret-api-plain",
  oauth = "secret-oauth-plain";
const digest = (b: Buffer) => createHash("sha256").update(b).digest("hex");
async function device(source = false, relaunch?: () => void) {
  const dataDir = temp(),
    vault = join(dataDir, "合成笔记"),
    filesDir = join(dataDir, "files");
  mkdirSync(filesDir);
  const database = openDatabase(join(dataDir, "vesper.db")),
    db = database.sqlite;
  migrate(db);
  const settings = new SettingsRepo(database.db),
    secrets = new MemorySecretStore();
  await secrets.set("credential.login", JSON.stringify({ type: "oauth", access: oauth }));
  await secrets.set(
    "credentials.index",
    JSON.stringify({ login: "oauth", ...(source ? { test: "api_key" } : {}) }),
  );
  await secrets.set("device.id", source ? "from-device" : "local-device");
  await settings.set("ipad.lan", { enabled: !source });
  if (source) {
    await secrets.set("credential.test", JSON.stringify({ type: "api_key", key }));
    await secrets.set("momo.token", "secret-momo-plain");
    mkdirSync(join(vault, ".obsidian"), { recursive: true });
    writeFileSync(join(vault, ".obsidian", "app.json"), "{}");
    writeFileSync(join(vault, "行列式.md"), "笔记");
    for (const name of [".git", ".trash", "node_modules"]) {
      mkdirSync(join(vault, name));
      writeFileSync(join(vault, name, "ignored"), "不带");
    }
    writeFileSync(join(vault, ".DS_Store"), "忽略");
    if (process.platform !== "win32") symlinkSync(filesDir, join(vault, "链接"));
    mkdirSync(join(filesDir, "note-backups"));
    writeFileSync(join(filesDir, "note-backups", "旧.md"), "备份");
    writeFileSync(join(filesDir, "图.png"), "合成png");
    await settings.set("notes.vaultPath", vault);
    await settings.set("learnharness.settings", {
      vaultPath: vault,
      papersPath: "secret-path",
      other: true,
    });
    await settings.set("models.catalogStatus", { error: "secret-status" });
    await settings.set("appearance", { theme: "测试" });
    await settings.set("onboarding.status", "completed");
    await settings.set("exam.date", "2027-12-20");
    await settings.set("study.timer", false);
    await settings.set("models.slots", { main: { provider: "custom-x", model: "example" } });
    for (const name of ["papers.path", "usage.quota.test", "release.seenVersion"])
      await settings.set(name, "secret-status");
    db.exec(`INSERT INTO sessions(id,title,updated_at,timer) VALUES('s','未完',1,'{"extra":10}');
 INSERT INTO messages(id,session_id,seq,role,parts) VALUES('m','s',1,'tool','[{"type":"tool_result","name":"notes_read","noteVault":"${hashText(vault)}","output":{"path":"行列式.md","version":"v1","start":1,"正文":"笔记"},"text":"${hashText(vault)}"}]');
 INSERT INTO messages(id,session_id,seq,role,parts) VALUES('r','s',0,'assistant','[{"noteReceipt":{"unit":"u","cost":1,"refs":[{"key":"${hashText(`${vault}\0行列式.md`)}","version":"receipt"}]}}]');
 INSERT INTO widgets(id,session_id,message_id,kind,payload,status) VALUES('w','s','m','choice','{}','pending');
 INSERT INTO study_time(id,session_id,started_at,ended_at,seconds) VALUES('t','s',1,2,1);
 INSERT INTO questions(id,subject,source,type,stem,adapted_from) VALUES('q','数学','bank','choice','题干',null),('q2','数学','ai','choice','改编','q');
 INSERT INTO ink(id,strokes,width,height) VALUES('i','[[1,2]]',2,3);
 INSERT INTO answer_events(id,question_id,at,result,context,ink_id) VALUES('a','q',1,'wrong','session','i');
 INSERT INTO mistakes(id,question_id,state,due,stability,fsrs_difficulty) VALUES('e','q','new',1,1,1);
 INSERT INTO ipad_devices VALUES('p','平板','pair-private',1,1);
 INSERT INTO jobs(id,kind,status,updated_at) VALUES('j','test','pending',1)`);
  }
  const app = await createApp({
    database,
    filesDir,
    dataDir,
    secrets,
    dev: true,
    token: "local",
    ...(relaunch ? { relaunch } : {}),
    release: { current: "1.2.3" },
    setupPaths: { documentsDir: dataDir, obsidianConfig: join(dataDir, "unused") },
  });
  let closed = false;
  async function close() {
    if (!closed) {
      closed = true;
      await app.fastify.close();
      database.close();
    }
  }
  cleanup.push(close);
  const id = randomUUID();
  const call = (
    path: string,
    payload: Buffer | Record<string, unknown> = {},
    method: "GET" | "POST" | "DELETE" = "POST",
  ) =>
    app.fastify.inject({
      url: `/api/transfer${path ? `/${path}` : ""}`,
      method,
      headers: {
        host: "localhost",
        "x-vesper-token": "local",
        "x-transfer-id": id,
        ...(Buffer.isBuffer(payload) ? { "content-type": "application/octet-stream" } : {}),
      },
      ...(method === "POST" ? { payload } : {}),
    });
  async function pack(options: Record<string, unknown> = {}) {
    const folder = temp();
    const result = await call("export", { folder, ...options });
    expect(result.statusCode, result.body).toBe(200);
    const { path } = result.json();
    expect(path).toMatch(/夕星迁移-\d{4}-\d\d-\d\d\.vesper$/);
    expect(readdirSync(folder)).toEqual([basename(path)]);
    expect(existsSync(join(dataDir, ".transfer"))).toBe(false);
    return readFileSync(path);
  }
  return { app, dataDir, db, database, settings, secrets, vault, call, pack, close, id };
}
it("跨设备逐表、逐文件往返，保留未答卡、断点、手写、计时、笔记和本机登录", async () => {
  const a = await device(true),
    b = await device();
  const drafts = {
    "vesper-essay-w": JSON.stringify({ text: "没答完", photos: [] }),
    "vesper-redo-e": JSON.stringify({ pick: "A", ink: [] }),
  };
  mkdirSync(join(a.dataDir, "logs"), { recursive: true });
  for (const file of ["app.jsonl", "paper-trace.jsonl.1"])
    writeFileSync(join(a.dataDir, "logs", file), "diagnostic-private");
  const zip = await a.pack({ notes: true, password, repeat: password, drafts });
  const entries = readZip(zip);
  const manifest = JSON.parse(entry(entries, "manifest.json").toString());
  expect(await decrypt(entry(entries, "secrets.enc"), password)).toEqual({
    providers: { test: key },
    momo: "secret-momo-plain",
  });
  expect(manifest).toMatchObject({
    format: "vesper-transfer",
    version: 1,
    appVersion: "1.2.3",
    vaultHash: hashText(a.vault),
    counts: { sessions: 1, questions: 2, answers: 1, mistakes: 1, notes: 2, images: 1 },
  });
  for (const fn of entries.values())
    for (const secret of [
      a.vault,
      password,
      key,
      oauth,
      "secret-momo-plain",
      "diagnostic-private",
      "from-device",
      "pair-private",
      "secret-path",
      "secret-status",
    ])
      expect(fn().includes(secret)).toBe(false);
  const target = join(b.dataDir, "夕星笔记");
  mkdirSync(target);
  writeFileSync(join(target, "keep"), "旧");
  const preview = await b.call("preview", zip);
  expect(preview.statusCode, preview.body).toBe(200);
  expect(preview.json()).toMatchObject({
    current: { sessions: 0 },
    target: `${target} 2`,
    secrets: true,
  });
  expect((await b.call("export", { folder: temp() })).statusCode).toBe(409);
  expect((await b.call("confirm", { password: "wrong" })).json().error).toBe("密码不对");
  expect(existsSync(join(b.dataDir, ".transfer", "state.json"))).toBe(false);
  expect(await b.secrets.get("credential.test")).toBeUndefined();
  expect((await b.call("confirm", { password })).json()).toMatchObject({ manual: true });
  expect(b.db.prepare("SELECT * FROM sessions").all()).toHaveLength(0);
  await b.close();
  const set = b.secrets.set.bind(b.secrets);
  const interrupt = vi.spyOn(b.secrets, "set").mockImplementation(async (name, value) => {
    if (name === "credentials.index") throw new Error("模拟系统存储暂不可写");
    await set(name, value);
  });
  await expect(recoverTransfer(b.dataDir, b.secrets)).rejects.toThrow("暂存密钥写入失败");
  interrupt.mockRestore();
  await recoverTransfer(b.dataDir, b.secrets);
  const restored = openDatabase(join(b.dataDir, "vesper.db"));
  cleanup.push(() => restored.close());
  const db = restored.sqlite,
    settings = new SettingsRepo(restored.db);
  for (const { name } of a.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()) {
    if (["settings", "messages", "jobs", "ipad_devices", "notes"].includes(String(name))) continue;
    const query = `SELECT * FROM "${name}"`;
    expect(db.prepare(query).all(), String(name)).toEqual(a.db.prepare(query).all());
  }
  for (const table of ["jobs", "ipad_devices"])
    expect(db.prepare(`SELECT * FROM ${table}`).all()).toEqual([]);
  expect(await settings.all()).toMatchObject({
    "notes.vaultPath": `${target} 2`,
    "ipad.lan": { enabled: true },
    "learnharness.settings": { other: true },
    appearance: { theme: "测试" },
    "onboarding.status": "completed",
    "exam.date": "2027-12-20",
    "study.timer": false,
    "models.slots": { main: { provider: "custom-x", model: "example" } },
  });
  expect(
    JSON.parse(String(db.prepare("SELECT parts FROM messages").get()?.parts))[0],
  ).toMatchObject({ noteVault: hashText(`${target} 2`), text: hashText(a.vault) });
  expect(noteHistory(restored, "s", `${target} 2`).versionOf("行列式.md")).toBe("v1");
  expect(noteHistory(restored, "s", `${target} 2`).refs[0]?.key).toBe(
    hashText(`${target} 2\0行列式.md`),
  );
  expect(readFileSync(join(target, "keep"), "utf8")).toBe("旧");
  for (const file of manifest.files)
    if (/^(files|notes)\//.test(file.path))
      expect(
        digest(readFileSync(join(b.dataDir, file.path.replace(/^notes\//, "夕星笔记 2/")))),
      ).toBe(file.sha256);
  expect(await b.secrets.get("credential.test")).toContain(key);
  expect(await b.secrets.get("credential.login")).toContain(oauth);
  expect(await b.secrets.get("momo.token")).toBe("secret-momo-plain");
  expect(await b.secrets.get("device.id")).toBe("local-device");
  const app = await createApp({
    dataDir: b.dataDir,
    database: restored,
    secrets: b.secrets,
    dev: true,
    token: "x",
  });
  cleanup.push(() => app.fastify.close());
  const notice = async () =>
    app.fastify.inject({
      url: "/api/transfer/notice",
      method: "POST",
      headers: { host: "localhost", "x-vesper-token": "x" },
    });
  expect((await notice()).json()).toMatchObject({
    openModels: true,
    drafts,
    exportedAt: manifest.exportedAt,
  });
  expect((await notice()).body).toBe("null");
  expect(db.prepare("SELECT path FROM notes WHERE vault IS NOT NULL").all()).toEqual([
    { path: "行列式.md" },
  ]);
  expect(db.prepare("SELECT body FROM notes_fts WHERE path='行列式.md'").get()?.body).toContain(
    "笔记",
  );
}, 15000);
it("默认不带密钥，可跳过解密，没带笔记时保留本机设置", async () => {
  const a = await device(true),
    b = await device();
  const zip = readZip(await a.pack());
  expect(zip.has("secrets.enc")).toBe(false);
  for (const f of zip.values())
    for (const s of [key, oauth, "secret-momo-plain"]) expect(f().includes(s)).toBe(false);
  await b.settings.set("notes.vaultPath", b.vault);
  const enc = await a.pack({ password, repeat: password });
  expect((await b.call("preview", enc)).statusCode).toBe(200);
  expect((await b.call("confirm", { skipSecrets: true })).statusCode).toBe(200);
  await b.close();
  await recoverTransfer(b.dataDir, b.secrets);
  expect(await b.secrets.get("credential.test")).toBeUndefined();
  const db = new DatabaseSync(join(b.dataDir, "vesper.db"));
  expect(db.prepare("SELECT value FROM settings WHERE key='notes.vaultPath'").get()?.value).toBe(
    JSON.stringify(b.vault),
  );
  db.close();
});
it("拒绝截断、哈希错误、越界、多余文件、清单大小不符和未知迁移", async () => {
  const a = await device(true),
    b = await device(),
    zip = await a.pack();
  expect((await b.call("preview", zip.subarray(0, -1))).statusCode).toBe(400);
  for (const kind of ["hash", "extra", "size", "../evil", "/bad", "C:/abs", "a\\b", "future"]) {
    const entries = readZip(zip),
      m = JSON.parse(entry(entries, "manifest.json").toString());
    if (kind === "size") m.files[0].size++;
    else if (kind === "hash") m.files[0].sha256 = "0".repeat(64);
    else if (kind === "future") {
      const file = join(temp(), "future.db");
      writeFileSync(file, entry(entries, "vesper.db"));
      const db = new DatabaseSync(file);
      db.exec("INSERT INTO _migrations VALUES('9999',1)");
      db.close();
      const bytes = readFileSync(file);
      entries.set("vesper.db", () => bytes);
      Object.assign(
        m.files.find((f: { path: string }) => f.path === "vesper.db"),
        { size: bytes.length, sha256: digest(bytes) },
      );
    } else entries.set(`files/${kind}`, () => Buffer.from("x"));
    entries.set("manifest.json", () => Buffer.from(JSON.stringify(m)));
    const response = await b.call(
      "preview",
      writeZip([...entries].map(([name, f]) => ({ name, data: f() }))),
    );
    expect(response.statusCode, kind).toBe(400);
    if (kind === "future")
      expect(response.body).toContain("这个文件来自更新的夕星（1.2.3），请先更新这台设备");
  }
});

it("启动时每次移动和写标记后中断，都能自动完成，备份含原 WAL 和附件", async () => {
  const a = await device(true),
    b = await device();
  b.db.exec("INSERT INTO sessions(id,title,updated_at) VALUES('old','旧',1)");
  writeFileSync(join(b.dataDir, "files", "old"), "旧图");
  expect((await b.call("preview", await a.pack())).statusCode).toBe(200);
  expect((await b.call("confirm")).statusCode).toBe(200);
  const base = join(temp(), "base");
  cpSync(b.dataDir, base, { recursive: true });
  const steps: string[] = [];
  await recoverTransfer(base, b.secrets, (label) => steps.push(label));
  expect(steps).toContain("备份 vesper.db-wal");
  for (const label of steps) {
    const dir = join(temp(), "data");
    cpSync(b.dataDir, dir, { recursive: true });
    await expect(
      recoverTransfer(dir, b.secrets, (s) => {
        if (s === label) throw new Error("断电");
      }),
    ).rejects.toThrow("断电");
    await recoverTransfer(dir, b.secrets);
    await recoverTransfer(dir, b.secrets);
    const name = readdirSync(dir).find((n) => n.startsWith("before-transfer-"));
    if (!name) throw new Error("没有备份");
    const backup = join(dir, name);
    for (const [root, title, file, content] of [
      [dir, "未完", "图.png", "合成png"],
      [backup, "旧", "old", "旧图"],
    ] as const) {
      const db = new DatabaseSync(join(root, "vesper.db"));
      expect(db.prepare("SELECT title FROM sessions").get()?.title, label).toBe(title);
      db.close();
      expect(readFileSync(join(root, "files", file), "utf8")).toBe(content);
    }
  }
});
it("升级失败回退，回退本身可中断，原因只提示一次", async () => {
  const a = await device(true),
    b = await device();
  writeFileSync(join(b.dataDir, "files", "old"), "旧图");
  b.db.exec("INSERT INTO sessions(id,title,updated_at) VALUES('old','旧',1)");
  await b.call("preview", await a.pack());
  await b.call("confirm");
  await b.close();
  const broken = new DatabaseSync(join(b.dataDir, ".transfer", "stage", "vesper.db"));
  broken.exec("DELETE FROM _migrations WHERE tag='0015_weekly'");
  broken.close();
  for (const label of [
    "rollback",
    "移走 files",
    "restore",
    "恢复 vesper.db",
    "恢复 files",
    "finish",
  ]) {
    await expect(
      recoverTransfer(b.dataDir, b.secrets, (s) => {
        if (s === label) throw new Error("中断");
      }),
    ).rejects.toThrow("中断");
  }
  await recoverTransfer(b.dataDir, b.secrets);
  const db = openDatabase(join(b.dataDir, "vesper.db"));
  expect(db.sqlite.prepare("SELECT title FROM sessions").get()?.title).toBe("旧");
  expect(readFileSync(join(b.dataDir, "files", "old"), "utf8")).toBe("旧图");
  const app = await createApp({
    dataDir: b.dataDir,
    database: db,
    secrets: b.secrets,
    token: "x",
    dev: true,
  });
  const notice = async () =>
    app.fastify.inject({
      url: "/api/transfer/notice",
      method: "POST",
      headers: { host: "localhost", "x-vesper-token": "x" },
    });
  expect((await notice()).body).toContain("0015_weekly");
  expect((await notice()).body).toBe("null");
  await app.fastify.close();
  db.close();
});
it("旧库先在暂存目录升级，取消后不替换", async () => {
  const a = await device(true),
    b = await device();
  const entries = readZip(await a.pack()),
    m = JSON.parse(entry(entries, "manifest.json").toString());
  const file = join(temp(), "old.db");
  writeFileSync(file, entry(entries, "vesper.db"));
  const db = new DatabaseSync(file);
  db.exec(
    "DELETE FROM _migrations WHERE tag='0015_weekly'; DROP TABLE study_logs; DROP TABLE momo_days; DROP TABLE weekly_reviews",
  );
  db.close();
  const bytes = readFileSync(file);
  m.migrations.pop();
  Object.assign(
    m.files.find((f: { path: string }) => f.path === "vesper.db"),
    { size: bytes.length, sha256: digest(bytes) },
  );
  entries.set("vesper.db", () => bytes);
  entries.set("manifest.json", () => Buffer.from(JSON.stringify(m)));
  const response = await b.call(
    "preview",
    writeZip([...entries].map(([name, f]) => ({ name, data: f() }))),
  );
  expect(response.statusCode, response.body).toBe(200);
  const stage = new DatabaseSync(join(b.dataDir, ".transfer", "stage", "vesper.db"));
  expect(stage.prepare("SELECT * FROM weekly_reviews").all()).toEqual([]);
  stage.close();
  expect((await b.call("", {}, "DELETE")).statusCode).toBe(200);
  expect(existsSync(join(b.dataDir, ".transfer"))).toBe(false);
  expect(b.db.prepare("SELECT * FROM sessions").all()).toEqual([]);
});
it.each(["command", "send"] as const)("正在整理笔记或回复时拒绝确认（%s）", async (method) => {
  const a = await device(true),
    b = await device();
  b.db.exec("INSERT INTO sessions(id,title,updated_at) VALUES('old','旧',1)");
  expect((await b.call("preview", await a.pack())).statusCode).toBe(200);
  let finish = () => {};
  const wait = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const mock = vi.spyOn(SessionEngine.prototype, method).mockImplementation(async function* () {
    await wait;
    yield { type: "error" as const, message: "测试结束" };
  });
  const ws = await b.app.fastify.injectWS("/api/ws", {
    headers: { host: "localhost", "x-vesper-token": "local" },
  });
  try {
    ws.send(
      JSON.stringify({
        requestId: "q2",
        sessionId: "old",
        ...(method === "send"
          ? { type: "chat.send", text: "合成" }
          : { type: "session.command", command: "note" }),
      }),
    );
    await vi.waitFor(() => expect(mock).toHaveBeenCalled());
    const response = await b.call("confirm");
    expect(response.statusCode).toBe(409);
    expect(response.body).toContain("整理笔记");
    expect(existsSync(join(b.dataDir, ".transfer", "state.json"))).toBe(false);
  } finally {
    finish();
    mock.mockRestore();
    ws.close();
  }
});
it("导出写进选好的文件夹，同名不覆盖，不能存的位置说明原因，失败写明停在哪一步且不留半截文件", async () => {
  const a = await device(true),
    folder = temp();
  const first = (await a.call("export", { folder })).json().path;
  const before = readFileSync(first);
  const second = (await a.call("export", { folder })).json().path;
  expect(basename(second)).toBe(basename(first).replace(".vesper", " 2.vesper"));
  expect(readFileSync(first).equals(before)).toBe(true);
  for (const [options, error] of [
    [{}, "请选择保存位置"],
    [{ folder: "相对路径" }, "请选择保存位置"],
    [{ folder: join(folder, "没有") }, "找不到这个文件夹"],
    [{ folder: join(a.dataDir, "files") }, "夕星自己的数据文件夹"],
  ] as const) {
    const result = await a.call("export", options);
    expect(result.statusCode).toBe(400);
    expect(result.json().error).toContain(error);
  }
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const broken = vi.spyOn(Date.prototype, "toISOString").mockImplementation(() => {
    throw Object.assign(new Error("合成错误"), { code: "EBUSY" });
  });
  // 日期在开始打包前也要用一次，只让清单那次失败。
  broken.mockImplementationOnce(() => "2026-12-23T00:00:00.000Z");
  const failed = await a.call("export", { folder });
  broken.mockRestore();
  expect(failed.json().error).toBe("迁移失败，停在「正在打包 · 数据库」（EBUSY）");
  expect(log).toHaveBeenCalledOnce();
  log.mockRestore();
  expect(readdirSync(folder)).toHaveLength(2);
  expect(existsSync(join(a.dataDir, ".transfer"))).toBe(false);
});
it.skipIf(process.platform === "win32")("笔记读不出时说是哪一篇，不留半截文件", async () => {
  const a = await device(true),
    folder = temp(),
    note = join(a.vault, "行列式.md");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  chmodSync(note, 0o000);
  try {
    const result = await a.call("export", { folder, notes: true });
    expect(result.statusCode).toBe(400);
    expect(result.json().error).toContain("读不出笔记库里的「行列式.md」（EACCES）");
    expect(readdirSync(folder)).toEqual([]);
    // 不带笔记库时不受影响。
    expect((await a.call("export", { folder })).statusCode).toBe(200);
  } finally {
    chmodSync(note, 0o600);
    log.mockRestore();
  }
});
it("笔记库里不能放导出文件", async () => {
  const a = await device(true);
  // 笔记库挪到数据目录外面，才走得到这条检查。
  const vault = temp();
  await a.settings.set("notes.vaultPath", vault);
  const result = await a.call("export", { folder: vault, notes: true });
  expect(result.json().error).toContain("保存位置在笔记库里");
  expect(readdirSync(vault)).toEqual([]);
});
it("报告 Windows 文件名和大小限制，拒绝符号链接、截断和密文以外的无效参数", async () => {
  for (const name of ["notes/CON.txt", "files/a?.png", "notes/末尾.", "notes/a:b"])
    expect(() => safePath(name, true)).toThrow(name);
  expect(() => sizeLimit(2 ** 32)).toThrow("4 GB");
  expect(() => space(temp(), Number.MAX_SAFE_INTEGER)).toThrow("磁盘空间不足");
  const a = await device(true),
    b = await device();
  for (const [password, repeat] of [
    ["123", "123"],
    ["12345678", "12345679"],
  ]) {
    const result = await a.call("export", { folder: temp(), password, repeat });
    expect(result.statusCode).toBe(400);
    expect(result.body).not.toContain(password);
  }
  const zip = Buffer.from(await a.pack());
  const central = zip.readUInt32LE(zip.length - 6);
  zip.writeUInt16LE(0xa1ff, central + 40);
  expect((await b.call("preview", zip)).body).toContain("符号链接");
});
it("超过普通上传上限后仍可流式预览，确认前取消会清掉笔记和暂存密钥", async () => {
  const a = await device(true),
    b = await device();
  writeFileSync(join(a.dataDir, "files", "大图.jpg"), Buffer.alloc(3 * 1024 * 1024));
  const zip = await a.pack({ notes: true, password, repeat: password });
  expect(zip.length).toBeGreaterThan(2 * 1024 * 1024);
  expect((await b.call("preview", zip)).statusCode).toBe(200);
  const set = b.secrets.set.bind(b.secrets);
  const pause = vi.spyOn(b.secrets, "set").mockImplementation(async (name, value) => {
    await set(name, value);
    if (name.startsWith("transfer.")) expect((await b.call("", {}, "DELETE")).statusCode).toBe(200);
  });
  expect((await b.call("confirm", { password })).statusCode).toBe(400);
  pause.mockRestore();
  expect((await b.secrets.keys()).some((k) => k.startsWith("transfer."))).toBe(false);
  expect(
    readdirSync(b.dataDir).filter((n) => n.startsWith(".vesper-notes-") || n === ".transfer"),
  ).toEqual([]);
  await b.close();
  await recoverTransfer(b.dataDir, b.secrets);
  expect(existsSync(join(b.dataDir, "files", "大图.jpg"))).toBe(false);
});
it("确认后才通知桌面重启，所选空目录在重启前被占用则回退且不改该目录", async () => {
  const relaunch = vi.fn();
  const a = await device(true),
    b = await device(false, relaunch);
  const zip = await a.pack({ notes: true });
  expect((await b.call("preview", zip)).statusCode).toBe(200);
  const path = join(temp(), "笔记");
  mkdirSync(path);
  expect((await b.call("target", { path })).json()).toEqual({ target: path });
  expect(relaunch).not.toHaveBeenCalled();
  expect((await b.call("confirm")).json()).toEqual({ manual: false });
  expect(relaunch).toHaveBeenCalledOnce();
  writeFileSync(join(path, "原件"), "不动");
  await b.close();
  await recoverTransfer(b.dataDir, b.secrets);
  expect(readdirSync(path)).toEqual(["原件"]);
  expect(readFileSync(join(path, "原件"), "utf8")).toBe("不动");
  expect(readdirSync(join(b.dataDir, "files"))).toEqual([]);
  const backup = readdirSync(b.dataDir).find((n) => n.startsWith("before-transfer-"));
  expect(backup && existsSync(join(b.dataDir, backup, "vesper.db"))).toBe(true);
});

it("没选位置时导出内置笔记库，导入后成为新设备的笔记库，读过的记录仍对得上", async () => {
  const a = await device();
  expect((await a.call("options", {}, "GET")).json().vault).toBe(false);
  const vault = join(a.dataDir, "notes");
  mkdirSync(join(vault, "数学"), { recursive: true });
  mkdirSync(join(vault, ".trash"));
  writeFileSync(join(vault, "数学", "行列式.md"), "内置笔记");
  writeFileSync(join(vault, ".trash", "旧.md"), "不带");
  a.db.exec(`INSERT INTO sessions(id,title,updated_at) VALUES('s','课',1);
 INSERT INTO messages(id,session_id,seq,role,parts) VALUES('m','s',1,'tool','[{"type":"tool_result","name":"notes_read","noteVault":"${hashText(vault)}","output":"x"}]')`);
  expect((await a.call("options", {}, "GET")).json().vault).toBe(true);
  const folder = temp();
  const done = await a.call("export", { folder, notes: true });
  expect(done.statusCode, done.body).toBe(200);

  const b = await device();
  const preview = await b.call("preview", readFileSync(done.json().path));
  expect(preview.statusCode, preview.body).toBe(200);
  expect(preview.json().counts.notes).toBe(1);
  const confirm = await b.call("confirm", { skipSecrets: true });
  expect(confirm.statusCode, confirm.body).toBe(200);
  await b.close();
  await recoverTransfer(b.dataDir, b.secrets);
  const target = join(b.dataDir, "夕星笔记");
  expect(readFileSync(join(target, "数学", "行列式.md"), "utf8")).toBe("内置笔记");
  expect(existsSync(join(target, ".trash"))).toBe(false);
  const restored = openDatabase(join(b.dataDir, "vesper.db"));
  cleanup.push(() => restored.close());
  expect(await new SettingsRepo(restored.db).get("notes.vaultPath")).toBe(target);
  expect(String(restored.sqlite.prepare("SELECT parts FROM messages").get()?.parts)).toContain(
    hashText(target),
  );
});

it("草稿讲解图随 files 导出，带笔记库才另带附件原图", async () => {
  const a = await device(true);
  const name = "夕星图-abcdef1234.png";
  const cache = `files/note-figures/${name}`;
  const saved = `notes/附件/${name}`;
  mkdirSync(join(a.dataDir, "files/note-figures"));
  mkdirSync(join(a.vault, "附件"));
  writeFileSync(join(a.dataDir, cache), "合成图");
  writeFileSync(join(a.vault, "附件", name), "合成图");
  for (const notes of [false, true]) {
    const archive = await a.pack({ notes });
    const entries = readZip(archive);
    expect(entry(entries, cache).toString()).toBe("合成图");
    expect(entries.has(saved)).toBe(notes);
    const b = await device();
    const preview = await b.call("preview", archive);
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json().counts.images).toBe(notes ? 3 : 2);
    const confirm = await b.call("confirm", { skipSecrets: true });
    expect(confirm.statusCode, confirm.body).toBe(200);
    await b.close();
    await recoverTransfer(b.dataDir, b.secrets);
    expect(readFileSync(join(b.dataDir, cache), "utf8")).toBe("合成图");
    const target = join(b.dataDir, "夕星笔记", "附件", name);
    if (notes) expect(readFileSync(target, "utf8")).toBe("合成图");
    else expect(existsSync(target)).toBe(false);
  }
});
