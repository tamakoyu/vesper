/** 笔记库：路径不能跑出去、FILE 格式解析、按规范起草时同名笔记不张冠李戴 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { migrate, openDatabase, SettingsRepo } from "@vesper/db";
import { MemorySecretStore, ModelService } from "@vesper/models";
import { describe, expect, it } from "vitest";
import { SessionEngine } from "./engine.ts";
import {
  fixChapterNumber,
  hashText,
  notePath,
  parseFiles,
  searchNotes,
  writeNotes,
} from "./notes.ts";
import type { NoteDraft, SessionEvent, WidgetView } from "./types.ts";

const drain = async (it: AsyncGenerator<SessionEvent>) => {
  const out: SessionEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
};

describe("笔记库", () => {
  it("路径不能跑出笔记库、只能是 .md", () => {
    expect(() => notePath("/v", "../x.md")).toThrow("跑出了笔记库");
    expect(() => notePath("/v", "数学/a.txt")).toThrow("只能写 .md");
    expect(notePath("/v", "数学/a.md")).toBe(resolve("/v", "数学/a.md"));
  });

  it("FILE 格式：LaTeX 反斜杠原样，路径补 .md", () => {
    expect(parseFiles("=== FILE: 数学/a ===\n$\\int$ x\n=== END ===")).toEqual([
      { path: "数学/a.md", content: "$\\int$ x\n" },
    ]);
  });

  it("按关键词找：文件名命中排前面", () => {
    const dir = mkdtempSync(join(tmpdir(), "vesper-search-"));
    try {
      mkdirSync(join(dir, "数学"));
      writeFileSync(join(dir, "数学/极限.md"), "等价无穷小");
      writeFileSync(join(dir, "数学/其他.md"), "这里提到极限两次：极限");
      expect(searchNotes(dir, "极限").map((h) => h.path)).toEqual(["数学/极限.md", "数学/其他.md"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("确认导出仍保留备份和草稿校验，新建或修改沿用安全写入", () => {
    const dir = mkdtempSync(join(tmpdir(), "vesper-note-export-"));
    const root = join(dir, "合成库");
    const backup = join(dir, "备份");
    const stamp = new Date(0).toISOString().replace(/[:.]/g, "-");
    const original = "---\r\ntags: [测试]\r\n---\r\n原文\r\n";
    const draft: NoteDraft = {
      path: "已有.md",
      kind: "章节",
      reason: "",
      warn: "",
      originalHash: hashText(original),
      action: "update",
      content: `${original}新增内容`,
    };
    try {
      mkdirSync(root);
      writeFileSync(join(root, draft.path), original);
      expect(writeNotes(root, backup, [draft], 0)).toEqual([{ path: draft.path, ok: true }]);
      expect(readFileSync(join(backup, stamp, draft.path), "utf8")).toBe(original);
      expect(readFileSync(join(root, draft.path), "utf8")).toBe(draft.content);
      expect(writeNotes(root, backup, [draft], 0)[0]).toMatchObject({ ok: false });
      const next: NoteDraft = {
        ...draft,
        path: "子目录/新建.md",
        originalHash: null,
        action: "create",
      };
      expect(writeNotes(root, backup, [next], 0)[0]).toMatchObject({ ok: true });
      expect(writeNotes(root, backup, [next], 0)[0]).toMatchObject({ ok: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("起草：模型漏写了公式速查，不会把同名章节笔记的内容配给它", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vesper-draft-"));
    try {
      const d = openDatabase(":memory:");
      migrate(d.sqlite);
      const settings = new SettingsRepo(d.db);
      await settings.set("models.slots", { main: { provider: "faux", model: "faux-echo" } });
      mkdirSync(join(dir, "数学/高数"), { recursive: true });
      await settings.set("notes.vaultPath", dir);
      const models = new ModelService({
        secrets: new MemorySecretStore(),
        withFaux: { tokensPerSecond: 0 },
      });
      const engine = new SessionEngine({ database: d, models, settings });
      models.scriptFaux([fauxAssistantMessage([fauxText("讲了很多 ".repeat(80))])]);
      const ev0 = await drain(engine.send({ text: "讲定积分" }));
      const sid = (ev0[0] as { sessionId: string }).sessionId;
      models.scriptFaux([
        fauxAssistantMessage([
          fauxText(
            '{"targets":[{"path":"数学/高数/05-定积分","kind":"章节","reason":"a"},{"path":"数学/高数/公式速查/05-定积分","kind":"速查","reason":"b"}]}',
          ),
        ]),
        // 只写了章节笔记，而且路径写成了别的样子（只有文件名对得上）
        fauxAssistantMessage([fauxText("=== FILE: 高数/05-定积分 ===\n# 定积分\n=== END ===")]),
        // 补写那一次也没对上
        fauxAssistantMessage([fauxText("=== FILE: 高数/05-定积分 ===\n# 定积分\n=== END ===")]),
      ]);
      const ev = await drain(engine.command({ sessionId: sid, name: "note" }));
      const w = (ev.find((e) => e.type === "widget") as { widget: WidgetView } | undefined)?.widget;
      // 两篇同名：都不能靠文件名兜底，对不上就说清楚
      expect(w).toBeUndefined();
      expect(ev.at(-1)).toEqual({ type: "error", message: "模型输出的笔记和规划对不上，再试一次" });
      d.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("起草：规划了的篇第一次漏写就补写一次，还漏就在回复里列出来", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vesper-draft-"));
    try {
      const d = openDatabase(":memory:");
      migrate(d.sqlite);
      const settings = new SettingsRepo(d.db);
      await settings.set("models.slots", { main: { provider: "faux", model: "faux-echo" } });
      mkdirSync(join(dir, "数学/高数"), { recursive: true });
      await settings.set("notes.vaultPath", dir);
      const models = new ModelService({
        secrets: new MemorySecretStore(),
        withFaux: { tokensPerSecond: 0 },
      });
      const engine = new SessionEngine({ database: d, models, settings });
      models.scriptFaux([fauxAssistantMessage([fauxText("讲了很多 ".repeat(80))])]);
      const ev0 = await drain(engine.send({ text: "讲定积分" }));
      const sid = (ev0[0] as { sessionId: string }).sessionId;
      const plan = (paths: string[]) =>
        fauxAssistantMessage([
          fauxText(
            JSON.stringify({
              targets: paths.map((path, i) => ({ path, kind: "章节", reason: `第${i}篇` })),
            }),
          ),
        ]);
      const file = (p: string) =>
        fauxAssistantMessage([fauxText(`=== FILE: ${p} ===\n# ${p}\n=== END ===`)]);
      // 第一次漏写 07，补写时写出来了
      models.scriptFaux([
        plan(["数学/高数/06-甲", "数学/高数/07-乙"]),
        file("数学/高数/06-甲"),
        file("数学/高数/07-乙"),
      ]);
      const ev = await drain(engine.command({ sessionId: sid, name: "note" }));
      const w = (ev.find((e) => e.type === "widget") as { widget: WidgetView }).widget;
      expect((w.payload.notes ?? []).map((n) => n.path)).toEqual([
        "数学/高数/06-甲.md",
        "数学/高数/07-乙.md",
      ]);
      // 补写也没写出来：草稿只有一篇，回复里说清楚少了哪篇
      models.scriptFaux([
        plan(["数学/高数/06-甲", "数学/高数/07-乙"]),
        file("数学/高数/06-甲"),
        file("数学/高数/06-甲"),
      ]);
      await drain(engine.command({ sessionId: sid, name: "note" }));
      const last = d.sqlite
        .prepare(
          "SELECT parts FROM messages WHERE session_id = ? AND role = 'assistant' ORDER BY seq DESC LIMIT 1",
        )
        .get(sid) as { parts: string };
      expect(last.parts).toContain("两次都没写出来：数学/高数/07-乙（第1篇）");
      d.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("fixChapterNumber：新建章节的编号以总览为准", () => {
  it("模型数错的章号改成总览里的", () => {
    const root = mkdtempSync(join(tmpdir(), "vesper-notes-"));
    mkdirSync(join(root, "数学/高数"), { recursive: true });
    writeFileSync(
      join(root, "数学/高数/00-高数总览.md"),
      "| 章 | 笔记 |\n|---|---|\n| 09 多元函数微分法及其应用 |  |\n| 10 重积分 |  |\n",
    );
    writeFileSync(join(root, "数学/高数/01-函数与极限.md"), "# 01\n");
    expect(fixChapterNumber(root, "数学/高数/09-重积分.md")).toBe("数学/高数/10-重积分.md");
    expect(fixChapterNumber(root, "数学/高数/公式速查/09-重积分.md")).toBe(
      "数学/高数/公式速查/10-重积分.md",
    );
    // 已有的、总览里没有的、总览本身：不动
    expect(fixChapterNumber(root, "数学/高数/01-函数与极限.md")).toBe("数学/高数/01-函数与极限.md");
    expect(fixChapterNumber(root, "数学/高数/13-不存在.md")).toBe("数学/高数/13-不存在.md");
    expect(fixChapterNumber(root, "数学/高数/00-高数总览.md")).toBe("数学/高数/00-高数总览.md");
    rmSync(root, { recursive: true, force: true });
  });
});
