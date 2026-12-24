/** 自建的空笔记库：篇名、科目都由模型起，正文要写全文。各种不合格式的回答都不能让整次整理报废。 */
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxThinking } from "@earendil-works/pi-ai";
import { migrate, openDatabase, SettingsRepo } from "@vesper/db";
import { type ChatEvent, MemorySecretStore, ModelService } from "@vesper/models";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionEngine } from "./engine.ts";
import { draftNotes, writeNotes } from "./note-draft.ts";
import { moveNoteFile, noteErrorText, readNoteFile } from "./note-files.ts";
import { legalNotePath, parsePlan, targetPath } from "./note-target.ts";
import { builtinVault, readableVault, registerBuiltinVault } from "./note-vault.ts";
import type { SessionEvent } from "./types.ts";

vi.mock("node:fs", async (load) => {
  const real = await load<typeof import("node:fs")>();
  return { ...real, linkSync: vi.fn(real.linkSync) };
});

const A = "数学/线性代数/01-行列式";
const B = "数学/线性代数/题型/伴随矩阵";
const plan = (...paths: string[]) =>
  JSON.stringify({ targets: paths.map((path) => ({ path, kind: "章节", reason: "补充" })) });
const file = (path: string, body = "# 行列式\n\n内容") =>
  `=== FILE: ${path} ===\n${body}\n=== END ===`;
const cut = (text: string) =>
  fauxAssistantMessage(text ? [fauxText(text)] : [fauxThinking("想")], { stopReason: "length" });
const dropped = () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "terminated" });
type Reply = string | ReturnType<typeof fauxAssistantMessage>;

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const f of cleanups.splice(0)) f();
  vi.restoreAllMocks();
});

async function organize(replies: Reply[], opts: { builtin?: boolean; subject?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "vesper-own-"));
  const database = openDatabase(":memory:");
  cleanups.push(() => {
    database.close();
    rmSync(root, { recursive: true, force: true });
  });
  registerBuiltinVault(database, join(root, "notes"));
  migrate(database.sqlite);
  const settings = new SettingsRepo(database.db);
  await settings.set("models.slots", { main: { provider: "faux", model: "faux-echo" } });
  if (!opts.builtin) await settings.set("notes.vaultPath", root);
  database.sqlite
    .prepare("INSERT INTO sessions(id,title,subject,updated_at) VALUES ('s','行列式',?,1)")
    .run(opts.subject ?? "数学");
  database.sqlite
    .prepare("INSERT INTO messages(id,session_id,seq,role,parts) VALUES ('m','s',1,'assistant',?)")
    .run(JSON.stringify([{ type: "text", text: "行列式定义与例题。".repeat(40) }]));
  const models = new ModelService({
    secrets: new MemorySecretStore(),
    withFaux: { tokensPerSecond: 0 },
  });
  models.scriptFaux(replies.map((r) => (typeof r === "string" ? fauxAssistantMessage(r) : r)));
  const stream = vi.spyOn(models, "stream");
  const engine = new SessionEngine({
    database,
    models,
    settings,
    retryDelayMs: 0,
  });
  const events: SessionEvent[] = [];
  for await (const e of engine.command({ sessionId: "s", name: "note" })) events.push(e);
  const widget = events.flatMap((e) => (e.type === "widget" ? [e.widget] : []))[0];
  return {
    root,
    database,
    engine,
    widget,
    notes: widget?.payload.notes ?? [],
    paths: (widget?.payload.notes ?? []).map((n) => n.path.replace(/\.md$/, "")),
    error: events.flatMap((e) => (e.type === "error" ? [e.message] : []))[0],
    calls: stream.mock.calls,
  };
}

describe("规划", () => {
  it.each([
    ["题型/A*的计算", "题型/A＊的计算"],
    ["题型/|A|的计算", "题型/｜A｜的计算"],
    ["题型/行列式: 展开", "题型/行列式： 展开"],
    ["题型/何时可逆?", "题型/何时可逆？"],
  ])("篇名 %s 换成合法字符，同批的都写成", async (name, legal) => {
    const path = `数学/线性代数/${name}`;
    const r = await organize([plan(A, path), file(A), file(path)]);
    expect(r.error).toBeUndefined();
    expect(r.paths).toEqual([A, `数学/线性代数/${legal}`]);
    const w = await r.engine.noteAction(r.widget?.id ?? "", { action: "write" });
    expect(w.status).toBe("answered");
    expect(existsSync(join(r.root, `数学/线性代数/${legal}.md`))).toBe(true);
  });

  it("换字符后仍不能跑出笔记库", () => {
    expect(legalNotePath("../../数学/.obsidian/x")).toBe("数学/obsidian/x.md");
    expect(legalNotePath("数学/$\\alpha$ 的性质.md")).toBe("数学/alpha 的性质.md");
    expect(legalNotePath("408/con/aux.md")).toBe("408/con_/aux_.md");
    expect(legalNotePath(" /../ ")).toBe("");
  });

  it.each([
    ["线性代数/01-行列式", "数学/线性代数/01-行列式.md"],
    ["线代/01-行列式", "数学/线代/01-行列式.md"],
    ["数学一/线性代数/01-行列式", "数学/线性代数/01-行列式.md"],
    ["考研/数学/线性代数/01-行列式", "数学/线性代数/01-行列式.md"],
    ["操作系统/02-进程", "408/操作系统/02-进程.md"],
    ["自拟课程/01-甲", "英语/自拟课程/01-甲.md"],
    ["旧笔记", "408/旧课/旧笔记.md"],
    ["旧课/新笔记", "408/旧课/新笔记.md"],
    ["笔记规范/笔记格式规范", null],
    ["没见过的一篇", null],
  ])("%s 归到 %s", (raw, path) => {
    expect(targetPath(raw, ["408/旧课/旧笔记.md"], "英语")).toBe(path);
  });

  it.each(["数学一/线性代数/01-行列式", "考研/数学/线性代数/01-行列式"])(
    "规划和正文都写成 %s 也对得上",
    async (path) => {
      const r = await organize([plan(path), file(path)]);
      expect(r.paths).toEqual([A]);
    },
  );

  it("认不出科目的只跳过那一篇", async () => {
    const r = await organize([plan(A, "孤零零"), file(A)]);
    expect(r.paths).toEqual([A]);
  });

  it("理由里有 LaTeX、没转义的引号或多余逗号都能读出目标", () => {
    const row = (reason: string, tail = "") =>
      `{"targets":[{"path":"${A}","kind":"章节","reason":"${reason}"}${tail}]}`;
    expect(parsePlan(row("补 $\\alpha$ 和 $\\frac12$"))[0]).toEqual({
      path: A,
      kind: "章节",
      reason: "补 $\\alpha$ 和 $\\frac12$",
    });
    expect(parsePlan(row("已转义 $\\\\beta$"))[0]?.reason).toBe("已转义 $\\beta$");
    expect(parsePlan(row('补"展开"一节'))[0]).toMatchObject({ path: A, reason: '补"展开"一节' });
    expect(parsePlan(row("补充", ","))).toHaveLength(1);
    expect(parsePlan("不会")).toEqual([]);
  });

  it("思考占满输出时少想一点再来一次，仍不行就说清原因", async () => {
    const r = await organize([cut(""), plan(A), file(A)]);
    expect(r.paths).toEqual([A]);
    expect(r.calls[1]?.[0].thinking).toBe("low");
    const failed = await organize([cut(""), cut("")]);
    expect(failed.error).toMatch(/输出上限不够/);
    expect(failed.error).not.toMatch(/JSON/);
  });
});

describe("写新笔记", () => {
  it.each([
    ["没写格式行", "# 行列式\n\n内容"],
    ["漏了 END", `=== FILE: ${A} ===\n# 行列式\n\n内容`],
    ["代码块没闭合", file(A, "# 行列式\n\n```c\nint a;")],
    ["误用 EDIT 给全文", file(A).replace("FILE", "EDIT")],
  ])("%s 也能救回，不用重写", async (_, reply) => {
    const r = await organize([plan(A), reply]);
    expect(r.paths).toEqual([A]);
    expect(r.notes[0]?.content).toMatch(/^# 行列式\n/);
    expect(r.notes[0]?.content).not.toContain("===");
    expect(r.calls).toHaveLength(2);
  });

  it("拒答和闲聊不能当成笔记", async () => {
    const r = await organize([plan(A), "抱歉，写不了。", "抱歉，写不了。"]);
    expect(r.widget).toBeUndefined();
    expect(r.error).toContain("待处理");
  });

  it("截断的不收半篇，少想一点重写，仍不行就说清原因", async () => {
    const half = cut(`=== FILE: ${A} ===\n# 行列式\n半`);
    const r = await organize([plan(A), half, file(A)]);
    expect(r.notes[0]?.content).toBe("# 行列式\n\n内容\n");
    expect(r.calls[2]?.[0].thinking).toBe("low");
    const failed = await organize([plan(A), half, half]);
    expect(failed.widget).toBeUndefined();
    expect(failed.error).toMatch(/输出上限不够/);
  });

  it("输出上限不宽裕时一篇一篇写，后面的失败不影响前面的", async () => {
    const down = fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 busy" });
    const r = await organize([plan(A, B), file(A), down]);
    expect(r.paths).toEqual([A]);
    expect(r.calls).toHaveLength(3);
    expect(r.calls[1]?.[1].messages[0]?.content).toContain(`${A}\n${B}`);
  });
});

it("规划和写作时断线都自动重来，断太多次才报错", async () => {
  const r = await organize([dropped(), plan(A), dropped(), dropped(), file(A)]);
  expect(r.paths).toEqual([A]);
  const failed = await organize([dropped(), dropped(), dropped()]);
  expect(failed.error).toContain("接口连接中途断了");
  expect(failed.calls).toHaveLength(3);
});

it("自定义接口放宽输出上限，接口不认就退回原来的值", async () => {
  const models = new ModelService({
    secrets: new MemorySecretStore(),
    withFaux: { tokensPerSecond: 0 },
  });
  const faux = models.getModel({ provider: "faux", model: "faux-echo" });
  if (!faux) throw Error("没有假模型");
  vi.spyOn(models, "getModel").mockReturnValue({ ...faux, maxTokens: 8192 });
  const limits: (number | undefined)[] = [];
  const replies = [plan(A), file(A)];
  vi.spyOn(models, "stream").mockImplementation(
    async function* (_ref, _ctx, opts): AsyncGenerator<ChatEvent> {
      limits.push(opts?.maxTokens);
      if ((opts?.maxTokens ?? 0) > 8192)
        return yield { type: "error", message: "400 Range of max_tokens should be [1, 8192]" };
      yield { type: "text", delta: replies.shift() ?? "" };
      yield { type: "done", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
    },
  );
  const root = mkdtempSync(join(tmpdir(), "vesper-own-"));
  const database = openDatabase(":memory:");
  cleanups.push(() => {
    database.close();
    rmSync(root, { recursive: true, force: true });
  });
  migrate(database.sqlite);
  database.sqlite.exec("INSERT INTO sessions(id,title,updated_at) VALUES ('s','行列式',1)");
  database.sqlite
    .prepare("INSERT INTO messages(id,session_id,seq,role,parts) VALUES ('m','s',1,'assistant',?)")
    .run(JSON.stringify([{ type: "text", text: "行列式定义与例题。".repeat(40) }]));
  const { notes } = await draftNotes({
    database,
    models,
    ref: { provider: "custom-x", model: "m" },
    slot: "notes",
    root,
    sessionId: "s",
    widgetsOf: async () => [],
    now: 1,
    step: () => {},
  });
  expect(notes).toHaveLength(1);
  expect(limits).toEqual([32000, 8192, 8192]);
});

it("没选笔记库位置时写进内置笔记库", async () => {
  const r = await organize([plan(A), file(A)], { builtin: true });
  expect(r.paths).toEqual([A]);
  // 还空着时不算有笔记库，讲课和迁移都不受影响
  expect(readableVault(r.database)).toBeUndefined();
  await r.engine.noteAction(r.widget?.id ?? "", { action: "write" });
  expect(readableVault(r.database)).toBe(realpathSync(join(r.root, "notes")));
  expect(readFileSync(join(r.root, `notes/${A}.md`), "utf8")).toContain("# 行列式");
});

it("磁盘不支持硬链接时照样写入，且不覆盖已有的笔记", () => {
  const root = mkdtempSync(join(tmpdir(), "vesper-own-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const link = vi.mocked(linkSync).mockImplementation(() => {
    throw Object.assign(new Error("ENOTSUP: operation not supported"), { code: "ENOTSUP" });
  });
  const note = {
    path: `${A}.md`,
    kind: "章节",
    reason: "",
    action: "create" as const,
    originalHash: null,
    content: "# 行列式\n",
    warn: "",
  };
  expect(writeNotes(root, null, [note], 1)).toEqual([{ path: `${A}.md`, ok: true }]);
  expect(link).toHaveBeenCalled();
  expect(writeNotes(root, null, [note], 2)[0]?.ok).toBe(false);
  expect(readFileSync(join(root, `${A}.md`), "utf8")).toBe("# 行列式\n");
});

it("磁盘不支持硬链接时能改名和移到回收站，版本不变，不覆盖同名的，失败不留空文件", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vesper-own-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  vi.mocked(linkSync).mockImplementation(() => {
    throw Object.assign(new Error("ENOTSUP: operation not supported"), { code: "ENOTSUP" });
  });
  writeFileSync(join(root, "甲.md"), "甲文");
  writeFileSync(join(root, "乙.md"), "");
  const version = readNoteFile(root, "甲.md")?.version;
  if (!version) throw Error("没读到");
  moveNoteFile(root, "甲.md", "新夹/丙.md", version);
  expect(existsSync(join(root, "甲.md"))).toBe(false);
  expect(readNoteFile(root, "新夹/丙.md")).toMatchObject({ text: "甲文", version });
  expect(() => moveNoteFile(root, "新夹/丙.md", "乙.md", version)).toThrow("已经有同名");
  expect(statSync(join(root, "乙.md")).size).toBe(0);
  moveNoteFile(root, "新夹/丙.md", ".trash/x/丙.md", version, true);
  expect(readFileSync(join(root, ".trash/x/丙.md"), "utf8")).toBe("甲文");
  expect(existsSync(join(root, "新夹/丙.md"))).toBe(false);
});

it("内置笔记库有笔记才读，选过位置后不再用它", async () => {
  const database = openDatabase(":memory:");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vesper-own-")));
  cleanups.push(() => {
    database.close();
    rmSync(root, { recursive: true, force: true });
  });
  migrate(database.sqlite);
  expect(readableVault(database)).toBeUndefined();
  registerBuiltinVault(database, join(root, "notes"));
  expect(builtinVault(database)).toBeUndefined();
  mkdirSync(join(root, "notes"));
  writeFileSync(join(root, "notes/甲.md"), "甲");
  expect(readableVault(database)).toBe(join(root, "notes"));
  await new SettingsRepo(database.db).set("notes.vaultPath", root);
  expect(readableVault(database)).toBe(root);
  await new SettingsRepo(database.db).set("notes.vaultPath", join(root, "没有"));
  expect(readableVault(database)).toBeUndefined();
});

it("系统的文件错误说成看得懂的话", () => {
  const denied = Object.assign(new Error("EACCES: permission denied, open '/x'"), {
    code: "EACCES",
  });
  expect(noteErrorText(denied)).toBe("没有权限读写笔记库里的这个位置（EACCES）");
  expect(noteErrorText(new Error("原话"))).toBe("原话");
});
