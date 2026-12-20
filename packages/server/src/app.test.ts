import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { exactPoints } from "@vesper/core";
import { migrate, openDatabase, SCORE_SETTING_KEYS, SettingsRepo } from "@vesper/db";
import {
  FAUX_PROVIDER,
  MemorySecretStore,
  type ModelCatalogCache,
  ModelService,
  type ProviderInfo,
} from "@vesper/models";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type App, createApp } from "./app.ts";
import { sessionTitle } from "./chat.ts";
import type { ServerMessage } from "./hub.ts";
import { allowedIpadRoute } from "./ipad.ts";
import { learnHarnessToken } from "./routes/english.ts";

const TOKEN = "t0ken";
let app: App | undefined;

async function make(filesDir?: string, database = openDatabase(":memory:")) {
  migrate(database.sqlite);
  app = await createApp({
    database,
    secrets: new MemorySecretStore(),
    token: TOKEN,
    dev: true,
    catalogFetch: async () => Response.json({ data: [] }),
    ...(filesDir ? { filesDir } : {}),
  });
  return app.fastify;
}

const h = { "x-vesper-token": TOKEN, host: "127.0.0.1:4321" };

afterEach(async () => {
  await app?.fastify.close();
  app = undefined;
  vi.unstubAllGlobals();
});

it("用绝对路径打开 Obsidian 笔记，正确编码中文、空格和井号", async () => {
  const root = mkdtempSync(join(tmpdir(), "夕星 笔记-"));
  const database = openDatabase(":memory:");
  try {
    const f = await make(undefined, database);
    await new SettingsRepo(database.db).set("notes.vaultPath", root);
    const response = await f.inject({
      method: "POST",
      url: "/api/notes/open",
      headers: h,
      payload: { path: "数学\\极限 #1.MD" },
    });
    expect(response.statusCode).toBe(200);
    const { url } = response.json<{ url: string }>();
    expect(new URL(url).searchParams.get("path")).toBe(
      join(realpathSync(root), "数学", "极限 #1.MD"),
    );
    expect(url).toContain("%20%231.MD");
  } finally {
    await app?.fastify.close();
    app = undefined;
    database.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("从临时 LearnHarness 目录读取两种设置格式的墨墨 token", () => {
  const root = mkdtempSync(join(tmpdir(), "vesper-lh-"));
  const folder = join(root, "plugins", "kaoyan", "data");
  const file = join(folder, "settings.json");
  try {
    expect(learnHarnessToken(root)).toBe("");
    mkdirSync(folder, { recursive: true });
    writeFileSync(file, JSON.stringify({ momoToken: " flat " }));
    expect(learnHarnessToken(root)).toBe("flat");
    writeFileSync(
      file,
      `\uFEFF\r\n${JSON.stringify({ version: 1, value: { momoToken: "wrapped" } })}`,
    );
    expect(learnHarnessToken(root)).toBe("wrapped");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("墨墨桌面启动同步", () => {
  it("服务先可用，后台与同时手动触发合并，进度和词汇一起更新", async () => {
    const db = openDatabase(":memory:");
    migrate(db.sqlite);
    const secrets = new MemorySecretStore();
    await secrets.set("momo.token", "fixture-token");
    const settings = new SettingsRepo(db.db);
    await settings.set(SCORE_SETTING_KEYS.momoSync, {
      at: Date.now() - 20 * 60_000,
      checkedAt: Date.now() - 20 * 60_000,
      progress: { finished: 1, total: 10 },
      error: "",
    });
    const insert = db.sqlite.prepare(
      "INSERT INTO momo_words (spelling, next_study, study_count) VALUES (?, ?, 1)",
    );
    for (let i = 0; i < 50; i++) insert.run(`word${i}`, Date.UTC(2030, 0, 1 + i));
    let resolveProgress!: (response: Response) => void;
    const progress = new Promise<Response>((resolve) => {
      resolveProgress = resolve;
    });
    const fetchMomo = vi.fn((url: string) =>
      url.endsWith("/get_study_progress")
        ? progress
        : Promise.resolve(
            Response.json({
              success: true,
              data: { records: [{ voc_id: "new", voc_spelling: "updated" }] },
            }),
          ),
    );
    vi.stubGlobal("fetch", fetchMomo);
    app = await createApp({ database: db, secrets, token: TOKEN, syncMomoOnStart: true });
    const f = app.fastify;
    const received = vi.fn();
    f.addHook("preHandler", async (req) => {
      if (req.url === "/api/momo/sync") received();
    });
    let manual: PromiseLike<unknown> | undefined;
    try {
      await f.listen({ host: "127.0.0.1", port: 0 });
      await vi.waitFor(() => expect(fetchMomo).toHaveBeenCalledTimes(1));
      expect((await f.inject({ url: "/api/health", headers: h })).statusCode).toBe(200);
      expect((await f.inject({ url: "/api/momo", headers: h })).json()).toMatchObject({
        words: 50,
      });
      const request = f
        .inject({ method: "POST", url: "/api/momo/sync", headers: h, payload: { force: true } })
        .then((response) => response);
      manual = request;
      await vi.waitFor(() => expect(received).toHaveBeenCalled());
      resolveProgress(
        Response.json({ success: true, data: { progress: { finished: 3, total: 10 } } }),
      );
      expect((await request).json()).toMatchObject({ words: 1 });
      expect(fetchMomo).toHaveBeenCalledTimes(2);
      expect((await f.inject({ url: "/api/momo", headers: h })).json()).toMatchObject({
        words: 1,
        sync: { progress: { finished: 3, total: 10 }, error: "" },
      });
    } finally {
      resolveProgress(Response.json({ success: true }));
      await manual;
      await f.close();
      app = undefined;
      db.close();
    }
  });

  it.each([true, false])("启动检查会跳过近期缓存或无 token（已配置 %s）", async (configured) => {
    const db = openDatabase(":memory:");
    migrate(db.sqlite);
    const secrets = new MemorySecretStore();
    if (configured) await secrets.set("momo.token", "fixture-token");
    const readToken = vi.spyOn(secrets, "get");
    const fetchMomo = vi.fn();
    vi.stubGlobal("fetch", fetchMomo);
    db.sqlite.exec("INSERT INTO momo_words (spelling, study_count) VALUES ('cached', 1)");
    const settings = new SettingsRepo(db.db);
    const now = Date.now();
    await settings.set(SCORE_SETTING_KEYS.momoSync, {
      at: now,
      checkedAt: now,
      progress: null,
      error: "",
    });
    app = await createApp({ database: db, secrets, token: TOKEN, syncMomoOnStart: true });
    const f = app.fastify;
    try {
      await f.listen({ host: "127.0.0.1", port: 0 });
      await vi.waitFor(() => expect(readToken).toHaveBeenCalledWith("momo.token"));
      expect(fetchMomo).not.toHaveBeenCalled();
      expect((await f.inject({ url: "/api/momo", headers: h })).json()).toMatchObject({
        tokenSet: configured,
        words: 1,
        sync: { checkedAt: now },
      });
    } finally {
      await f.close();
      app = undefined;
      db.close();
    }
  });
});

describe("会话管理", () => {
  it("重命名会话，删除主线和支线的对话时保留学习记录", async () => {
    const db = openDatabase(":memory:");
    try {
      const f = await make(undefined, db);
      db.sqlite.exec(`INSERT INTO sessions (id,title,parent_id,updated_at) VALUES
        ('root','旧名称',NULL,1), ('branch','支线','root',1), ('other','其他会话',NULL,2);
        INSERT INTO messages (id,session_id,seq,role,parts) VALUES
        ('m1','root',1,'user','[]'), ('m2','branch',1,'user','[]'), ('m3','other',1,'user','[]');
        INSERT INTO settlements (id,session_id,by,items,covers_up_to,settled_at)
        VALUES ('result','root','user','[]',1,1);
        INSERT INTO questions (id,subject,source,type,stem) VALUES ('q','数学','会话','解答','题干');
        INSERT INTO answer_events (id,question_id,at,result,context,session_id)
        VALUES ('answer','q',1,'correct','session','root');
        UPDATE sessions SET subject='数学' WHERE id='root';
        INSERT INTO study_time VALUES ('spent','root',1,61001,61,'teach',NULL);`);
      const url = "/api/sessions/root";
      const patch = (title: string) =>
        f.inject({ method: "PATCH", url, headers: h, payload: { title } });
      expect((await patch("  ")).statusCode).toBe(400);
      expect((await patch(" 新名称 ")).json()).toEqual({ title: "新名称" });
      expect((await f.inject({ url, headers: h })).json()).toMatchObject({ title: "新名称" });

      expect((await f.inject({ method: "DELETE", url, headers: h })).statusCode).toBe(200);
      expect((await f.inject({ url, headers: h })).statusCode).toBe(404);
      expect((await f.inject({ url: "/api/sessions/branch", headers: h })).statusCode).toBe(404);
      expect((await patch("试图恢复")).statusCode).toBe(404);
      expect((await f.inject({ url: "/api/sessions", headers: h })).json()).toEqual([
        { id: "other", title: "其他会话", updatedAt: 2, studySeconds: 0 },
      ]);
      expect(db.sqlite.prepare("SELECT id FROM messages").all()).toEqual([{ id: "m3" }]);
      expect(db.sqlite.prepare("SELECT title FROM sessions WHERE id='root'").get()?.title).toBe("");
      expect(
        (await f.inject({ url: "/api/study-time?from=0&to=100000", headers: h })).json(),
      ).toMatchObject({ total: 61, sessions: { root: 61 }, subjects: { 数学: 61 } });
      expect(db.sqlite.prepare("SELECT session_id FROM settlements").get()).toEqual({
        session_id: "root",
      });
      expect(db.sqlite.prepare("SELECT session_id FROM answer_events").get()).toEqual({
        session_id: "root",
      });
    } finally {
      db.close();
    }
  });
});

describe("删除会话时回退学习记录", () => {
  it("勾选回退：删掉作答、结算、讲过的点；只在这里错过的移出错题本，别处也错过的留着；拾星跟着变", async () => {
    const db = openDatabase(":memory:");
    try {
      const f = await make(undefined, db);
      const mistake = (id: string, q: string, first: string) =>
        `INSERT INTO mistakes (id,question_id,first_event_id,state,due,stability,fsrs_difficulty)
         VALUES ('${id}','${q}','${first}','new',0,0,0);`;
      db.sqlite.exec(`INSERT INTO sessions (id,title,parent_id,updated_at) VALUES
        ('root','要删的',NULL,1), ('branch','支线','root',1), ('other','其他会话',NULL,2);
        INSERT INTO questions (id,subject,source,type,stem) VALUES
          ('q1','数学','会话','单选','只在这里错'), ('q2','数学','会话','单选','别处也错'),
          ('q3','数学','会话','单选','在这里对');
        INSERT INTO answer_events (id,question_id,at,result,context,session_id,mistake_id) VALUES
          ('e1','q1',10,'wrong','session','root',NULL),
          ('e2','q2',20,'wrong','session','branch',NULL),
          ('e3','q3',30,'correct','session','root',NULL),
          ('e4','q2',40,'careless','session','other',NULL),
          ('redo','q1',50,'correct','redo',NULL,'m1');
        ${mistake("m1", "q1", "e1")}${mistake("m2", "q2", "e2")}
        INSERT INTO mistake_reviews (id,mistake_id,event_id,rating,at) VALUES ('r1','m1','redo',3,50);
        INSERT INTO settlements (id,session_id,by,items,covers_up_to,settled_at)
          VALUES ('s1','root','user','[]',1,1), ('s2','other','user','[]',1,1);
        INSERT INTO coverage (id,point_id,status,session_id,at)
          VALUES ('c1','p','taught','root',1), ('c2','p','taught','other',1);
        INSERT INTO study_time VALUES ('spent','root',1,61001,61,'teach',NULL),
          ('other-time','other',1,21001,21,'practice',NULL);`);
      const url = "/api/sessions/root";
      // 删除前先看这次会话（连同支线）记了什么
      expect((await f.inject({ url: `${url}/footprint`, headers: h })).json()).toEqual({
        answers: 3,
        mistakes: 1,
        settlements: 1,
        taught: 1,
      });
      expect(
        (await f.inject({ method: "DELETE", url: `${url}?rollback=1`, headers: h })).statusCode,
      ).toBe(200);
      const ids = (sql: string) =>
        (db.sqlite.prepare(sql).all() as { id: string }[]).map((r) => r.id);
      // 会话里的作答都删了；别的会话和错题重做的留着
      expect(ids("SELECT id FROM answer_events ORDER BY id")).toEqual(["e4", "redo"]);
      // q1 只在这里错过：移出错题本（复习记录随之删掉，重做那次作答留着但不再挂在错题上）
      // q2 别处也错过：留着，第一次答错改指别处那次
      expect(db.sqlite.prepare("SELECT id, first_event_id FROM mistakes").all()).toEqual([
        { id: "m2", first_event_id: "e4" },
      ]);
      expect(ids("SELECT id FROM mistake_reviews")).toEqual([]);
      expect(
        db.sqlite.prepare("SELECT mistake_id FROM answer_events WHERE id = 'redo'").get(),
      ).toEqual({ mistake_id: null });
      expect(ids("SELECT id FROM settlements")).toEqual(["s2"]);
      expect(ids("SELECT id FROM coverage")).toEqual(["c2"]);
      expect(
        (await f.inject({ url: "/api/study-time?from=0&to=100000", headers: h })).json(),
      ).toMatchObject({ total: 21, sessions: { other: 21 } });
      // 拾星从剩下的记录重算，接口照常能读
      expect((await f.inject({ url: "/api/sky/overview", headers: h })).statusCode).toBe(200);
      // 删过的会话不能再看
      expect((await f.inject({ url: `${url}/footprint`, headers: h })).statusCode).toBe(404);
    } finally {
      db.close();
    }
  });
});

it("路线接口支持配对 iPad，校验范围和存档，续学列表合并专题", async () => {
  const db = openDatabase(":memory:");
  try {
    const f = await make(undefined, db);
    const writeSession =
      db.sqlite.prepare(`INSERT INTO sessions(id,title,subject,phase,archived_from,setup,updated_at)
      VALUES (?,?,'数学','diagnose',?, ?, ?)`);
    const writeScope =
      db.sqlite.prepare(`INSERT INTO widgets(id,session_id,message_id,kind,payload,state,status,created_at)
      VALUES (?,?,'m','scope',?,?,'answered',?)`);
    const points = ["a", "b", "c"];
    const setup = { kind: "chapter-study", depth: "solid", minutes: 30 };
    const route = { ...setup, pins: {}, now: ["a", "b"], later: ["c"] };
    const at = Date.now() - 10_000;
    for (const [i, session] of ["old", "new", "archive"].entries()) {
      writeSession.run(
        session,
        "同名专题",
        session === "archive" ? "learnharness" : null,
        JSON.stringify(setup),
        at + i,
      );
      writeScope.run(
        session,
        session,
        JSON.stringify({
          stem: "",
          title: "同名专题",
          topic: "合成",
          scope: [
            {
              role: "core",
              name: "组",
              leaf: "组",
              points: points.map((id) => ({ id, name: id })),
            },
          ],
        }),
        JSON.stringify({ scope: { marks: {}, route } }),
        at + i,
      );
    }
    expect(allowedIpadRoute("GET", "/api/routes")).toBe(true);
    expect(allowedIpadRoute("POST", "/api/widgets/:id/route")).toBe(true);
    const visit = await f.inject({ url: "/api/routes", headers: h });
    expect(visit.statusCode).toBe(200);
    expect(visit.json()).toMatchObject([
      {
        sessionId: "new",
        topic: "合成",
        known: 0,
        total: 3,
        kind: "chapter-study",
        depth: "solid",
      },
    ]);
    expect(visit.json()).toHaveLength(1);
    const pin = (id: string, pointId: string, to: string | null) =>
      f.inject({
        method: "POST",
        url: `/api/widgets/${id}/route`,
        headers: h,
        payload: { pointId, to },
      });
    expect((await pin("archive", "a", "later")).statusCode).toBe(400);
    expect((await pin("new", "unknown", "later")).statusCode).toBe(400);
    expect((await pin("new", "c", "tomorrow")).statusCode).toBe(400);
    const moved = await pin("new", "c", "now");
    expect(moved.statusCode).toBe(200);
    expect(moved.json().state.scope.route).toMatchObject({
      now: ["a", "c"],
      later: ["b"],
      pins: { c: "now" },
    });
    const undo = await pin("new", "c", null);
    expect(undo.json().state.scope.route).toMatchObject({
      now: ["a", "b"],
      later: ["c"],
      pins: {},
    });
  } finally {
    await app?.fastify.close();
    app = undefined;
    db.close();
  }
});

it("测底重测接口校验范围与只读权限，撤销后恢复带入结论", async () => {
  const db = openDatabase(":memory:");
  try {
    const f = await make(undefined, db);
    db.sqlite.exec(`INSERT INTO sessions(id,title,phase,archived_from,updated_at) VALUES
      ('main','摸底','diagnose',NULL,1), ('archive','旧会话','diagnose','learnharness',1);`);
    const stmt =
      db.sqlite.prepare(`INSERT INTO widgets(id,session_id,message_id,kind,payload,state,status)
      VALUES (?,?,'m','scope',?,?,'open')`);
    const payload = JSON.stringify({
      stem: "范围",
      scope: [{ points: [{ id: "prior" }, { id: "new" }] }],
    });
    const state = JSON.stringify({
      scope: {
        marks: { prior: "known" },
        reasons: { prior: { text: "今天做对", carried: true } },
        prior: { prior: { tier: "known" } },
      },
    });
    stmt.run("scope", "main", payload, state);
    stmt.run("archived-scope", "archive", payload, state);
    const retest = (widgetId: string, pointId: string, on: unknown) =>
      f.inject({
        method: "POST",
        url: `/api/widgets/${widgetId}/retest`,
        headers: h,
        payload: { pointId, on },
      });
    expect(allowedIpadRoute("POST", "/api/widgets/:id/retest")).toBe(true);
    expect((await retest("scope", "prior", "true")).statusCode).toBe(400);
    expect((await retest("scope", "new", true)).statusCode).toBe(400);
    expect((await retest("archived-scope", "prior", true)).statusCode).toBe(400);
    const view = await f.inject({ url: "/api/sessions/archive", headers: h });
    expect(view.json()).toMatchObject({ readOnly: true, widgets: [{ kind: "scope" }] });
    const on = await retest("scope", "prior", true);
    expect(on.statusCode).toBe(200);
    expect(on.json().state.scope).toMatchObject({ marks: {}, retest: ["prior"] });
    expect(on.json().state.scope.marks).toEqual({});
    const off = await retest("scope", "prior", false);
    expect(off.statusCode).toBe(200);
    expect(off.json().state.scope).toMatchObject({ marks: { prior: "known" }, retest: [] });
  } finally {
    await app?.fastify.close();
    app = undefined;
    db.close();
  }
});

it("主线划词标注校验所属回复、重复改类型、限制条数，并随会话清空", async () => {
  const db = openDatabase(":memory:");
  try {
    const f = await make(undefined, db);
    db.sqlite.exec(`INSERT INTO sessions (id,title,parent_id,archived_from,updated_at) VALUES
      ('root','主线',NULL,NULL,1), ('other','另一条主线',NULL,NULL,1),
      ('branch','支线','root',NULL,1), ('archive','存档',NULL,'learnharness',1);
      INSERT INTO messages (id,session_id,seq,role,parts) VALUES
      ('reply','root',1,'assistant','[]'), ('user','root',2,'user','[]'),
      ('otherReply','other',1,'assistant','[]'), ('branchReply','branch',1,'assistant','[]'),
      ('archivedReply','archive',1,'assistant','[]');`);
    const base = { messageId: "reply", kind: "weak", quote: "关键 原话", occurrence: 0 };
    const url = "/api/sessions/root";
    const add = (changes: Record<string, unknown> = {}, sessionUrl = url) =>
      f.inject({
        method: "POST",
        url: `${sessionUrl}/marks`,
        headers: h,
        payload: { ...base, ...changes },
      });
    const read = async () => (await f.inject({ url, headers: h })).json().marks;
    for (const bad of [
      { messageId: "missing" },
      { messageId: "user" },
      { messageId: "otherReply" },
      { kind: "other" },
      { quote: "　\t" },
      { quote: "字".repeat(4001) },
      { occurrence: -1 },
      { occurrence: 1.5 },
      { occurrence: "0" },
    ])
      expect((await add(bad)).statusCode).toBe(400);
    expect((await add({ messageId: "branchReply" }, "/api/sessions/branch")).statusCode).toBe(400);
    expect((await add({ messageId: "archivedReply" }, "/api/sessions/archive")).statusCode).toBe(
      400,
    );
    expect(await read()).toEqual([]);

    const first = await add();
    expect(first.statusCode).toBe(200);
    const mark = first.json();
    const duplicate = await add({ kind: "key", quote: "关键原话" });
    expect(duplicate.json()).toEqual({ ...mark, kind: "key" });
    expect((await add({ occurrence: 1 })).json().id).not.toBe(mark.id);
    expect((await add({ quote: "原话" })).statusCode).toBe(200);
    expect(await read()).toHaveLength(3);

    const markUrl = `/api/marks/${mark.id}`;
    const change = (kind: string, markPath = markUrl) =>
      f.inject({ method: "PATCH", url: markPath, headers: h, payload: { kind } });
    expect((await change("其它")).statusCode).toBe(400);
    expect((await change("weak", "/api/marks/missing")).statusCode).toBe(404);
    expect((await change("weak")).statusCode).toBe(200);
    expect(await read()).toContainEqual(mark);

    const more = db.sqlite.prepare(`INSERT INTO session_marks
      (id,session_id,message_id,kind,quote,occurrence) VALUES (?,'root','reply','key','上限测试',?)`);
    for (let i = 0; i < 196; i++) more.run(`mark-${i}`, i);
    const last = await Promise.all([add({ quote: "末条甲" }), add({ quote: "末条乙" })]);
    expect(last.map((r) => r.statusCode).sort()).toEqual([200, 400]);
    expect((await add({ kind: "key" })).json().id).toBe(mark.id);
    expect(await read()).toHaveLength(200);
    expect((await f.inject({ method: "DELETE", url: markUrl, headers: h })).statusCode).toBe(200);
    expect((await f.inject({ method: "DELETE", url: markUrl, headers: h })).statusCode).toBe(404);
    expect(await read()).toHaveLength(199);

    expect((await f.inject({ method: "DELETE", url, headers: h })).statusCode).toBe(200);
    expect(db.sqlite.prepare("SELECT archived_from FROM sessions WHERE id = 'root'").get()).toEqual(
      {
        archived_from: "deleted",
      },
    );
    expect(db.sqlite.prepare("SELECT id FROM session_marks").all()).toEqual([]);
  } finally {
    db.close();
  }
});

describe("题库编辑", () => {
  it("无勘误标记的题可修改选项和分值，再恢复原值", async () => {
    const db = openDatabase(":memory:");
    try {
      const f = await make(undefined, db);
      const options = [
        { key: "A", text: "原选项" },
        { key: "B", text: "另一项" },
      ];
      db.sqlite
        .prepare(`INSERT INTO questions (id, subject, source, type, stem, options, score)
          VALUES ('q1', '数学', '习题', '单选', '题干', ?, 5)`)
        .run(JSON.stringify(options));
      const url = "/api/questions/q1";
      const editUrl = `${url}/typo`;
      const edit = (payload: object) =>
        f.inject({ method: "POST", url: editUrl, headers: h, payload });
      const read = async () => (await f.inject({ url, headers: h })).json();
      expect((await edit({ options: [{ key: "C", text: "错误编号" }] })).statusCode).toBe(400);
      expect((await edit({ score: -2 })).statusCode).toBe(400);
      expect(await read()).toMatchObject({ options, score: 5, typo: null });

      const corrected = [{ key: "A", text: "改正选项" }, options[1]];
      expect((await edit({ options: corrected, score: 4.5 })).statusCode).toBe(200);
      expect(await read()).toMatchObject({
        options: corrected,
        score: 4.5,
        typo: { state: { status: "fixed" } },
      });
      expect((await f.inject({ method: "DELETE", url: editUrl, headers: h })).statusCode).toBe(200);
      expect(await read()).toMatchObject({ options, score: 5, typo: null });
    } finally {
      db.close();
    }
  });
});

describe("安全", () => {
  it("没有令牌的接口请求被拒绝", async () => {
    const f = await make();
    const res = await f.inject({ url: "/api/health", headers: { host: "127.0.0.1" } });
    expect(res.statusCode).toBe(401);
  });

  it("不是本机的 Host 被拒绝（防 DNS 重绑定）", async () => {
    const f = await make();
    const res = await f.inject({
      url: "/api/health",
      headers: { ...h, host: "evil.example:4321" },
    });
    expect(res.statusCode).toBe(403);
  });

  it("带令牌可以访问", async () => {
    const f = await make();
    const res = await f.inject({ url: "/api/health", headers: h });
    expect(res.json()).toEqual({ ok: true });
  });
});

describe("外观", () => {
  it("默认值、保存、旧值映射、坏值退回默认", async () => {
    const f = await make();
    const get = async () => (await f.inject({ url: "/api/appearance", headers: h })).json();
    const put = (payload: object) =>
      f.inject({ method: "PUT", url: "/api/appearance", headers: h, payload });
    expect(await get()).toEqual({ theme: "yuzutsu" });
    await put({ theme: "sparkle" });
    expect(await get()).toEqual({ theme: "sparkle" });
    // 2026-11-25 以前的设置：夕照对应夕星，明暗和强调色丢掉
    expect((await put({ theme: "xizhao", mode: "dark", accent: "violet" })).json()).toEqual({
      theme: "yuzutsu",
    });
    expect((await put({ theme: "guance" })).json()).toEqual({ theme: "yuzutsu" });
    expect((await put({ theme: "rainbow" })).json()).toEqual({ theme: "yuzutsu" });
  });
});

describe("模型设置", () => {
  it("启动恢复目录，填 Key 只强制刷新对应提供商，后台完成后广播并保存", async () => {
    const database = openDatabase(":memory:");
    migrate(database.sqlite);
    const settings = new SettingsRepo(database.db);
    const secrets = new MemorySecretStore();
    const seed = new ModelService({
      secrets,
      fetch: async (url) =>
        Response.json({
          data: [{ id: String(url).includes("deepseek") ? "deepseek-v5-pro" : "gpt-6.8-astra" }],
        }),
      catalog: {
        load: async () => undefined,
        save: (cache) => settings.set("models.catalog", cache),
      },
    });
    await seed.setApiKey("openai", "fixture-openai");
    await seed.setApiKey("deepseek", "fixture-old");
    await seed.refreshCatalog();
    let finish!: (value: Response) => void;
    const catalogFetch = vi.fn<typeof fetch>(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    app = await createApp({ database, secrets, token: TOKEN, dev: true, catalogFetch });
    const f = app.fastify;
    const broadcast = vi.spyOn(app.hub, "broadcast");
    const list = async () =>
      (await f.inject({ url: "/api/models", headers: h }))
        .json<{ providers: ProviderInfo[] }>()
        .providers.find((p) => p.id === "deepseek")
        ?.models.map((m) => m.id);
    expect(await list()).toContain("deepseek-v5-pro");
    expect(catalogFetch).not.toHaveBeenCalled();
    const result = await f.inject({
      method: "PUT",
      url: "/api/models/providers/deepseek/key",
      headers: h,
      payload: { key: "fixture-new" },
    });
    expect(result.statusCode).toBe(200);
    await vi.waitFor(() =>
      expect(catalogFetch).toHaveBeenCalledExactlyOnceWith(
        "https://api.deepseek.com/models",
        expect.objectContaining({
          headers: expect.objectContaining({ authorization: "Bearer fixture-new" }),
        }),
      ),
    );
    expect(await list()).toContain("deepseek-v5-pro");
    broadcast.mockClear();
    finish(Response.json({ data: [{ id: "deepseek-v6-pro" }] }));
    await vi.waitFor(() =>
      expect(broadcast).toHaveBeenCalledExactlyOnceWith({ type: "models.changed" }),
    );
    const updated = await list();
    expect(updated).toContain("deepseek-v6-pro");
    expect(updated).not.toContain("deepseek-v5-pro");
    expect(updated).toContain("deepseek-v4-pro");
    expect(catalogFetch).toHaveBeenCalledTimes(1);
    const cache = await settings.get<ModelCatalogCache>("models.catalog");
    expect(cache?.deepseek?.models.map((m) => m.id)).toEqual(["deepseek-v6-pro"]);
    expect(cache?.openai?.models.map((m) => m.id)).toEqual(["gpt-6.8-astra"]);
    expect(JSON.stringify(cache)).not.toContain("fixture-");
  });

  it("启动刷新进行中完成订阅登录，随后单独刷新订阅目录", async () => {
    const database = openDatabase(":memory:");
    migrate(database.sqlite);
    const secrets = new MemorySecretStore();
    await new ModelService({ secrets }).setApiKey("openai", "fixture");
    let finish!: (value: Response) => void;
    const catalogFetch = vi.fn<typeof fetch>(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    app = await createApp({ database, secrets, token: TOKEN, catalogFetch });
    await vi.waitFor(() => expect(catalogFetch).toHaveBeenCalledTimes(1));
    vi.spyOn(app.models, "loginChatGPT").mockResolvedValue();
    const refresh = vi.spyOn(app.models, "refreshCatalog");
    const result = await app.fastify.inject({
      method: "POST",
      url: "/api/models/chatgpt/login",
      headers: h,
    });
    expect(result.json()).toEqual({ started: true });
    finish(Response.json({ data: [] }));
    await vi.waitFor(() =>
      expect(refresh).toHaveBeenCalledExactlyOnceWith({
        force: true,
        providers: ["openai-codex"],
      }),
    );
  });

  it("填 Key、选槽位、拒绝不存在的模型", async () => {
    const f = await make();
    const key = await f.inject({
      method: "PUT",
      url: "/api/models/providers/deepseek/key",
      headers: h,
      payload: { key: "sk-x" },
    });
    expect(key.statusCode).toBe(200);
    const list = (await f.inject({ url: "/api/models", headers: h })).json();
    expect(list.providers.find((p: { id: string }) => p.id === "deepseek").configured).toBe(
      "api_key",
    );
    // 列表里绝不能出现密钥本身
    expect(JSON.stringify(list)).not.toContain("sk-x");

    const bad = await f.inject({
      method: "PUT",
      url: "/api/models/slots",
      headers: h,
      payload: { main: { provider: "deepseek", model: "no-such-model" } },
    });
    expect(bad.statusCode).toBe(400);

    const ok = await f.inject({
      method: "PUT",
      url: "/api/models/slots",
      headers: h,
      payload: { main: { provider: FAUX_PROVIDER, model: "faux-echo" } },
    });
    expect(ok.json()).toEqual({ main: { provider: FAUX_PROVIDER, model: "faux-echo" } });

    // 思考等级：支持的档位存下来，不支持的去掉；不能思考的模型不存
    const put = (main: Record<string, string>) =>
      f.inject({ method: "PUT", url: "/api/models/slots", headers: h, payload: { main } });
    const flash = list.providers
      .find((p: { id: string }) => p.id === "deepseek")
      .models.find((m: { id: string }) => m.id === "deepseek-flash");
    expect(flash.thinking).toEqual(["off", "low", "high", "max"]);
    expect(
      (await put({ provider: "deepseek", model: "deepseek-flash", thinking: "high" })).json().main,
    ).toEqual({ provider: "deepseek", model: "deepseek-flash", thinking: "high" });
    expect(
      (await put({ provider: "deepseek", model: "deepseek-flash", thinking: "medium" })).json()
        .main,
    ).toEqual({ provider: "deepseek", model: "deepseek-flash" });
    expect(
      (await put({ provider: FAUX_PROVIDER, model: "faux-echo", thinking: "high" })).json().main,
    ).toEqual({ provider: FAUX_PROVIDER, model: "faux-echo" });
  });

  it("测试连接：假模型成功，没配置的失败", async () => {
    const f = await make();
    const ok = await f.inject({
      method: "POST",
      url: `/api/models/providers/${FAUX_PROVIDER}/test`,
      headers: h,
    });
    expect(ok.json()).toMatchObject({ ok: true, model: "faux-echo" });
    const bad = await f.inject({
      method: "POST",
      url: "/api/models/providers/deepseek/test",
      headers: h,
    });
    expect(bad.json().ok).toBe(false);
  });

  it("兼容模型按名称推断、保存和清空上下文，最近用量使用当前窗口", async () => {
    const db = openDatabase(":memory:");
    const f = await make(undefined, db);
    const model = "deepseek-v4.1-flash-1017";
    const add = await f.inject({
      method: "POST",
      url: "/api/models/compatible",
      headers: h,
      payload: {
        name: "合成接口",
        baseUrl: "https://example.test/v1",
        models: [{ id: model }, { id: "unknown" }, { id: "known", contextWindow: 256_000 }],
      },
    });
    expect(add.statusCode).toBe(200);
    const provider = add.json().id as string;
    const windowFor = (id: string) => app?.models.getModel({ provider, model: id })?.contextWindow;
    expect(windowFor(model)).toBe(1_000_000);
    expect(windowFor("unknown")).toBe(128_000);
    expect(windowFor("known")).toBe(256_000);
    db.sqlite
      .prepare(`INSERT INTO model_usage
      (id, at, slot, provider, model, purpose, input_tokens, output_tokens, context_window, session_id, ms, stop_reason)
      VALUES ('legacy', 1, 'main', ?, ?, 'session', 90000, 20, 128000, 's', 1, 'stop')`)
      .run(provider, model);
    const ring = async () =>
      (await f.inject({ url: "/api/usage/session/s/summary", headers: h })).json().latest;
    expect(await ring()).toMatchObject({ contextWindow: 1_000_000, contextTokens: 90_000 });
    const patch = (contextWindow: unknown) =>
      f.inject({
        method: "PATCH",
        url: `/api/models/compatible/${provider}/models`,
        headers: h,
        payload: { model, contextWindow },
      });
    for (const bad of [0, -1, 1.5, "1000000"]) expect((await patch(bad)).statusCode).toBe(400);
    expect((await patch(400_000)).statusCode).toBe(200);
    expect(windowFor(model)).toBe(400_000);
    expect(await ring()).toMatchObject({ contextWindow: 400_000 });
    const listed = (await f.inject({ url: "/api/models", headers: h }))
      .json()
      .providers.find((p: { id: string }) => p.id === provider);
    expect(listed.models).toContainEqual(
      expect.objectContaining({ id: model, contextWindow: 400_000 }),
    );
    expect((await patch(null)).statusCode).toBe(200);
    expect(windowFor(model)).toBe(1_000_000);
    expect(await ring()).toMatchObject({ contextWindow: 1_000_000 });
    expect(
      (await f.inject({ url: "/api/usage/session/s", headers: h })).json()[0].contextWindow,
    ).toBe(128_000);
    await f.close();
    db.close();
  });

  it("加和删自定义接口，删的时候清掉指向它的槽位", async () => {
    const f = await make();
    const add = await f.inject({
      method: "POST",
      url: "/api/models/compatible",
      headers: h,
      payload: {
        name: "通义",
        baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1/",
        models: [{ id: "qwen-plus" }],
      },
    });
    const cfg = add.json();
    expect(cfg.id).toMatch(/^custom-/);
    expect(cfg.baseUrl).toBe("https://dashscope.aliyuncs.com/compatible-mode/v1");
    await f.inject({
      method: "PUT",
      url: "/api/models/slots",
      headers: h,
      payload: { cheap: { provider: cfg.id, model: "qwen-plus" } },
    });
    await f.inject({ method: "DELETE", url: `/api/models/compatible/${cfg.id}`, headers: h });
    const list = (await f.inject({ url: "/api/models", headers: h })).json();
    expect(list.providers.some((p: { id: string }) => p.id === cfg.id)).toBe(false);
    expect(list.slots.cheap).toBeUndefined();
  });
});

it("最近设置按协议读取，兼容旧值并忽略无效设置", async () => {
  const database = openDatabase(":memory:");
  const f = await make(undefined, database);
  const repo = new SettingsRepo(database.db);
  const read = async (version = "") =>
    (await f.inject({ url: `/api/study-setup${version}`, headers: h })).json();
  const old = { kind: "chapter-study", minutes: 240 };
  await repo.set("study.setup", { setup: old });
  expect(await read()).toEqual({ setup: old });
  expect(await read("?version=2")).toEqual({
    setup: { version: 2, scope: "chapter", mode: "learn", minutes: 240, probe: "none" },
  });
  expect(await repo.get("study.setup")).toEqual({ setup: old });
  const setup = { version: 2, mode: "learn", scope: "chapter", minutes: 43, probe: "none" };
  await repo.set("study.setup", { setup });
  expect(await read("?version=2")).toEqual({ setup });
  await repo.set("study.setup", { setup: { ...setup, probe: "full" } });
  expect(await read()).toEqual({});
});

describe("会话（WebSocket）", () => {
  it("带设置开会话，改设置时模型收到通知和新上下文，取消后恢复原提示词", async () => {
    const database = openDatabase(":memory:");
    const f = await make(undefined, database);
    await new SettingsRepo(database.db).set("models.slots", {
      main: { provider: FAUX_PROVIDER, model: "faux-echo" },
    });
    const requests: { prompt: string; messages: string }[] = [];
    const models = (app as App).models;
    models.scriptFaux(
      Array.from({ length: 4 }, () => (ctx) => {
        requests.push({
          prompt: getCurrentSystemPrompt(ctx.messages),
          messages: JSON.stringify(ctx.messages),
        });
        return fauxAssistantMessage("明白了。");
      }),
    );
    await f.ready();
    const ws = await f.injectWS("/api/ws", { headers: h });
    try {
      async function send(payload: object) {
        const done = collect(
          ws,
          (m) => m.type === "chat.event" && (m.event.type === "error" || m.event.type === "done"),
        );
        ws.send(
          JSON.stringify({ type: "chat.send", requestId: `r${requests.length}`, ...payload }),
        );
        return done;
      }
      const get = async (url: string) => (await f.inject({ url, headers: h })).json();
      expect(await get("/api/study-setup")).toEqual({});
      const text = "讲讲极限";
      expect((await send({ text })).at(-1)).toMatchObject({ event: { type: "done" } });

      const setup = { kind: "chapter-review", depth: "deep", minutes: 60 };
      const start = await send({ text, setup });
      const sessionId = start.find((m) => m.type === "chat.session")?.sessionId;
      expect(sessionId).toBeTruthy();
      const url = `/api/sessions/${sessionId}`;
      expect(start).toContainEqual({ type: "study-setup.changed" });
      expect(await get(url)).toMatchObject({ setup });
      expect(await get("/api/study-setup")).toEqual({ setup });
      const line = "- 这次的学习设置：整章复习 · 深入（难度 3–4）· 大概 1 小时";
      expect(requests[1]?.prompt).toContain(line);
      expect(requests[1]?.prompt.replace(`${line}\n`, "")).toBe(requests[0]?.prompt);

      const changed = { kind: "question", depth: "solid", minutes: null };
      expect((await send({ sessionId, setup: changed })).at(-1)).toMatchObject({
        event: { type: "done" },
      });
      expect(await get(url)).toMatchObject({ setup: changed });
      expect(await get("/api/study-setup")).toEqual({ setup: changed });
      expect(requests[2]?.prompt).toContain("讲题 · 讲透同类（难度 2–3）· 不限");
      expect(requests[2]?.messages).toContain("【设置】这次改成：讲题 · 讲透同类 · 不限");

      expect((await send({ sessionId, setup: { minutes: 0 } })).at(-1)).toMatchObject({
        event: { type: "error", message: "学习设置无效" },
      });
      expect(await get(url)).toMatchObject({ setup: changed });

      expect((await send({ sessionId, setup: null })).at(-1)).toMatchObject({
        event: { type: "done" },
      });
      expect(await get(url)).toMatchObject({ setup: null });
      expect(await get("/api/study-setup")).toEqual({ setup: null });
      expect(requests[3]?.prompt).toBe(requests[0]?.prompt);
      expect(requests[3]?.messages).toContain("【设置】这次改成：未设置");

      const history = await get(`${url}/messages`);
      database.sqlite.exec(`CREATE TRIGGER fail_study_setup BEFORE UPDATE ON settings
        WHEN NEW.key = 'study.setup' BEGIN SELECT RAISE(ABORT, '测试拒绝写设置'); END`);
      expect((await send({ sessionId, setup })).at(-1)).toMatchObject({ event: { type: "error" } });
      expect(await get(url)).toMatchObject({ setup: null });
      expect(await get("/api/study-setup")).toEqual({ setup: null });
      expect(await get(`${url}/messages`)).toEqual(history);
      expect(requests).toHaveLength(4);
    } finally {
      ws.terminate();
    }
  });

  it("没选主模型时给出提示", async () => {
    const f = await make();
    await f.ready();
    const ws = await f.injectWS("/api/ws", { headers: h });
    const got = collect(ws, (m) => m.type === "chat.event" && m.event.type === "error");
    ws.send(JSON.stringify({ type: "chat.send", requestId: "r1", text: "你好" }));
    const msgs = await got;
    const last = msgs.at(-1);
    expect(
      last?.type === "chat.event" && last.event.type === "error" && last.event.message,
    ).toMatch(/主模型/);
    ws.terminate();
  });

  it("用假模型流式回复，消息存进库里，第二轮接着同一个会话", async () => {
    const f = await make();
    await f.inject({
      method: "PUT",
      url: "/api/models/slots",
      headers: h,
      payload: { main: { provider: FAUX_PROVIDER, model: "faux-echo" } },
    });
    await f.ready();
    const ws = await f.injectWS("/api/ws", { headers: h });

    const first = collect(ws, (m) => m.type === "chat.event" && m.event.type === "done");
    ws.send(JSON.stringify({ type: "chat.send", requestId: "r1", text: "极限是什么" }));
    const msgs = await first;
    const session = msgs.find((m) => m.type === "chat.session");
    const sessionId = session?.type === "chat.session" ? session.sessionId : "";
    expect(sessionId).toBeTruthy();
    const deltas = msgs.filter((m) => m.type === "chat.event" && m.event.type === "text");
    expect(deltas.length).toBeGreaterThan(1);

    const second = collect(ws, (m) => m.type === "chat.event" && m.event.type === "done");
    ws.send(JSON.stringify({ type: "chat.send", requestId: "r2", sessionId, text: "再说一遍" }));
    await second;

    const usage = (await f.inject({ url: `/api/usage/session/${sessionId}`, headers: h })).json();
    expect(usage).toHaveLength(2);
    for (const call of usage) {
      expect(call).toMatchObject({
        sessionId,
        slot: "main",
        purpose: "session",
        provider: FAUX_PROVIDER,
        model: "faux-echo",
        cachedTokens: 0,
        stopReason: "stop",
        ok: true,
      });
      expect(call.contextTokens).toBeGreaterThan(0);
      expect(call.breakdown.current).toBeGreaterThan(0);
    }

    const history = (
      await f.inject({ url: `/api/sessions/${sessionId}/messages`, headers: h })
    ).json();
    expect(history.map((m: { role: string }) => m.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    expect(history[1].text).toContain("收到：「极限是什么」");
    expect(JSON.stringify(history)).not.toContain("〔已学");
    const sessions = (await f.inject({ url: "/api/sessions", headers: h })).json();
    expect(sessions).toHaveLength(1);
    expect(sessions[0].title).toBe("极限是什么");
    ws.terminate();
  });

  it("回复到一半接口断了：点重试（session.resume）接着回，半截回复去掉，不重发学生的话", async () => {
    const f = await make();
    await f.inject({
      method: "PUT",
      url: "/api/models/slots",
      headers: h,
      payload: { main: { provider: FAUX_PROVIDER, model: "faux-echo" } },
    });
    await f.ready();
    const models = (app as App).models;
    models.scriptFaux([
      fauxAssistantMessage("先说结论：极限", { stopReason: "error", errorMessage: "terminated" }),
    ]);
    const ws = await f.injectWS("/api/ws", { headers: h });
    // 等到这一回合收尾（session.changed）再点重试
    const failed = collect(ws, (m) => m.type === "session.changed");
    ws.send(JSON.stringify({ type: "chat.send", requestId: "r1", text: "极限是什么" }));
    const msgs = await failed;
    const err = msgs.find((m) => m.type === "chat.event" && m.event.type === "error");
    expect(err?.type === "chat.event" && err.event.type === "error" && err.event.message).toMatch(
      /^接口连接中途断了/,
    );
    const sessionId = (msgs.find((m) => m.type === "chat.session") as { sessionId: string })
      .sessionId;

    models.scriptFaux([fauxAssistantMessage("极限描述的是自变量趋近某处时函数值的走向。")]);
    const resumed = collect(ws, (m) => m.type === "chat.event" && m.event.type === "done");
    ws.send(JSON.stringify({ type: "session.resume", requestId: "r2", sessionId }));
    const msgs2 = await resumed;
    // 发起的窗口也收到服务端的起点，按它重新接
    expect(msgs2[0]).toMatchObject({ type: "session.started", sessionId, requestId: "r2" });
    const history = (
      await f.inject({ url: `/api/sessions/${sessionId}/messages`, headers: h })
    ).json();
    expect(history.map((m: { role: string; text: string }) => [m.role, m.text])).toEqual([
      ["user", "极限是什么"],
      ["assistant", "极限描述的是自变量趋近某处时函数值的走向。"],
    ]);

    // 已经回完了再点：告诉他不用重试，什么都不改
    const again = collect(ws, (m) => m.type === "chat.event" && m.event.type === "error");
    ws.send(JSON.stringify({ type: "session.resume", requestId: "r3", sessionId }));
    const last = (await again).at(-1);
    expect(last?.type === "chat.event" && last.event.type === "error" && last.event.message).toBe(
      "这一回合已经回完了，不用重试",
    );
    ws.terminate();
  });

  it("出题控件：作答走 WebSocket，服务端判分记录；纠正走接口；会话视图带控件", async () => {
    const f = await make();
    await f.inject({
      method: "PUT",
      url: "/api/models/slots",
      headers: h,
      payload: { main: { provider: FAUX_PROVIDER, model: "faux-echo" } },
    });
    await f.ready();
    const models = (app as App).models;
    models.scriptFaux([
      fauxAssistantMessage(
        [
          fauxToolCall("ask_question", {
            type: "单选",
            subject: "数学",
            stem: "$1+1=$",
            options: [
              { key: "A", text: "1" },
              { key: "B", text: "2" },
            ],
            answer: "B",
            difficulty: 1,
          }),
        ],
        { stopReason: "toolUse" },
      ),
    ]);
    const ws = await f.injectWS("/api/ws", { headers: h });
    const first = collect(ws, (m) => m.type === "chat.event" && m.event.type === "done");
    ws.send(JSON.stringify({ type: "chat.send", requestId: "r1", text: "出道题" }));
    const msgs = await first;
    const w = msgs.find((m) => m.type === "session.event" && m.event.type === "widget");
    const widgetId =
      w?.type === "session.event" && w.event.type === "widget" ? w.event.widget.id : "";
    expect(widgetId).toBeTruthy();
    const sessionId = (msgs.find((m) => m.type === "chat.session") as { sessionId: string })
      .sessionId;

    models.scriptFaux([fauxAssistantMessage("答错了，1+1=2。")]);
    const second = collect(ws, (m) => m.type === "chat.event" && m.event.type === "done");
    ws.send(JSON.stringify({ type: "widget.answer", requestId: "r2", widgetId, choice: ["A"] }));
    const msgs2 = await second;
    const answered = msgs2.find((m) => m.type === "session.event" && m.event.type === "widget");
    expect(
      answered?.type === "session.event" &&
        answered.event.type === "widget" &&
        answered.event.widget.state,
    ).toMatchObject({ result: "wrong" });

    const fixed = await f.inject({
      method: "POST",
      url: `/api/widgets/${widgetId}/correct`,
      headers: h,
      payload: { result: "correct" },
    });
    expect(fixed.json().state).toMatchObject({ result: "correct", corrected: true });
    const bad = await f.inject({
      method: "POST",
      url: `/api/widgets/${widgetId}/correct`,
      headers: h,
      payload: { result: "maybe" },
    });
    expect(bad.statusCode).toBe(400);

    const view = (await f.inject({ url: `/api/sessions/${sessionId}`, headers: h })).json();
    expect(view.widgets).toHaveLength(1);
    expect(view.messages.map((m: { role: string }) => m.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "user",
      "assistant",
      "user",
    ]);
    ws.terminate();
  });
});

function collect(
  ws: import("ws").WebSocket,
  until: (m: ServerMessage) => boolean,
): Promise<ServerMessage[]> {
  return new Promise((resolve, reject) => {
    const out: ServerMessage[] = [];
    const timer = setTimeout(() => reject(new Error(`超时，收到：${JSON.stringify(out)}`)), 5000);
    const onMsg = (raw: Buffer) => {
      const m = JSON.parse(raw.toString()) as ServerMessage;
      out.push(m);
      if (until(m)) {
        clearTimeout(timer);
        ws.off("message", onMsg);
        resolve(out);
      }
    };
    ws.on("message", onMsg);
  });
}

describe("图片", () => {
  it("上传原始字节，按路径读回；格式不对、越出目录的都拒绝", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vesper-files-"));
    try {
      const f = await make(dir);
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
      );
      const up = await f.inject({
        method: "POST",
        url: "/api/files",
        headers: { ...h, "content-type": "image/png" },
        payload: png,
      });
      expect(up.statusCode).toBe(200);
      const ref = up.json() as { path: string; mime: string };
      expect(ref.mime).toBe("image/png");
      expect(ref.path).toMatch(/^uploads\/.+\.png$/);
      // <img> 带不了请求头，令牌放在地址里
      const got = await f.inject({
        url: `/api/files/${ref.path}?token=${TOKEN}`,
        headers: { host: "127.0.0.1" },
      });
      expect(got.statusCode).toBe(200);
      expect(got.headers["content-type"]).toBe("image/png");
      expect(got.rawPayload.equals(png)).toBe(true);

      const bad = await f.inject({
        method: "POST",
        url: "/api/files",
        headers: { ...h, "content-type": "image/tiff" },
        payload: png,
      });
      expect(bad.statusCode).toBe(400);
      expect(bad.json().error).toContain("只支持");
      const out = await f.inject({ url: "/api/files/..%2F..%2Fetc%2Fpasswd.png", headers: h });
      expect(out.statusCode).toBe(404);

      // 文本附件：原始字节，类型和文件名放在头里
      const md = await f.inject({
        method: "POST",
        url: "/api/files",
        headers: {
          ...h,
          "content-type": "application/octet-stream",
          "x-vesper-mime": "text/markdown",
          "x-vesper-name": encodeURIComponent("二重积分笔记.md"),
        },
        payload: Buffer.from("# 极坐标\n面积元素多一个 r"),
      });
      expect(md.statusCode).toBe(200);
      const fref = md.json() as { path: string; mime: string; name: string };
      expect(fref).toMatchObject({ mime: "text/markdown", name: "二重积分笔记.md" });
      expect(fref.path).toMatch(/^uploads\/.+\.md$/);
      const back = await f.inject({ url: `/api/files/${fref.path}`, headers: h });
      expect(back.headers["content-type"]).toBe("text/markdown; charset=utf-8");
      expect(back.body).toContain("面积元素");
      // 二进制冒充文本、不认得的类型都拒绝
      const bin = await f.inject({
        method: "POST",
        url: "/api/files",
        headers: {
          ...h,
          "content-type": "application/octet-stream",
          "x-vesper-mime": "text/plain",
        },
        payload: Buffer.from([0x50, 0x4b, 0x00, 0x03]),
      });
      expect(bin.json().error).toContain("不像文本");
      const pdf = await f.inject({
        method: "POST",
        url: "/api/files",
        headers: {
          ...h,
          "content-type": "application/octet-stream",
          "x-vesper-mime": "application/pdf",
        },
        payload: Buffer.from("%PDF"),
      });
      expect(pdf.json().error).toContain("只支持");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("sessionTitle", () => {
  it("短的原样保留，长的截断加省略号", () => {
    expect(sessionTitle("极限是什么")).toBe("极限是什么");
    expect(sessionTitle("一二三四五六七八九十一二三四五六七八九十一二三四五六")).toBe(
      "一二三四五六七八九十一二三四五六七八九十一二三四…",
    );
  });
  it("不在公式中间截断", () => {
    expect(sessionTitle("什么是二重积分的极坐标换元 $dx\\,dy = r\\,dr\\,d\\theta$")).toBe(
      "什么是二重积分的极坐标换元…",
    );
  });
});

it("直接开始后，支持安排的客户端重连能读到顶栏修改及插卷接回所需的安排", async () => {
  const database = openDatabase(":memory:");
  const f = await make(undefined, database);
  database.sqlite.exec(`INSERT INTO sessions(id,title,subject,updated_at) VALUES('s','直接开始','数学',0);
    INSERT INTO messages(id,session_id,seq,role,parts) VALUES('m','s',0,'user','[{"type":"command","name":"study-arrangement-v1","text":""}]');
    INSERT INTO widgets(id,session_id,message_id,kind,status,payload,state)
    VALUES('a','s','m','arrangement','answered','{"direct":true}','{"arrangement":{"id":"a","version":2,"confirmed":true}}')`);
  const view = async (flag: string) =>
    (await f.inject({ url: `/api/sessions/s${flag}`, headers: h })).json();
  expect((await view("")).widgets).toEqual([]);
  expect((await view("?supportsArrangement=true")).widgets).toMatchObject([
    { id: "a", payload: { direct: true }, state: { arrangement: { confirmed: true } } },
  ]);
});

it("学习安排仅显式开启，预览不调模型，双端并发提交只开讲一次并通知会话", async () => {
  const database = openDatabase(":memory:");
  const f = await make(undefined, database);
  await new SettingsRepo(database.db).set("models.slots", {
    main: { provider: FAUX_PROVIDER, model: "faux-echo" },
  });
  let lectures = 0;
  (app as App).models.scriptFaux([
    fauxAssistantMessage(
      [
        fauxToolCall("propose_study", {
          title: "原题",
          mode: "explain",
          recommended: "solid",
          reason: "对照同类题",
          units: [
            {
              id: "q",
              kind: "question",
              goal: "计算原题",
              pointIds: [],
              materials: ["原话"],
              required: [],
              optional: [],
              completion: "会列式",
              additions: { intro: "分析原题", solid: "对照同类", deep: "变式", advanced: "综合" },
            },
          ],
        }),
      ],
      { stopReason: "toolUse" },
    ),
    () => {
      lectures++;
      return fauxAssistantMessage("先找原题里的条件。");
    },
  ]);
  await f.ready();
  const ws = await f.injectWS("/api/ws", { headers: h });
  let at = Date.now();
  const now = vi.spyOn(Date, "now").mockImplementation(() => at);
  try {
    const done = collect(ws, (m) => m.type === "chat.event" && m.event.type === "done");
    ws.send(
      JSON.stringify({
        type: "chat.send",
        requestId: "r1",
        text: "这道题怎么做？1+1",
        supportsArrangement: true,
      }),
    );
    const messages = await done;
    const updates = messages.flatMap((m) =>
      m.type === "session.event" && m.event.type === "arrangement_progress"
        ? [m.event.progress]
        : [],
    );
    expect(updates.at(-1)).toMatchObject({ stage: "check", units: 1 });
    const id = messages.find((m) => m.type === "chat.session")?.sessionId;
    expect(id).toBeTruthy();
    const url = `/api/sessions/${id}/arrangement`;
    const timer = async (action?: string, minutes?: number) =>
      (
        await f.inject({
          url: `/api/sessions/${id}/timer`,
          headers: h,
          ...(action ? { method: "POST" as const, payload: { action, minutes } } : {}),
        })
      ).json();
    at += 600_000;
    expect(await timer("resume")).toMatchObject({
      paused: "waiting",
      seconds: 0,
      targetMinutes: null,
    });
    const view = async (flag: string) =>
      (await f.inject({ url: `/api/sessions/${id}${flag}`, headers: h })).json();
    expect((await view("")).widgets).toEqual([]);
    expect((await view("?supportsArrangement=true")).widgets[0].kind).toBe("arrangement");
    for (const path of ["/api/sessions/:id/arrangement", "/api/sessions/:id/arrangement/preview"])
      expect(allowedIpadRoute("POST", path)).toBe(true);
    expect(allowedIpadRoute("GET", "/api/sessions/:id/arrangement")).toBe(true);
    const get = async () => (await f.inject({ url, headers: h })).json().arrangement;
    const post = async (depth: string, preview = false) =>
      (
        await f.inject({
          url: preview ? `${url}/preview` : url,
          method: "POST",
          headers: h,
          payload: { version: 1, depth },
        })
      ).json();
    expect((await get()).version).toBe(1);
    expect((await post("deep", true)).arrangement.selected).toBe("deep");
    expect((await get()).selected).toBe("solid");
    expect(lectures).toBe(0);
    ws.send(JSON.stringify({ type: "session.watch", sessionId: id, watching: true }));
    const changed = collect(ws, (m) => m.type === "session.changed" && m.sessionId === id);
    const results = await Promise.all([post("intro"), post("deep")]);
    expect(results.filter((x) => x.applied)).toHaveLength(1);
    expect(results[0].arrangement).toEqual(results[1].arrangement);
    expect(await get()).toEqual(results[0].arrangement);
    await changed;
    await vi.waitFor(() => expect(lectures).toBe(1));
    expect((await post("advanced")).applied).toBe(false);
    expect(database.sqlite.prepare("SELECT count(*) n FROM plans").get()?.n).toBe(1);
    expect(database.sqlite.prepare("SELECT count(*) n FROM session_phases").get()?.n).toBe(1);
    await vi.waitFor(async () => expect((await timer()).busy).toBe(false));
    const target = results[0].arrangement.targetMinutes;
    expect(await timer()).toMatchObject({ seconds: 0, targetMinutes: target, running: true });
    at += 45_000;
    expect(await timer("pause")).toMatchObject({ seconds: 45, paused: "manual" });
    at += 60_000;
    expect(await timer("resume")).toMatchObject({ seconds: 45, running: true });
    at += 12_000;
    const updated = (
      await f.inject({ method: "POST", url, headers: h, payload: { version: 2, minutes: 1 } })
    ).json();
    expect(updated.arrangement).toMatchObject({ spent: 0.95, active: "q", targetMinutes: 1 });
    at += 10_000;
    expect(await timer()).toMatchObject({ seconds: 60, paused: "target" });
    expect(await timer("extend", 15)).toMatchObject({
      seconds: 60,
      running: true,
      targetMinutes: 16,
    });
    expect(await get()).toMatchObject({ targetMinutes: 16, active: "q" });
    const entry = (await f.inject({ url: "/api/routes", headers: h })).json()[0];
    const live = (await f.inject({ url, headers: h })).json();
    expect(entry.continuation).toEqual(live.continuation);
    expect(live.continuation).toMatchObject({
      arrangementId: live.arrangement.id,
      unitId: "q",
      sessionId: id,
    });
    const change = {
      version: live.arrangement.version,
      resume: { arrangementId: live.arrangement.id, unitId: "q" },
    };
    const preview = await f.inject({
      url: `${url}/preview`,
      headers: h,
      method: "POST",
      payload: change,
    });
    expect(preview.json().arrangement).toMatchObject({ spent: 0, active: "q", probe: "none" });
    (app as App).models.scriptFaux([
      fauxAssistantMessage("接着算。"),
      fauxAssistantMessage("下一步。"),
    ]);
    const resume = async () =>
      (await f.inject({ url, headers: h, method: "POST", payload: change })).json();
    expect(await resume()).toMatchObject({ applied: true, requestId: expect.any(String) });
    expect((await resume()).applied).toBe(false);
    await vi.waitFor(async () => expect((await timer()).busy).toBe(false));
    expect((await timer()).seconds).toBe(0);
    expect(
      database.sqlite.prepare("SELECT sum(seconds) seconds FROM study_time").get()?.seconds,
    ).toBe(60);
  } finally {
    now.mockRestore();
    ws.terminate();
  }
});

it("从已学完的课另开同范围草稿，等确认才开讲，旧会话保持不变", async () => {
  const database = openDatabase(":memory:");
  const f = await make(undefined, database);
  const db = database.sqlite;
  const point = exactPoints("数学", ["函数的奇偶性"])[0] ?? exactPoints("数学", ["奇偶性"])[0];
  if (!point) throw new Error("找不到测试细点");
  const unit = {
    id: "a",
    goal: "看图",
    kind: "lesson",
    pointIds: [point.id],
    leaves: [point.leaf],
    materials: [],
    required: [],
    optional: [],
    completion: "会判断",
    additions: { intro: "读图", solid: "证明", deep: "分段判断", advanced: "综合" },
  };
  db.exec(`INSERT INTO sessions(id,title,subject,updated_at) VALUES('s','函数','数学',0);
 INSERT INTO messages(id,session_id,seq,role,parts) VALUES('m','s',0,'user','[]')`);
  const state = JSON.stringify({
    arrangement: {
      id: "a",
      title: "函数",
      confirmed: true,
      mode: "learn",
      selected: "intro",
      startedDepths: { a: "intro" },
      levels: { intro: { later: [] } },
      done: ["a"],
      units: [unit],
      source: [unit],
    },
    tasks: [{ unitId: "a", status: "done", answerIds: [], teachingIds: ["m"] }],
  });
  db.prepare(
    "INSERT INTO widgets(id,session_id,message_id,kind,status,payload,state) VALUES('a','s','m','arrangement','answered','{}',?)",
  ).run(state);
  expect(allowedIpadRoute("POST", "/api/sessions/:id/follow")).toBe(true);
  expect(allowedIpadRoute("GET", "/api/lessons")).toBe(true);
  expect((await f.inject({ url: "/api/lessons", headers: h })).json()).toMatchObject([
    { sessionId: "s", depth: "intro", next: "solid" },
  ]);
  const response = await f.inject({
    url: "/api/sessions/s/follow",
    method: "POST",
    headers: h,
    payload: { review: false },
  });
  expect(response.statusCode).toBe(200);
  const id = response.json().sessionId;
  const view = (
    await f.inject({ url: `/api/sessions/${id}?supportsArrangement=true`, headers: h })
  ).json();
  expect(view.subject).toBe("数学");
  expect(view.widgets[0]).toMatchObject({
    kind: "arrangement",
    status: "open",
    state: { arrangement: { selected: "solid", confirmed: false } },
  });
  expect(view.messages[0].id).toBe(view.widgets[0].messageId);
  expect(db.prepare("SELECT state FROM widgets WHERE id='a'").get()?.state).toBe(state);
});
