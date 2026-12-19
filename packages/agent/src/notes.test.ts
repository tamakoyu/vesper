/** 笔记库：路径不能跑出去、FILE 格式解析、按规范起草时同名笔记不张冠李戴 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { migrate, openDatabase, SettingsRepo } from "@vesper/db";
import { MemorySecretStore, ModelService } from "@vesper/models";
import { describe, expect, it, vi } from "vitest";
import { SessionEngine } from "./engine.ts";
import {
  draftNotes,
  fixChapterNumber,
  hashText,
  notePage,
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

it("整理笔记两次都先读标注，正文截断独立，无标注时保留原用户消息", async () => {
  const root = mkdtempSync(join(tmpdir(), "vesper-notes-marks-"));
  const database = openDatabase(":memory:");
  try {
    migrate(database.sqlite);
    database.sqlite.exec("INSERT INTO sessions (id,title,updated_at) VALUES ('s','定积分',1)");
    const addReply = database.sqlite.prepare(
      "INSERT INTO messages (id,session_id,seq,role,parts) VALUES (?,'s',?,'assistant',?)",
    );
    addReply.run("early", 1, JSON.stringify([{ type: "text", text: "会话早期原文" }]));
    addReply.run("late", 2, JSON.stringify([{ type: "text", text: "讲解".repeat(35000) }]));
    const models = new ModelService({
      secrets: new MemorySecretStore(),
      withFaux: { tokensPerSecond: 0 },
    });
    const stream = vi.spyOn(models, "stream");
    const run = async () => {
      stream.mockClear();
      models.scriptFaux([
        fauxAssistantMessage(
          '{"targets":[{"path":"数学/高数/05-定积分","kind":"章节","reason":"总结"}]}',
        ),
        fauxAssistantMessage("=== FILE: 数学/高数/05-定积分 ===\n# 定积分\n=== END ==="),
      ]);
      await draftNotes({
        database,
        models,
        root,
        ref: { provider: "faux", model: "faux-echo" },
        slot: "main",
        sessionId: "s",
        now: 123,
        widgetsOf: async () => [],
        step: () => {},
      });
      expect(stream).toHaveBeenCalledTimes(2);
      return stream.mock.calls.map(([, ctx]) => ({
        user: ctx.messages[0]?.content as string,
        system: ctx.systemPrompt,
      }));
    };
    const [plainPlan, plainWrite] = await run();
    expect(plainPlan?.user).not.toContain("学习者在会话里自己标注的内容");
    expect(plainWrite?.user).not.toContain("学习者在会话里自己标注的内容");
    expect(plainWrite?.system).toContain("没有真的写错过的不加 ★");
    expect(plainPlan?.user).not.toContain("会话早期原文");
    expect(plainWrite?.user).not.toContain("会话早期原文");

    const addMark = database.sqlite.prepare(`INSERT INTO session_marks
      (id,session_id,message_id,kind,quote,occurrence,created_at) VALUES (?,'s',?,?,?,0,?)`);
    // 同一消息里按创建时间，消息顺序优先于创建时间。
    addMark.run("key", "late", "key", "重点结论", 1);
    addMark.run("weak2", "late", "weak", "另一个薄弱点", 3);
    addMark.run("weak1", "early", "weak", "早期\n定积分", 4);
    const [plan, write] = await run();
    const block =
      "学习者在会话里自己标注的内容（他选中文字标的，整理时必须用上）：\n薄弱点（他觉得没掌握、容易忘的）：\n- 早期 定积分\n- 另一个薄弱点\n重点（他觉得重要、要记住的）：\n- 重点结论";
    const rule =
      "- 学习者标注的薄弱点和重点都要有地方写：目标笔记要能覆盖到它们所属的章节；标了薄弱点的章节，该课程有总览时把总览也列为 update。";
    expect(plan?.user).toContain(`${block}\n\n会话记录（节选）：`);
    expect(write?.user).toContain(`${block}\n\n会话记录：`);
    expect(plan?.user.replace(`\n${rule}`, "").replace(`${block}\n\n`, "")).toBe(plainPlan?.user);
    expect(write?.user.replace(`${block}\n\n`, "")).toBe(plainWrite?.user);
    expect(write?.system).toBe(plainWrite?.system);

    database.sqlite.exec("DELETE FROM session_marks WHERE kind = 'key'");
    addMark.run("omitted", "early", "weak", "旧".repeat(4000), 0);
    addMark.run("kept", "late", "weak", "新".repeat(4000), 5);
    for (const { user } of await run()) {
      const excerpts = user.slice(
        user.indexOf("学习者在会话里自己标注的内容"),
        user.indexOf("\n\n会话记录"),
      );
      expect(excerpts.length).toBeLessThanOrEqual(8000);
      expect(excerpts).toContain("省略较早的 1 条标注");
      expect(excerpts).toContain("新".repeat(4000));
      expect(excerpts).not.toContain("旧".repeat(4000));
      expect(excerpts).not.toContain("重点（他觉得重要、要记住的）");
    }
  } finally {
    database.close();
    rmSync(root, { recursive: true, force: true });
  }
});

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

it("复合笔记按命中小节选标记，超长段落及全篇目录都能续到最后", () => {
  const root = mkdtempSync(join(tmpdir(), "l4-notes-"));
  try {
    const head = `## 不定积分\n★ 原函数\n${"前文".repeat(7000)}`;
    const target = `## 定积分\n${"目标".repeat(1300)}\n### 条件\n==可积==\n★ 末尾条件\n`;
    const text = `${head}\n${target}## 反常积分\n${"★ 其他\n".repeat(34)}## 末节\n==结束==`;
    writeFileSync(join(root, "复合.md"), text);
    writeFileSync(join(root, "不定积分.md"), "## 不定积分");
    const hits = searchNotes(root, "定积分");
    expect(hits).toHaveLength(1);
    const hit = hits[0];
    expect(hit?.命中).toEqual([[head.length + 1, "定积分"]]);
    expect(hit?.重点.map((m) => m[0])).toEqual([
      text.indexOf("==可积=="),
      text.indexOf("★ 末尾条件"),
    ]);
    expect(hit?.snippet).toContain("## 定积分");
    const a = notePage(text, { heading: "定积分" }).output;
    if (typeof a === "string" || !("正文" in a) || !a.nextOffset) throw new Error("缺少正文分页");
    const b = notePage(text, {
      heading: "定积分",
      offset: a.nextOffset,
      version: a.version,
    }).output;
    if (typeof b === "string" || !("正文" in b)) throw new Error("未能续读正文");
    expect(a.正文 + b.正文).toBe(target);
    const index = notePage(text, { index: true }).output;
    if (typeof index === "string" || !("目录和标记" in index) || !index.nextOffset)
      throw new Error("缺少目录分页");
    expect(JSON.stringify(notePage(text, { index: true, offset: index.nextOffset }))).toContain(
      "末节",
    );
    expect(notePage(text, { offset: text.indexOf("==结束==") }).output).toMatchObject({
      正文: "==结束==",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("翻过末尾说明已读完；一篇读不了只跳过它，全都读不了才算故障", () => {
  expect(notePage("正文", { offset: 2 }).output).toContain("已到末尾");
  expect(notePage("正文", { offset: 2 })).not.toHaveProperty("isError");
  const root = mkdtempSync(join(tmpdir(), "vesper-notes-locked-"));
  try {
    writeFileSync(join(root, "坏.md"), "定积分");
    chmodSync(join(root, "坏.md"), 0);
    expect(() => searchNotes(root, "定积分")).toThrow();
    writeFileSync(join(root, "好.md"), "定积分");
    expect(searchNotes(root, "定积分").map((h) => h.path)).toEqual(["好.md"]);
    expect(searchNotes(root, "没有的词")).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
