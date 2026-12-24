/** 整理到笔记：FILE 格式解析、按规范起草时同名笔记不张冠李戴、确认后安全写入 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { migrate, openDatabase, SettingsRepo } from "@vesper/db";
import { MemorySecretStore, ModelService } from "@vesper/models";
import { describe, expect, it, vi } from "vitest";
import { SessionEngine } from "./engine.ts";
import { draftNotes, fixChapterNumber, parseFiles, writeNotes } from "./note-draft.ts";
import { tokens } from "./note-edit.ts";
import { hashText } from "./notes.ts";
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
    expect(plainPlan?.user).toContain("会话早期原文");
    expect(plainWrite?.user).toContain("会话早期原文");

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
      expect(excerpts.length).toBeGreaterThan(8000);
      expect(excerpts).not.toContain("省略较早");
      expect(excerpts).toContain("新".repeat(4000));
      expect(excerpts).toContain("旧".repeat(4000));
      expect(excerpts).not.toContain("重点（他觉得重要、要记住的）");
    }
  } finally {
    database.close();
    rmSync(root, { recursive: true, force: true });
  }
});

describe("整理到笔记", () => {
  it("FILE 格式：LaTeX 反斜杠原样，路径补 .md", () => {
    expect(parseFiles("=== FILE: 数学/a ===\n$\\int$ x\n=== END ===")).toEqual([
      { path: "数学/a.md", content: "$\\int$ x\n" },
    ]);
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
      expect(ev.at(-1)).toMatchObject({
        type: "error",
        message: expect.stringMatching(/待处理.*05-定积分.*公式速查/),
      });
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
      expect(last.parts).toContain(
        "还有 1 篇待处理：数学/高数/07-乙（第1篇，未收到路径唯一匹配的内容）",
      );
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

const chapter = "数学/线代/01-行列式";
const edit = (body: string, path = chapter) => `=== EDIT: ${path} ===\n${body}\n=== END ===`;
const pair = (before: string, after: string) =>
  `<<<<<<< 原文\n${before}\n=======\n${after}\n>>>>>>>`;
const file = (content: string, path = chapter) => `=== FILE: ${path} ===\n${content}\n=== END ===`;

async function scenario(input: {
  original?: string;
  paths?: string[];
  replies: string[];
  lesson?: string;
  widgets?: WidgetView[];
  count?: number;
  existing?: string[];
  window?: number;
  /** 模型的输出上限。够大时几篇新笔记一次写完 */
  output?: number;
  check?: (root: string, notes: NoteDraft[]) => void;
}) {
  const root = mkdtempSync(join(tmpdir(), "vesper-edits-"));
  const database = openDatabase(":memory:");
  try {
    migrate(database.sqlite);
    database.sqlite.exec(
      "INSERT INTO sessions(id,title,subject,updated_at) VALUES ('s','开场','数学',1)",
    );
    database.sqlite
      .prepare(
        "INSERT INTO messages(id,session_id,seq,role,parts) VALUES ('m','s',1,'assistant',?)",
      )
      .run(
        JSON.stringify([{ type: "text", text: input.lesson ?? "行列式定义与例题。".repeat(31) }]),
      );
    mkdirSync(join(root, "数学/线代"), { recursive: true });
    for (const path of input.existing ?? []) {
      mkdirSync(join(root, path, ".."), { recursive: true });
      writeFileSync(join(root, `${path}.md`), "# 笔记");
    }
    if (input.original !== undefined) writeFileSync(join(root, `${chapter}.md`), input.original);
    for (let i = 0; i < (input.count ?? 0); i++)
      writeFileSync(
        join(root, `数学/线代/笔记${String(i).padStart(4, "0")}.md`),
        `# 合成 ${i}\n## 行列式\n${"矩阵的性质和行列式的定义。\n".repeat(170)}`,
      );
    const models = new ModelService({
      secrets: new MemorySecretStore(),
      withFaux: { tokensPerSecond: 0 },
    });
    const ref = { provider: "faux", model: "faux-echo" };
    const model = models.getModel(ref);
    if ((input.window || input.output) && model)
      vi.spyOn(models, "getModel").mockReturnValue({
        ...model,
        contextWindow: input.window ?? 272000,
        maxTokens: input.output ?? model.maxTokens,
      });
    const stream = vi.spyOn(models, "stream");
    const responses = [
      JSON.stringify({
        targets: (input.paths ?? [chapter]).map((path) => ({ path, kind: "章节", reason: "补充" })),
      }),
      ...input.replies,
    ];
    models.scriptFaux(responses.map((r) => fauxAssistantMessage(r)));
    const result = await draftNotes({
      database,
      models,
      ref,
      root,
      sessionId: "s",
      slot: "main",
      now: 123,
      widgetsOf: async () => input.widgets ?? [],
      step: () => {},
    });
    const calls = stream.mock.calls.map(([, ctx]) => ({
      user: ctx.messages[0]?.content as string,
      system: ctx.systemPrompt ?? "",
    }));
    input.check?.(root, result.notes);
    return { ...result, calls, responses };
  } finally {
    database.close();
    rmSync(root, { recursive: true, force: true });
  }
}

it.each([50000, 200000])("%i 字只改中间表格，原文件其余字节不变", async (length) => {
  const row = "| 行列式 | 旧 |";
  const next = "| $\\det$ | 新 |";
  const padding = "无".repeat(length / 2);
  const original = [
    "\uFEFF---",
    "tags: [线代]",
    "---",
    "# 第一章",
    "★ 章首 ==易错==",
    "## 甲",
    "### 知识点",
    padding,
    "## 行列式",
    "### 知识点",
    "| 名 | 值 |",
    "|---|---|",
    row,
    "## 乙",
    padding,
    "[[双链]]",
  ].join("\r\n");
  const { calls, notes } = await scenario({
    original,
    window: 16000,
    replies: [edit(pair(row, `${row}\n${next}`), "01-行列式")],
    check(root, notes) {
      const path = join(root, `${chapter}.md`);
      expect(readFileSync(path, "utf8")).toBe(original);
      expect(writeNotes(root, null, notes, 1)[0]?.ok).toBe(true);
      expect(
        readFileSync(path).equals(Buffer.from(original.replace(row, `${row}\r\n${next}`))),
      ).toBe(true);
    },
  });
  expect(calls).toHaveLength(2);
  for (const call of calls) expect(tokens(call.user) + tokens(call.system)).toBeLessThan(12000);
  expect(calls[1]?.user).toContain("★ 章首 ==易错==");
  expect(calls[1]?.user).toContain("| 名 | 值 |");
  expect(calls[1]?.user).toContain("## 乙");
  expect(calls[1]?.user).not.toContain("只追加");
  expect(calls[1]?.system).not.toContain("完整全文");
  expect(notes[0]?.changes).toEqual([
    { section: "第一章 / 行列式 / 知识点", before: "", after: next },
  ]);
});

it.each([
  [pair("不存在", "改"), "找不到"],
  [pair("知识点", "改"), "多处"],
  [`${pair("唯一原文", "改")}\n${pair("原文", "改")}`, "重叠"],
])("定位出错仅补一次 %s", async (bad, why) => {
  const original = "## 知识点\n唯一原文\n## 知识点\n另一处";
  for (const ok of [true, false]) {
    const result = await scenario({
      original,
      replies: [edit(bad), edit(ok ? pair("唯一原文", "修订") : bad)],
    });
    expect(result.calls).toHaveLength(3);
    expect(result.calls[2]?.user).toContain(why);
    expect(result.calls[2]?.user).toContain("唯一原文");
    if (ok) expect(result.notes[0]?.content).toBe(original.replace("唯一原文", "修订"));
    else if (why === "重叠") {
      // 能定位的那组留下，另一组提醒
      expect(result.notes[0]?.content).toBe(original.replace("唯一原文", "改"));
      expect(result.notes[0]?.warn).toContain("没有放进去");
    } else {
      expect(result.notes).toHaveLength(0);
      expect(result.missed[0]?.reason).toContain(why);
    }
  }
});

it("全文只接收能定位的改动，拒绝重复整篇", async () => {
  const original = "# 章\n原文\n尾段";
  const res = await scenario({
    original,
    replies: [file(original + original), file(original.replace("原文", "现文"))],
  });
  expect(res.calls).toHaveLength(3);
  expect(res.notes[0]?.content).toBe("# 章\n现文\n尾段");
  expect(res.notes[0]?.changes).toEqual([{ section: "章", before: "原文", after: "现文" }]);
});

it("总览不配速查，超额列出，短文件名只用一次", async () => {
  const paths = [
    chapter,
    "数学/线代/00-总览",
    "数学/线代/题型/甲",
    "数学/线代/题型/乙",
    "数学/线代/题型/丙",
  ];
  const result = await scenario({
    paths,
    output: 128000,
    lesson: "例题 $a+b$ 与定义。".repeat(26),
    replies: [
      paths
        .slice(0, 4)
        .map((p) => file("小节", p.split("/").pop()))
        .join("\n"),
    ],
  });
  expect(result.calls).toHaveLength(2);
  expect(result.notes).toHaveLength(4);
  expect(result.missed.map((x) => x.path)).toEqual([
    "数学/线代/题型/丙.md",
    "数学/线代/公式速查/01-行列式.md",
  ]);
});

it("早期作答、改判、讲解首中尾均在两次请求中", async () => {
  const widgets: WidgetView[] = [
    {
      id: "w",
      messageId: "m",
      questionId: null,
      eventId: null,
      kind: "essay",
      status: "answered",
      payload: { stem: "行列式首题" },
      state: {
        result: "correct",
        corrected: true,
        text: `${"答".repeat(500)}作答尾`,
        feedback: `${"说".repeat(400)}说明尾`,
      },
    },
  ];
  const lesson = `开场唯一事实${"例题。".repeat(21000)}\n\n中段独有${"推导".repeat(20000)}尾段独有`;
  const { calls } = await scenario({ widgets, lesson, window: 16000, replies: [file("# 章")] });
  for (const { user } of calls)
    for (const word of [
      "行列式首题",
      "纠正后",
      "无提示做对",
      "作答尾",
      "说明尾",
      "开场唯一事实",
      "中段独有",
      "尾段独有",
      "省略",
    ])
      expect(user).toContain(word);
});

it("千篇同目录只发送候选，写作不重复整个目录", async () => {
  const path = "数学/线代/笔记0999";
  const { calls } = await scenario({
    paths: [path],
    count: 1000,
    replies: [edit(pair("# 合成 999", "# 合成 999\n补充"), path)],
  });
  expect(tokens(calls[0]?.user ?? "")).toBeLessThan(2000);
  expect(tokens(calls[1]?.user ?? "")).toBeLessThan(3500);
  for (const { user } of calls) {
    expect(user.match(/数学\/线代\/笔记\d+/g)?.length ?? 0).toBeLessThan(100);
    expect(user).toMatch(/\d+ 篇未列/);
  }
});

it("同名章节和速查只认完整路径，补写不能拿已完成的章节顶替", async () => {
  const sheet = "数学/线代/公式速查/01-行列式";
  const r = await scenario({
    paths: [chapter, sheet],
    original: "# 行列式\n旧结论",
    replies: [
      `${edit(pair("旧结论", "新结论"))}\n${file("不明确", "01-行列式")}`,
      file("章节内容", chapter),
    ],
  });
  expect(r.notes.map((n) => n.path)).toEqual([`${chapter}.md`]);
  expect(r.missed.map((n) => n.path)).toEqual([`${sheet}.md`]);
  expect(r.calls).toHaveLength(3);
});

it("写入前有人改过就保留外部内容，另一篇可以写成", async () => {
  const other = "数学/线代/题型/展开";
  await scenario({
    paths: [chapter, other],
    original: "# 章\n旧结论",
    replies: [`${edit(pair("旧结论", "新结论"))}\n${file("题型正文", other)}`],
    check(root, notes) {
      const path = join(root, `${chapter}.md`);
      writeFileSync(path, "外部修改");
      expect(writeNotes(root, null, notes, 123).map((x) => x.ok)).toEqual([false, true]);
      expect(readFileSync(path, "utf8")).toBe("外部修改");
      expect(readFileSync(join(root, `${other}.md`), "utf8")).toBe("题型正文\n");
    },
  });
});

it("批改表按学生纠正后的结果撤标，只改有证据的标记", async () => {
  const widgets: WidgetView[] = [
    {
      id: "g",
      messageId: "m",
      kind: "grading",
      questionId: null,
      eventId: null,
      status: "answered",
      payload: {
        stem: "批改",
        rows: [
          {
            no: "1",
            point: "行列式",
            answer: "作答甲",
            correct: "标准甲",
            note: "原说明",
            maxScore: 5,
            questionId: "q",
          },
        ],
      },
      state: {
        rows: [
          {
            result: "correct",
            score: 5,
            corrected: true,
            eventId: "e",
            ai: { result: "wrong", score: 0 },
          },
        ],
      },
    },
  ];
  const original = "==行列式==\n★ 逆矩阵";
  const r = await scenario({
    original,
    widgets,
    replies: [edit(pair(original, "行列式\n 逆矩阵"))],
  });
  expect(r.notes[0]?.content).toBe("行列式\n★ 逆矩阵");
  expect(r.notes[0]?.warn).toContain("保留了原有的★");
  for (const { user } of r.calls) {
    expect(user).toContain("纠正后结果：无提示做对");
    expect(user).toContain("作答甲");
    expect(user).toContain("原说明");
    expect(user).toContain("考点：行列式");
  }
});

it("漏掉一组的结束符时整篇补写，不能只接受第一组", async () => {
  const original = "甲句\n乙句";
  const broken = edit(`${pair("甲句", "新甲")}\n<<<<<<< 原文\n乙句`);
  const good = edit(`${pair("甲句", "新甲")}\n${pair("乙句", "新乙")}`);
  const r = await scenario({ original, replies: [broken, good] });
  expect(r.calls).toHaveLength(3);
  expect(r.notes[0]?.content).toBe("新甲\n新乙");
});

it("规划保留同课程和其他课程相关项，排除不相关目录", async () => {
  const existing = [
    "数学/线代/00-总览",
    "数学/线代/02-矩阵",
    "数学/高数/01-函数",
    "408/算法/行列式求值",
    "英语/写作/作文",
  ];
  const r = await scenario({ existing, replies: [file("# 行列式")] });
  const user = r.calls[0]?.user;
  expect(user).toContain("数学/线代/00-总览");
  expect(user).toContain("数学/线代/02-矩阵");
  expect(user).toContain("408/算法/行列式求值");
  expect(user).not.toContain("数学/高数/01-函数");
  expect(user).not.toContain("英语/写作/作文");
  expect(user).toContain("2 篇未列");
});
