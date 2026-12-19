import {
  existsSync,
  linkSync,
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
import { dirname, join } from "node:path";
import { migrate, openDatabase, SettingsRepo } from "@vesper/db";
import { afterEach, beforeEach, expect, it } from "vitest";
import { prepareDemoData } from "./data.ts";

let root: string;
let realDir: string;
let vault: string;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "vesper-demo-test-")));
  realDir = join(root, "正式库");
  vault = join(root, "原笔记库");
  mkdirSync(realDir);
  mkdirSync(join(vault, ".obsidian"), { recursive: true });
  writeFileSync(join(vault, "合成笔记.md"), "# 合成笔记");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

async function withSettings<T>(dir: string, run: (settings: SettingsRepo) => Promise<T>) {
  const database = openDatabase(join(dir, "vesper.db"));
  try {
    migrate(database.sqlite);
    return await run(new SettingsRepo(database.db));
  } finally {
    database.close();
  }
}

it("从包含已提交 WAL 的正式库拷贝，清除笔记路径，只带数据和附件", async () => {
  const files = join(realDir, "files");
  mkdirSync(files);
  writeFileSync(join(files, "image.png"), "合成附件");
  writeFileSync(join(realDir, "secrets.json"), "合成密钥");
  const source = openDatabase(join(realDir, "vesper.db"));
  try {
    migrate(source.sqlite);
    const settings = new SettingsRepo(source.db);
    await settings.set("notes.vaultPath", vault);
    await settings.set("synthetic.wal", "保留");
    const filesBefore = readdirSync(realDir);
    const before = filesBefore
      .filter((file) => file.startsWith("vesper.db"))
      .map((file) => readFileSync(join(realDir, file)));
    const { dataDir } = await prepareDemoData({ realDir, tempRoot: root, realCopy: true });
    expect(readdirSync(realDir)).toEqual(filesBefore);
    expect(
      filesBefore
        .filter((file) => file.startsWith("vesper.db"))
        .map((file) => readFileSync(join(realDir, file))),
    ).toEqual(before);
    expect(await settings.get("notes.vaultPath")).toBe(vault);
    expect(readFileSync(join(dataDir, "files", "image.png"), "utf8")).toBe("合成附件");
    expect(existsSync(join(dataDir, "secrets.json"))).toBe(false);
    expect(await withSettings(dataDir, (copy) => copy.all())).toEqual({
      "onboarding.status": "skipped",
      "synthetic.wal": "保留",
    });
  } finally {
    source.close();
  }
});

it("复制笔记库，保留 .obsidian，阻止演示服务指回原库", async () => {
  symlinkSync(join(vault, "合成笔记.md"), join(vault, "链接.md"));
  const { dataDir, checkVaultPath } = await prepareDemoData({
    realDir,
    tempRoot: root,
    vaultCopy: vault,
  });
  const copy = await withSettings(dataDir, (settings) => settings.get<string>("notes.vaultPath"));
  expect(copy).toBeDefined();
  if (!copy) throw new Error("笔记库拷贝路径缺失");
  expect(dirname(copy)).toBe(dataDir);
  expect(existsSync(join(copy, ".obsidian"))).toBe(true);
  expect(existsSync(join(copy, "链接.md"))).toBe(false);
  expect(readFileSync(join(copy, "合成笔记.md"), "utf8")).toBe("# 合成笔记");
  writeFileSync(join(copy, "合成笔记.md"), "# 演示修改");
  expect(readFileSync(join(vault, "合成笔记.md"), "utf8")).toBe("# 合成笔记");
  expect(() => checkVaultPath(copy)).not.toThrow();
  expect(() => checkVaultPath(join(vault, "新笔记库"))).toThrow(/只使用演示数据目录/);
  const reused = await prepareDemoData({ realDir, tempRoot: root, data: dataDir });
  expect(await withSettings(reused.dataDir, (settings) => settings.get("notes.vaultPath"))).toBe(
    copy,
  );
});

it("拒绝正式目录及链接指向的子目录，也拒绝将拷贝放进源笔记库", async () => {
  const alias = join(root, "正式库链接");
  symlinkSync(realDir, alias, "junction");
  for (const data of [realDir, join(realDir, "新目录"), join(alias, "新目录")]) {
    await expect(prepareDemoData({ realDir, tempRoot: root, data })).rejects.toThrow(/重叠/);
  }
  await expect(prepareDemoData({ realDir, tempRoot: vault, vaultCopy: vault })).rejects.toThrow(
    /重叠/,
  );
  expect(readdirSync(realDir)).toEqual([]);
  expect(readdirSync(vault)).toEqual([".obsidian", "合成笔记.md"]);
});

it("拒绝复用指向正式库文件的硬链接", async () => {
  await withSettings(realDir, (settings) => settings.set("synthetic", true));
  const data = join(root, "硬链接目录");
  mkdirSync(data);
  linkSync(join(realDir, "vesper.db"), join(data, "vesper.db"));
  await expect(prepareDemoData({ realDir, tempRoot: root, data })).rejects.toThrow(/含链接/);
});

it("--data 保留已有库和附件，清理旧的外部笔记路径", async () => {
  const data = join(root, "旧拷贝");
  mkdirSync(join(data, "files"), { recursive: true });
  writeFileSync(join(data, "files", "image.png"), "此前留的附件");
  await withSettings(data, async (settings) => {
    await settings.set("synthetic.keep", "此前的修改");
    await settings.set("notes.vaultPath", vault);
    await settings.set("onboarding.status", "completed");
    await settings.set("models.slots", { vision: { provider: "openai", model: "synthetic" } });
  });
  const result = await prepareDemoData({
    realDir,
    tempRoot: root,
    data,
    realCopy: true,
    faux: true,
  });
  expect(result.dataDir).toBe(data);
  expect(readFileSync(join(data, "files", "image.png"), "utf8")).toBe("此前留的附件");
  expect(await withSettings(data, (settings) => settings.all())).toEqual({
    "synthetic.keep": "此前的修改",
    "onboarding.status": "completed",
    "models.slots": {
      vision: { provider: "openai", model: "synthetic" },
      main: { provider: "faux", model: "faux-echo" },
    },
  });
});

it("已会复习的合成作答只写演示拷贝，复用时不重复加题", async () => {
  await withSettings(realDir, (s) => s.all());
  const opts = { realDir, tempRoot: root, realCopy: true, faux: true, knownReview: true };
  const count = (dir: string) => {
    const db = openDatabase(join(dir, "vesper.db"));
    try {
      return Number(
        db.sqlite.prepare("SELECT count(*) AS n FROM answer_events WHERE result='correct'").get()
          ?.n,
      );
    } finally {
      db.close();
    }
  };
  const { dataDir } = await prepareDemoData(opts);
  const n = count(dataDir);
  expect(n).toBeGreaterThan(0);
  await prepareDemoData({ ...opts, data: dataDir });
  expect(count(dataDir)).toBe(n);
  expect(count(realDir)).toBe(0);
});
