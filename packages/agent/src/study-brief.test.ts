import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { topicScope } from "@vesper/core";
import { type Database, migrate, openDatabase, SettingsRepo } from "@vesper/db";
import { afterEach, beforeEach, expect, it } from "vitest";
import { openingSubject, studyBrief } from "./study-brief.ts";
import { buildTools } from "./tools.ts";

let database: Database;
const now = Date.parse("2026-12-18");
const determinant = topicScope("数学", "行列式").points.map((p) => p.id);
const tools = new Map(buildTools().map((t) => [t.name, t]));
async function call(name: string, args: Record<string, unknown>) {
  const tool = tools.get(name);
  if (!tool) throw new Error(name);
  return tool.run(
    { database, sessionId: "s", messageId: "m", now: () => now, emit: () => {} },
    args as never,
  );
}

beforeEach(() => {
  database = openDatabase(":memory:");
  migrate(database.sqlite);
  database.sqlite.exec(
    `INSERT INTO sessions(id,title,subject,setup,updated_at) VALUES ('s','开场','数学','{"version":2,"mode":"learn"}',1)`,
  );
});
afterEach(() => database.close());
const brief = (text: string) => studyBrief(database, "s", [{ type: "text", text }], now);

it("合并行列式开场，按考纲分组，掌握证据四档、近期错题、未完计划和题型难度只读", async () => {
  const db = database.sqlite;
  db.exec(`INSERT INTO sessions(id,title,subject,updated_at) VALUES ('last','行列式','数学',1);
  INSERT INTO plans(id,session_id,title,updated_at) VALUES ('p','last','上次',1);
  INSERT INTO questions(id,subject,source,type,stem) VALUES ('q','数学','习题','填空','合成');
  INSERT INTO question_difficulty VALUES ('q',2,1,'ai',0);`);
  db.prepare("INSERT INTO question_points VALUES ('q',?,'tested',0,'ai')").run(
    String(determinant[0]),
  );
  for (const [i, result] of ["correct", "wrong", "correct"].entries()) {
    db.prepare(
      "INSERT INTO answer_events(id,question_id,at,result,context,point_ids) VALUES (?,'q',?,?,'quick',?)",
    ).run(`e${i}`, now - (i === 2 ? 40 : 1) * 86400000, result, JSON.stringify([determinant[i]]));
  }
  db.prepare(
    "INSERT INTO plan_nodes(id,plan_id,label,point_ids,status,ord) VALUES ('n','p','性质',?,'doing',0)",
  ).run(JSON.stringify([determinant[1]]));
  const before = db.prepare("SELECT total_changes()").get();
  const raw = await brief("带我学一下行列式相关章节，在笔记里已经有相关内容，按那个来教就可以");
  expect(db.prepare("SELECT total_changes()").get()).toEqual(before);
  const data = JSON.parse(raw);
  expect(data).toMatchObject({
    科目: "数学",
    章节: ["行列式"],
    路线: { topic: "行列式" },
    上次未完: [determinant[1]],
    近月错题: [["q", "wrong", [determinant[1]]]],
    题库: { 题型: { 填空: 1 }, 难度: { "2": 1 } },
  });
  expect(data.按考纲分组.flat()).toEqual(
    determinant.map((id, i) => [id, ["known", "weak", "likely"][i] ?? "none", i === 0 ? 1 : 0]),
  );
  expect(data.笔记).toContain("未设置");
  expect(data.允许).toContain("先讲后练");
});

it.each([
  "一元函数微分学",
  "定积分与不定积分",
  "不定积分与定积分",
  "不定积分",
  "定积分",
  "第一类曲线积分",
  "函数基础",
])("范围和路线枚举一致 %s", async (term) => {
  const raw = await brief(`学一下${term}`);
  const data = JSON.parse(raw);
  expect(data.路线.topic).toBe(term);
  expect(data.歧义).toEqual([]);
  const ids = topicScope("数学", term).points.map((p) => p.id);
  expect(ids.length).toBeGreaterThan(1);
  expect(data.按考纲分组.flat().map(([id]: string[]) => id)).toEqual(ids);
  expect(raw.length).toBeLessThanOrEqual(4800);
  if (term === "一元函数微分学") expect(data.必要前置.length).toBeGreaterThan(0);
});

it("同名范围保留歧义，精确细点不扩章", async () => {
  expect(JSON.parse(await brief("学函数")).歧义).toEqual(["函数基础", "函数、极限、连续"]);
  expect(JSON.parse(await brief("范德蒙德行列式")).按考纲分组.flat()).toHaveLength(1);
});

it("408 图片题与批改无需章统计，纯图片不推断数学或批改", async () => {
  expect(openingSubject("只讲这道408题")).toBe("408");
  expect(openingSubject("")).toBe("其他");
  for (const mode of ["explain", "paper-review", undefined]) {
    database.sqlite
      .prepare("UPDATE sessions SET setup=?,subject=?")
      .run(JSON.stringify({ version: 2, mode }), mode ? "408" : null);
    const data = JSON.parse(
      await studyBrief(
        database,
        "s",
        [
          { type: "image", path: "uploads/synthetic.png", mime: "image/png" },
          { type: "text", text: mode ? "二叉树" : "" },
        ],
        now,
      ),
    );
    expect(data.科目).toBe(mode ? "408" : "待确认");
    expect(data.材料.join("")).toContain("图片");
    expect(data.学习情况).not.toBe(mode ? "从零学习" : "批改讲评");
    expect(data).not.toHaveProperty("按考纲分组");
    expect(data).not.toHaveProperty("题库");
  }
});

it("真实笔记工具的参数、空结果、证据、权限和版本错误均给出修正", async () => {
  expect((await call("notes_search", { query: "" })).output).toContain("参数错误");
  expect((await call("notes_search", { query: "行列式" })).output).toContain("证据不足");
  const root = mkdtempSync(join(tmpdir(), "l4-synthetic-"));
  try {
    await new SettingsRepo(database.db).set("notes.vaultPath", root);
    mkdirSync(join(root, "数学"));
    const path = "数学/线代.md";
    const text = `# 线代\n## 矩阵\n${"早".repeat(15000)}\n## 行列式\n==逆序数==\n★ 交换两行`;
    writeFileSync(join(root, path), text);
    expect((await call("notes_read", { path: "../线代" })).output).toContain("不允许");
    expect((await call("notes_read", { path: "其他" })).output).toContain("没有结果");
    const raw = await brief("行列式");
    const hit = JSON.parse(raw).笔记[0];
    expect(hit.命中).toEqual([[text.indexOf("## 行列式"), "行列式"]]);
    expect(raw).toContain("★ 交换两行");
    expect(raw).toContain("==逆序数==");
    expect(raw.length).toBeLessThan(2400);
    expect(
      (await call("notes_read", { path, heading: "行列式", version: hit.version })).output,
    ).toMatchObject({ 正文: "## 行列式\n==逆序数==\n★ 交换两行" });
    writeFileSync(join(root, path), "有变化");
    expect(
      (await call("notes_read", { path, version: hit.version, offset: 15000 })).output,
    ).toContain("版本过期");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("coverage 按层批查，章名给可执行修正，exam_focus 默认保留完整 id 和缺口", async () => {
  const ids = topicScope("数学", "行列式").leaves.map((l) => l.id);
  const correction = String((await call("coverage", { point: "行列式" })).output);
  expect(correction).toContain(JSON.stringify({ level: "leaf", ids }));
  expect((await call("coverage", { level: "leaf", ids })).output).toMatchObject({
    考点: ids.map((id) => ({ id })),
  });
  expect((await call("coverage", { level: "point", ids: determinant })).output).toMatchObject({
    掌握依据: Object.fromEntries(determinant.map((id) => [id, { tier: "none" }])),
  });
  expect((await call("coverage", { level: "leaf", ids: determinant })).output).toContain(
    "参数错误",
  );
  const summary = (await call("exam_focus", { point: "行列式" })).output;
  expect(summary).toMatchObject({
    分组: ids.map((id) => ({ id })),
    细知识点: determinant.map((id) => ({ id, 缺主考标注: true })),
  });
  const detail = (await call("exam_focus", { point: "行列式", detail: true })).output;
  expect(JSON.stringify(summary).length).toBeLessThan(JSON.stringify(detail).length);
  expect(JSON.stringify(detail)).not.toContain("下一步");
});

it("年份、卷别、T 题号和小问优先精确，缺卷别提示核对，不能退回别卷", async () => {
  const add = database.sqlite.prepare(
    "INSERT INTO questions(id,subject,source,paper,year,number,type,stem) VALUES (?,?,'真题',?,?,?,'填空','合成')",
  );
  add.run("exact", "数学", "2014 数学一", 2014, "5");
  add.run("wrong-volume", "数学", "2014 数学二", 2014, "5");
  add.run("wrong-year", "数学", "2015 数学一", 2015, "5");
  add.run("wrong-no", "数学", "2014 数学一", 2014, "15");
  add.run("wrong-subject", "英语", "2014 英语一", 2014, "5");
  add.run("part2", "数学", "数学（一） 2014", 2014, "13(2)");
  add.run("part1", "数学", "数学（一） 2014", 2014, "13(1)");
  for (const query of ["2014 数一 T5", "２０１４年数学１第 5 题", "数一2014 t05 关键词"]) {
    const out = String((await call("bank_search", { query })).output);
    expect(out).toContain("exact");
    expect(out).not.toContain("wrong");
  }
  for (const query of ["2014 数一 T13（2）", "2014年数学一第 13 题第2小问", "2014 数学一 T13-2"]) {
    const out = String((await call("bank_search", { query })).output);
    expect(out).toContain("part2");
    expect(out).not.toContain("part1");
  }
  expect((await call("bank_search", { query: "2014 T5" })).output).toContain("证据不足");
  expect((await call("bank_search", { query: "2014 数三 T5" })).output).toContain("没有结果");
});

it("保留明确限制，排除没要求学的相近专题", async () => {
  const data = JSON.parse(await brief("只学定积分，不学不定积分，不用笔记，30分钟直接开始"));
  expect(data.路线).toEqual({ topic: "定积分" });
  expect(data.笔记).toContain("不用笔记");
  expect(data.要求).toEqual(["30分钟", "直接开始"]);
});

it("笔记按块取同章原文，严格限定篇章，目录跳过代码和说明", async () => {
  const root = mkdtempSync(join(tmpdir(), "n3-"));
  try {
    await new SettingsRepo(database.db).set("notes.vaultPath", root);
    const path = "数学/线代/公式速查/01-行列式.md";
    const chapter = "数学/线代/01-行列式.md";
    mkdirSync(join(root, "数学/线代/公式速查"), { recursive: true });
    const source =
      "\uFEFF---\r\n# 头\r\n---\r\n# 行列式\r\n## 表\r\n|公式|范围|\r\n|---|---|\r\n|别的|行|\r\n|$\\begin{vmatrix}a&b\\\\c&d\\end{vmatrix}=ad-bc$|全体|\r\n## 说明\r\n普通 ★ 说明\n```c\n# 伪标题\nif(a==b && c==d){}\n```";
    writeFileSync(join(root, path), source);
    writeFileSync(
      join(root, chapter),
      "# 行列式\n## 性质\n### 知识点\n交换\n## 定义\n### 知识点\n- 二阶：定义原句\n",
    );
    const read = async (args: Record<string, unknown>) =>
      (await call("notes_read", { path, ...args })).output;
    for (const query of ["二阶行列式", "2×2 行列式"]) {
      const result = await read({ query });
      expect(result).toMatchObject({
        status: "hit",
        blocks: [
          {
            path,
            body: expect.stringContaining("ad-bc"),
            header: expect.stringContaining("|公式|范围|"),
          },
          { path: chapter, body: expect.stringContaining("定义原句") },
        ],
      });
      const [b] = (result as { blocks: { start: number; end: number; body: string }[] }).blocks;
      expect(source.slice(b?.start, b?.end)).toBe(b?.body);
    }
    expect(JSON.stringify(await read({ index: true }))).not.toMatch(/伪标题|★|==|头/);
    expect(JSON.stringify(await read({ query: "定义原句", scope: "file" }))).toContain("没有结果");
    expect(JSON.stringify(await read({ query: "ad − bc", heading: "说明" }))).toContain("没有结果");
    expect(
      JSON.stringify(await read({ path: chapter, query: "定义原句", heading: "知识点" })),
    ).toContain("定义原句");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("只搜学科目录，同义词、公式和对象有边界，续读校验版本", async () => {
  const root = mkdtempSync(join(tmpdir(), "n3-"));
  try {
    await new SettingsRepo(database.db).set("notes.vaultPath", root);
    for (const name of ["数学", "计划", "408"]) mkdirSync(join(root, name));
    const path = "数学/推导.md";
    const body = `$$\r\n${"a_{12} = b \\\\\r\n".repeat(900)}$$`;
    writeFileSync(
      join(root, path),
      `# 不定积分\n反常积分\n范德蒙德\n麦克劳林\n\n行列式\n\n二阶矩阵\n\n${body}`,
    );
    writeFileSync(join(root, "计划/计划.md"), "泰勒 定积分 二阶行列式");
    writeFileSync(join(root, "408/C.md"), "```c\nad-bc\n```");
    for (const query of ["二阶行列式", "Taylor", "定积分", "ad − bc"])
      expect(JSON.stringify((await call("notes_search", { query })).output)).toContain("没有结果");
    for (const query of ["广义积分", "Vandermonde"])
      expect((await call("notes_search", { query })).output).toMatchObject({ status: "hit" });
    const first = (await call("notes_search", { query: "a_12" })).output as {
      cursor: string;
      blocks: { body: string }[];
    };
    expect(first.cursor).toBeTruthy();
    let result = first,
      s = "";
    for (let i = 0; i < 10; i++) {
      s += result.blocks[0]?.body;
      if (!result.cursor) break;
      result = (await call("notes_read", { cursor: result.cursor })).output as typeof first;
    }
    expect(s).toBe(body);
    writeFileSync(join(root, path), "改过");
    expect((await call("notes_read", { cursor: first.cursor })).output).toContain("版本过期");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("学生限定这篇时同章也不查，明确解除才扩大范围", async () => {
  const root = mkdtempSync(join(tmpdir(), "n3-only-"));
  try {
    await new SettingsRepo(database.db).set("notes.vaultPath", root);
    const path = "数学/线代/公式速查/01-示例.md";
    mkdirSync(join(root, "数学/线代/公式速查"), { recursive: true });
    writeFileSync(join(root, path), "本篇原句");
    writeFileSync(join(root, "数学/线代/01-示例.md"), "别篇原句");
    const say = (seq: number, text: string) =>
      database.sqlite
        .prepare("INSERT INTO messages(id,session_id,seq,role,parts) VALUES (?,'s',?,'user',?)")
        .run(`u${seq}`, seq, JSON.stringify([{ type: "text", text }]));
    say(1, `只看这篇：${path}`);
    expect((await call("notes_read", { path, query: "本篇原句" })).output).toMatchObject({
      status: "hit",
    });
    expect((await call("notes_read", { path, query: "别篇原句" })).output).toContain("没有结果");
    expect((await call("notes_search", { query: "别篇原句" })).output).toContain("没有结果");
    say(2, "现在可以查其他笔记了");
    expect((await call("notes_read", { path, query: "别篇原句" })).output).toMatchObject({
      status: "hit",
    });
    for (const [i, text] of ["不能只看这篇", "不是只看这篇笔记", "别只用本篇"].entries()) {
      say(i + 3, text);
      expect((await call("notes_search", { query: "别篇原句" })).output).toMatchObject({
        status: "hit",
      });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
