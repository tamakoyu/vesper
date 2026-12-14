import { afterEach, describe, expect, it } from "vitest";
import { type Database, migrate, openDatabase } from "./client.ts";
import { MIGRATIONS } from "./migrations.gen.ts";
import { sessions } from "./schema.ts";
import { SettingsRepo } from "./settings.ts";

let d: Database;
afterEach(() => d?.close());

describe("迁移", () => {
  it("0012 给旧库加标注表，删除原消息或会话都会清掉标注", () => {
    d = openDatabase(":memory:");
    d.sqlite.exec("CREATE TABLE _migrations (tag TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)");
    const previous = d.sqlite.prepare("INSERT INTO _migrations VALUES (?, 1)");
    for (const migration of MIGRATIONS.slice(0, 12)) {
      for (const sql of migration.statements) d.sqlite.exec(sql);
      previous.run(migration.tag);
    }
    d.sqlite.exec(`INSERT INTO sessions (id,title,updated_at) VALUES ('s','学习会话',1);
      INSERT INTO messages (id,session_id,seq,role,parts) VALUES
      ('a','s',1,'assistant','[]'), ('b','s',2,'assistant','[]');`);
    expect(migrate(d.sqlite)).toEqual([
      "0012_session_marks",
      "0013_question_solutions",
      "0014_study_time",
      "0015_weekly",
    ]);
    expect(migrate(d.sqlite)).toEqual([]);
    d.sqlite.exec(`INSERT INTO session_marks (id,session_id,message_id,kind,quote,occurrence)
      VALUES ('first','s','a','key','重点',0), ('second','s','b','weak','薄弱点',0);
      DELETE FROM messages WHERE id = 'a';`);
    expect(d.sqlite.prepare("SELECT id FROM session_marks").all()).toEqual([{ id: "second" }]);
    d.sqlite.exec("DELETE FROM sessions WHERE id = 's'");
    expect(d.sqlite.prepare("SELECT id FROM session_marks").all()).toEqual([]);
  });

  it("0013 给旧题库加答案解析表，删除题目时级联清理", () => {
    d = openDatabase(":memory:");
    d.sqlite.exec("CREATE TABLE _migrations (tag TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)");
    const previous = d.sqlite.prepare("INSERT INTO _migrations VALUES (?, 1)");
    for (const migration of MIGRATIONS.slice(0, 13)) {
      for (const sql of migration.statements) d.sqlite.exec(sql);
      previous.run(migration.tag);
    }
    d.sqlite.exec(`INSERT INTO questions (id, subject, source, type, stem, answer)
      VALUES ('q', '数学', '会话', '解答', '合成题', '原有答案');`);
    expect(migrate(d.sqlite)).toEqual([
      "0013_question_solutions",
      "0014_study_time",
      "0015_weekly",
    ]);
    expect(migrate(d.sqlite)).toEqual([]);
    d.sqlite.exec(`INSERT INTO question_solutions (question_id, content, basis, prompt_version, model)
      VALUES ('q', '{"answer":"新解析"}', 'hash', 1, 'fake/model');`);
    expect(d.sqlite.prepare("SELECT answer FROM questions").get()).toEqual({ answer: "原有答案" });
    expect(
      d.sqlite
        .prepare("SELECT json_extract(content, '$.answer') AS answer FROM question_solutions")
        .get(),
    ).toEqual({ answer: "新解析" });
    d.sqlite.exec("DELETE FROM questions WHERE id = 'q'");
    expect(d.sqlite.prepare("SELECT question_id FROM question_solutions").all()).toEqual([]);
  });

  it("在空库上建出全部表，再跑一次什么都不做", () => {
    d = openDatabase(":memory:");
    expect(migrate(d.sqlite)).toEqual(MIGRATIONS.map((m) => m.tag));
    expect(migrate(d.sqlite)).toEqual([]);
    const tables = d.sqlite
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'notes_fts_%'",
      )
      .all() as { name: string }[];
    const names = tables.map((t) => t.name);
    expect(names).toContain("questions");
    expect(names).toContain("answer_events");
    expect(names).toContain("notes_fts");
  });

  it("外键是开着的", () => {
    d = openDatabase(":memory:");
    migrate(d.sqlite);
    expect(() =>
      d.sqlite
        .prepare(
          "INSERT INTO question_assets (id, question_id, kind, path) VALUES ('a', 'missing', 'page', 'x.png')",
        )
        .run(),
    ).toThrow(/FOREIGN KEY/);
  });

  it("模型用量迁移保留旧行及缓存读，新增字段可区分未知", () => {
    d = openDatabase(":memory:");
    d.sqlite.exec("CREATE TABLE _migrations (tag TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)");
    const previous = d.sqlite.prepare("INSERT INTO _migrations VALUES (?, 1)");
    for (const migration of MIGRATIONS.slice(0, 7)) {
      for (const sql of migration.statements) d.sqlite.exec(sql);
      previous.run(migration.tag);
    }
    d.sqlite.exec(`INSERT INTO model_usage
      (id, at, slot, provider, model, input_tokens, output_tokens, cached_tokens)
      VALUES ('legacy', 123, 'main', 'provider', 'model', 40, 8, 10)`);
    expect(migrate(d.sqlite)).toEqual([
      "0007_model_usage_details",
      "0008_model_reasoning_tokens",
      "0009_ipad_devices",
      "0010_notes_vault",
      "0011_study_setup",
      "0012_session_marks",
      "0013_question_solutions",
      "0014_study_time",
      "0015_weekly",
    ]);
    expect(migrate(d.sqlite)).toEqual([]);
    expect(d.sqlite.prepare("SELECT * FROM model_usage WHERE id = 'legacy'").get()).toMatchObject({
      at: 123,
      input_tokens: 40,
      output_tokens: 8,
      cached_tokens: 10,
      purpose: "unknown",
      cache_write_tokens: null,
      reasoning_tokens: null,
      context_tokens: null,
      context_window: null,
      breakdown: null,
      ms: null,
      stop_reason: null,
      ok: null,
    });
  });

  it("学习设置迁移保留旧会话，也能继续导入未带设置的会话", async () => {
    d = openDatabase(":memory:");
    d.sqlite.exec("CREATE TABLE _migrations (tag TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)");
    const previous = d.sqlite.prepare("INSERT INTO _migrations VALUES (?, 1)");
    for (const migration of MIGRATIONS.slice(0, 11)) {
      for (const sql of migration.statements) d.sqlite.exec(sql);
      previous.run(migration.tag);
    }
    d.sqlite.exec(`INSERT INTO sessions (id, title, updated_at, archived_from)
      VALUES ('legacy', '已导入的会话', 123, 'learnharness'), ('local', '原来的会话', 123, NULL)`);
    expect(migrate(d.sqlite)).toEqual([
      "0011_study_setup",
      "0012_session_marks",
      "0013_question_solutions",
      "0014_study_time",
      "0015_weekly",
    ]);
    expect(migrate(d.sqlite)).toEqual([]);
    await d.db
      .insert(sessions)
      .values({
        id: "imported",
        title: "新导入的会话",
        updatedAt: new Date(123),
        archivedFrom: "learnharness",
      })
      .run();
    expect(
      await d.db
        .select({ id: sessions.id, setup: sessions.setup })
        .from(sessions)
        .orderBy(sessions.id),
    ).toEqual([
      { id: "imported", setup: null },
      { id: "legacy", setup: null },
      { id: "local", setup: null },
    ]);
  });

  it("中文全文检索能搜到子串", () => {
    d = openDatabase(":memory:");
    migrate(d.sqlite);
    d.sqlite
      .prepare("INSERT INTO notes_fts (path, title, body) VALUES (?, ?, ?)")
      .run("a.md", "二重积分", "极坐标换元的面积元素是 r dr dθ");
    const rows = d.sqlite
      .prepare("SELECT path FROM notes_fts WHERE notes_fts MATCH ?")
      .all('"面积元素"') as { path: string }[];
    expect(rows.map((r) => r.path)).toEqual(["a.md"]);
  });
});

describe("SettingsRepo", () => {
  it("读写、覆盖、删除", async () => {
    d = openDatabase(":memory:");
    migrate(d.sqlite);
    const s = new SettingsRepo(d.db);
    expect(await s.get("theme")).toBeUndefined();
    expect(await s.get("theme", { name: "guance" })).toEqual({ name: "guance" });
    await s.set("theme", { name: "xizhao", mode: "dark" });
    await s.set("theme", { name: "xizhao", mode: "light" });
    expect(await s.get("theme")).toEqual({ name: "xizhao", mode: "light" });
    expect(await s.all()).toEqual({ theme: { name: "xizhao", mode: "light" } });
    await s.delete("theme");
    expect(await s.get("theme")).toBeUndefined();
  });
});

describe("计分归类", () => {
  it("默认用重标结果（需复核的小问不算），legacy 用旧归类", async () => {
    const { loadScoreInputs } = await import("./score-inputs.ts");
    d = openDatabase(":memory:");
    migrate(d.sqlite);
    const q = (id: string) =>
      d.sqlite
        .prepare(
          "INSERT INTO questions (id, subject, source, type, stem) VALUES (?, '数学', '真题', '填空', '合成题')",
        )
        .run(id);
    q("q1");
    q("q2");
    d.sqlite.exec(
      "INSERT INTO question_points (question_id, point_id, relation, at, by) VALUES ('q1','旧#A','tested',0,'ai'), ('q2','旧#C','tested',0,'ai')",
    );
    const label = (
      qid: string,
      part: string,
      tested: string[],
      methods: string[],
      status: string,
    ) =>
      d.sqlite
        .prepare(
          "INSERT INTO question_labels (question_id, part, tested, methods, status, version, at) VALUES (?,?,?,?,?,3,0)",
        )
        .run(qid, part, JSON.stringify(tested), JSON.stringify(methods), status);
    label("q1", "(1)", ["新#B"], ["新#M", "新#D"], "草稿");
    label("q1", "(2)", ["新#D"], [], "已复核");
    label("q2", "整题", ["新#E"], [], "需复核");
    const now = loadScoreInputs(d.sqlite).pointMap;
    expect(now.q1).toEqual({ tested: ["新#B", "新#D"], methods: ["新#M"], empty: false });
    expect(now.q2?.tested).toEqual(["旧#C"]);
    expect(loadScoreInputs(d.sqlite, { legacy: true }).pointMap.q1?.tested).toEqual(["旧#A"]);
  });
});
