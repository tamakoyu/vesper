import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { FigureBlock } from "@vesper/core";
import { migrate, openDatabase, SettingsRepo } from "@vesper/db";
import { MemorySecretStore, ModelService } from "@vesper/models";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SessionEngine } from "./engine.ts";
import { draftNotes } from "./note-draft.ts";
import { hashText } from "./notes.ts";

const figures: FigureBlock[] = [
  {
    type: "figure",
    figure: { type: "plot", x: [0, 2], elements: [{ type: "func", expr: "x" }] },
    caption: "直线 $y=x$",
  },
  {
    type: "figure",
    figure: {
      type: "matrix",
      panels: [
        {
          type: "grid",
          cells: [
            [1, 2],
            [3, 4],
          ],
        },
      ],
    },
    caption: "二阶矩阵",
  },
  {
    type: "figure",
    figure: { elements: [{ expr: "x", type: "func" }], x: [0, 2], type: "plot" },
    caption: "同一条线",
  },
];
const name = `夕星图-${hashText('{"elements":[{"expr":"x","type":"func"}],"type":"plot","x":[0,2]}').slice(0, 10)}.png`;
const embed = `![[${name}|584]]`;
const chapter = "数学/线代/01-矩阵";
const file = (s: string, path = chapter) => `=== FILE: ${path} ===\n# 矩阵\n${s}\n=== END ===`;
const edit = (before: string, after: string) =>
  `=== EDIT: ${chapter} ===\n<<<<<<< 原文\n${before}\n======= 替换\n${after}\n>>>>>>>\n=== END ===`;
const ref = { provider: "faux", model: "faux-echo" };
const png = Buffer.from("89504e470d0a1a0a0000000d494844520000049000000100", "hex");
const renderFigure = vi.fn(async (b: FigureBlock) => ({
  png,
  width: b.figure.type === "matrix" ? 180 : 584,
}));
let dir: string, root: string, filesDir: string, note: string, attachments: string;
let database: ReturnType<typeof openDatabase>, models: ModelService, engine: SessionEngine;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "vesper-note-figures-"));
  root = join(dir, "库");
  attachments = join(root, "附件");
  note = join(root, `${chapter}.md`);
  filesDir = join(dir, "files");
  mkdirSync(join(root, "数学/线代"), { recursive: true });
  mkdirSync(filesDir);
  database = openDatabase(":memory:");
  migrate(database.sqlite);
  database.sqlite.exec(
    "INSERT INTO sessions(id,title,subject,updated_at) VALUES ('s','矩阵','数学',1)",
  );
  database.sqlite
    .prepare("INSERT INTO messages(id,session_id,seq,role,parts) VALUES ('m','s',1,'assistant',?)")
    .run(JSON.stringify(figures));
  const settings = new SettingsRepo(database.db);
  await settings.set("notes.vaultPath", root);
  await settings.set("models.slots", { main: ref });
  models = new ModelService({ secrets: new MemorySecretStore(), withFaux: { tokensPerSecond: 0 } });
  renderFigure.mockClear();
  engine = new SessionEngine({ database, settings, models, filesDir, renderFigure });
});
afterEach(() => {
  database.close();
  rmSync(dir, { recursive: true, force: true });
});
function script(body: string, paths = [chapter]) {
  models.scriptFaux([
    fauxAssistantMessage(
      JSON.stringify({ targets: paths.map((path) => ({ path, kind: "章节", reason: "补充" })) }),
    ),
    fauxAssistantMessage(body),
  ]);
}
async function draft(body: string, render = true, signal?: AbortSignal) {
  script(body);
  const { notes, missed } = await draftNotes({
    database,
    root,
    filesDir,
    models,
    ref,
    slot: "main",
    sessionId: "s",
    widgetsOf: async () => [],
    step: () => {},
    now: 1,
    ...(render ? { renderFigure } : {}),
    ...(signal ? { signal } : {}),
  });
  expect(missed).toEqual([]);
  expect(notes).toHaveLength(1);
  if (!notes[0]) throw Error("没有草稿");
  return notes[0];
}
async function card(body = file("〔图1〕")) {
  script(body);
  for await (const event of engine.command({ sessionId: "s", name: "note" })) {
    if (event.type === "widget") return event.widget;
    if (event.type === "error") throw Error(event.message);
  }
  throw Error("没有草稿");
}
it("两张图按会话顺序编号，草稿、改动、缓存各有两张，矩阵说明仍在", async () => {
  const stream = vi.spyOn(models, "stream");
  const n = await draft(file("看图\n〔图1〕\n〔图2〕\n结论"));
  expect(n.content).not.toContain("〔图");
  expect(n.figures).toHaveLength(2);
  expect(n.figures?.[0]).toEqual({ name, path: `note-figures/${name}` });
  expect(n.content).toBe(
    `# 矩阵\n看图\n\n${embed}\n\n直线 $y=x$\n\n![[${n.figures?.[1]?.name}|180]]\n\n二阶矩阵\n\n结论\n`,
  );
  expect(n.changes?.[0]?.after).toBe(n.content);
  expect(n.warn).toBe("");
  for (const f of n.figures ?? []) expect(readFileSync(join(filesDir, f.path))).toEqual(png);
  for (const [, ctx] of stream.mock.calls)
    expect(ctx.messages[0]?.content).toMatch(
      /〔图1：直线 \$y=x\$〕[\s\S]*〔图2：二阶矩阵〕\n.*第 1 行/,
    );
  expect(stream.mock.calls[1]?.[1].systemPrompt).toContain(
    "同一张图只放一次。公式速查和课程总览不放图。",
  );
});
it("只替换 EDIT 新增占位，旧占位照常定位，标注框每行保留引用", async () => {
  const old = "原文\n〔图：旧图注〕\n〔图：二阶矩阵〕";
  writeFileSync(note, old);
  const n = await draft(edit(old, `${old}\n> [!important]\n> 〔图1：略〕\n> 下文`));
  expect(n.content).toBe(`${old}\n> [!important]\n> \n> ${embed}\n> \n> 直线 $y=x$\n> \n> 下文`);
  expect(n.changes?.[0]?.after).toContain(embed);
  expect(renderFigure).toHaveBeenCalledTimes(1);
});
it("无效编号和未匹配图注整行删除，行内提及不动", async () => {
  const n = await draft(file("见〔图1〕\n〔图9〕\n〔图：二阶〕\n下文"));
  expect(n.content).toBe("# 矩阵\n见〔图1〕\n下文\n");
  expect(n.warn).toBe("");
  expect(renderFigure).not.toHaveBeenCalled();
});
it("一张失败仍放下一张，旧式占位按图注匹配，无渲染器也能起草", async () => {
  renderFigure.mockRejectedValueOnce(Error("超时"));
  const n = await draft(file("〔图2〕\n〔图：直线 $y=x$〕"));
  expect(n.content).toContain(embed);
  expect(n.content).not.toMatch(/〔图|二阶矩阵/);
  expect(n.warn).toBe("有 1 张图没存成，这篇里没放");
  const plain = await draft(file("正文\n〔图2〕"), false);
  expect(plain.content).toBe("# 矩阵\n正文\n");
  expect(plain.warn).toBe("有 1 张图没存成，这篇里没放");
});
it("按图内容去重，跨草稿读 PNG 宽度，原笔记已有不再放", async () => {
  const n = await draft(file("〔图1〕\n〔图3〕\n〔图1〕"));
  expect(n.content.match(/!\[\[/g)).toHaveLength(1);
  expect(n.content).not.toContain("同一条线");
  expect((await draft(file("〔图3〕"))).content).toContain(embed);
  expect(renderFigure).toHaveBeenCalledTimes(1);
  writeFileSync(note, `${embed}\n已有`);
  const changed = await draft(edit("已有", "已有\n〔图1〕\n补充"));
  expect(changed.content).toBe(`${embed}\n已有\n补充`);
  expect(changed.figures ?? []).toEqual([]);
});
it("中止不等悬挂的出图，也不再画下一张", async () => {
  const stop = new AbortController();
  renderFigure.mockImplementationOnce(() => new Promise(() => setTimeout(() => stop.abort(), 10)));
  await expect(draft(file("〔图1〕\n〔图2〕"), true, stop.signal)).rejects.toThrow();
  expect(renderFigure).toHaveBeenCalledTimes(1);
});
it("放弃不动库，恢复确认后附件与草稿字节相同", async () => {
  const w = await card();
  await engine.noteAction(w.id, { action: "discard" });
  expect(readdirSync(root)).toEqual(["数学"]);
  expect(existsSync(note)).toBe(false);
  await engine.noteAction(w.id, { action: "restore" });
  expect((await engine.noteAction(w.id, { action: "write" })).state?.note?.writtenAt).toBeTruthy();
  expect(readFileSync(note, "utf8")).toContain(embed);
  expect(readFileSync(join(attachments, name))).toEqual(
    readFileSync(join(filesDir, "note-figures", name)),
  );
});
it("附件软链拒绝，草稿可重试，同名已有不覆盖", async () => {
  const w = await card();
  symlinkSync(dir, attachments, "dir");
  const failed = await engine.noteAction(w.id, { action: "write" });
  expect(failed.state?.note?.written?.[0]).toMatchObject({
    ok: false,
    error: expect.stringContaining("符号链接"),
  });
  expect(failed.payload.notes).toHaveLength(1);
  expect(existsSync(join(dir, name))).toBe(false);
  expect(existsSync(note)).toBe(false);
  unlinkSync(attachments);
  mkdirSync(attachments);
  writeFileSync(join(attachments, name), "已有");
  expect((await engine.noteAction(w.id, { action: "write" })).state?.note?.writtenAt).toBeTruthy();
  expect(readFileSync(join(attachments, name), "utf8")).toBe("已有");
});
it("冲突检查早于附件落盘", async () => {
  writeFileSync(note, "已有");
  const w = await card(edit("已有", "已有\n〔图1〕"));
  expect(w.payload.notes?.[0]?.figures).toHaveLength(1);
  writeFileSync(note, "外面改了");
  const res = await engine.noteAction(w.id, { action: "write" });
  expect(res.state?.note?.written?.[0]?.error).toContain("Obsidian");
  expect(existsSync(attachments)).toBe(false);
  expect(readFileSync(note, "utf8")).toBe("外面改了");
});

it("同批分篇起草只留首处，速查、总览误放的图删掉，不画未引用的图", async () => {
  const stream = vi.spyOn(models, "stream");
  const paths = [
    "数学/线代/00-线代总览",
    "数学/线代/公式速查/01-矩阵",
    chapter,
    "数学/线代/题型/矩阵变换",
  ];
  const model = models.getModel(ref);
  if (!model) throw Error("缺少测试模型");
  vi.spyOn(models, "getModel").mockReturnValue({ ...model, maxTokens: 8192 });
  models.scriptFaux([
    fauxAssistantMessage(
      JSON.stringify({ targets: paths.map((path) => ({ path, kind: "章节", reason: "补充" })) }),
    ),
    ...paths.map((path, i) =>
      fauxAssistantMessage(file(i < 2 ? "正文\n〔图2〕" : "正文\n〔图1〕", path)),
    ),
  ]);
  const { notes, missed } = await draftNotes({
    database,
    root,
    filesDir,
    models,
    ref,
    slot: "main",
    sessionId: "s",
    widgetsOf: async () => [],
    step: () => {},
    now: 1,
    renderFigure,
  });
  expect(missed).toEqual([]);
  expect(stream.mock.invocationCallOrder.at(-1)).toBeLessThan(
    renderFigure.mock.invocationCallOrder[0] ?? 0,
  );
  expect(notes.map((n) => n.figures?.length ?? 0)).toEqual([0, 0, 1, 0]);
  for (const n of notes) expect(n.content).not.toContain("〔图");
  expect(renderFigure).toHaveBeenCalledTimes(1);
});
it("起草后图文件丢失拒绝写入，补回可重试", async () => {
  const w = await card();
  const path = join(filesDir, "note-figures", name);
  unlinkSync(path);
  const failed = await engine.noteAction(w.id, { action: "write" });
  expect(failed.state?.note?.written?.[0]?.error).toContain("找不到草稿里的讲解图");
  expect(existsSync(note)).toBe(false);
  writeFileSync(path, png);
  expect((await engine.noteAction(w.id, { action: "write" })).state?.note?.writtenAt).toBeTruthy();
  expect(readFileSync(join(attachments, name))).toEqual(png);
});
it("原文旧占位没有被重复转换，保留 CRLF，引用末尾的空行也有前缀", async () => {
  const before = "前文\n〔图：二阶矩阵〕\n后文";
  writeFileSync(note, before.replaceAll("\n", "\r\n"));
  const n = await draft(edit(before, `改前文\n〔图：二阶矩阵〕\n改后文\n〔图：二阶矩阵〕`));
  expect(n.content).toMatch(
    /^改前文\r\n〔图：二阶矩阵〕\r\n改后文\r\n\r\n!\[\[夕星图-.*\|180\]\]\r\n\r\n二阶矩阵/,
  );
  unlinkSync(note);
  expect((await draft(file("> [!important]\n> 〔图1〕"))).content).toMatch(/> 直线 \$y=x\$\n> \n$/);
});
