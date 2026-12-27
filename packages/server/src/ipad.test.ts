import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { type Database, migrate, openDatabase, SettingsRepo } from "@vesper/db";
import { FAUX_PROVIDER, MemorySecretStore } from "@vesper/models";
import QRCode from "qrcode";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type App, createApp } from "./app.ts";
import type { ClientMessage, PaperJob, ServerMessage } from "./hub.ts";

const PORT = 43123;
const IP = "192.168.1.20";
const LOCAL = { host: "127.0.0.1:4321", "x-vesper-token": "desktop-token" };
const LAN = { host: `${IP}:${PORT}`, "x-test-listener": "lan" };
const ORIGIN = `http://${LAN.host}`;
const PAIR = "/api/ipad/pair";
let app: App;
let database: Database;
let root: string;
let activePort: number | undefined;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "vesper-ipad-"));
  const webRoot = join(root, "web");
  mkdirSync(join(webRoot, "assets"), { recursive: true });
  writeFileSync(join(webRoot, "index.html"), "<h1>配对页外壳</h1>");
  writeFileSync(join(webRoot, "assets/main.js"), "/* 前端入口 */");
  database = openDatabase(":memory:");
  migrate(database.sqlite);
  app = await createApp({
    database,
    secrets: new MemorySecretStore(),
    filesDir: join(root, "files"),
    dataDir: root,
    webRoot,
    token: LOCAL["x-vesper-token"],
    dev: true,
  });
  activePort = undefined;
  vi.spyOn(app.ipad.lan, "isRequest").mockImplementation(
    (request) => request.headers["x-test-listener"] === "lan",
  );
  vi.spyOn(app.ipad.lan, "network", "get").mockReturnValue({
    addresses: [IP, "10.0.1.20"],
    localName: "vesper.local",
  });
  vi.spyOn(app.ipad.lan, "port", "get").mockImplementation(() => activePort);
  vi.spyOn(app.ipad.lan, "listen").mockImplementation(async (port) => {
    activePort = port || PORT;
    return activePort;
  });
  vi.spyOn(app.ipad.lan, "close").mockImplementation(async () => {
    activePort = undefined;
  });
});

afterEach(async () => {
  await app.fastify.close();
  database.close();
  rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function setEnabled(enabled: boolean) {
  return app.fastify.inject({
    method: "PUT",
    url: "/api/ipad",
    headers: LOCAL,
    payload: { enabled },
  });
}

async function issue(rotate = false) {
  const qr = vi.spyOn(QRCode, "toString");
  const response = rotate
    ? await app.fastify.inject({ method: "POST", url: "/api/ipad/code", headers: LOCAL })
    : await setEnabled(true);
  expect(response.statusCode).toBe(200);
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.json()).toMatchObject({ enabled: true, address: `http://${IP}:${PORT}` });
  expect(response.json().qrSvg).toContain("<svg");
  const url = new URL(String(qr.mock.lastCall?.[0]));
  qr.mockRestore();
  expect(url.pathname).toBe("/pair");
  expect(url.search).toBe("");
  expect(url.origin).toBe(`http://${IP}:${PORT}`);
  const code = new URLSearchParams(url.hash.slice(1)).get("code") ?? "";
  expect(Buffer.from(code, "base64url").length).toBeGreaterThanOrEqual(16);
  return code;
}

function exchange(code: string) {
  return app.fastify.inject({
    method: "POST",
    url: PAIR,
    headers: { ...LAN, origin: ORIGIN, "user-agent": "Mozilla/5.0 (iPad)" },
    payload: { code },
  });
}

async function pair(rotate = false) {
  const response = await exchange(await issue(rotate));
  expect(response.statusCode).toBe(200);
  return response.json<{ token: string }>().token;
}

async function inbox(headers: Record<string, string>) {
  const messages: ServerMessage[] = [];
  const ws = await app.fastify.injectWS(
    "/api/ws",
    { headers },
    {
      onInit(socket) {
        socket.on("message", (raw) => messages.push(JSON.parse(String(raw))));
      },
    },
  );
  return {
    ws,
    messages,
    send: (msg: ClientMessage) => ws.send(JSON.stringify(msg)),
  };
}

function question(id: string) {
  database.sqlite
    .prepare(
      `INSERT INTO questions (id, subject, source, type, stem, options, answer, updated_at)
       VALUES (?, '数学', 'AI 生成', '单选', '合成题', ?, 'A', ?)`,
    )
    .run(
      id,
      JSON.stringify([
        { key: "A", text: "选项甲" },
        { key: "B", text: "选项乙" },
      ]),
      Date.now(),
    );
}

it("配对 iPad 可以读取和生成答案解析，并收到失败后的刷新通知", async () => {
  question("solution-ipad");
  const headers = { ...LAN, "x-vesper-token": await pair() };
  const ipad = await inbox(headers);
  const url = "/api/questions/solution-ipad/solution";
  const get = () => app.fastify.inject({ url, headers });
  expect((await app.fastify.inject({ url, headers: LAN })).statusCode).toBe(401);
  expect((await get()).json()).toEqual({ status: "none" });
  const start = await app.fastify.inject({ method: "POST", url, headers, payload: {} });
  expect(start.statusCode).toBe(200);
  expect(start.json()).toEqual({ status: "running" });
  await vi.waitFor(() =>
    expect(ipad.messages).toContainEqual({ type: "data.changed", what: ["solution"] }),
  );
  expect((await get()).json()).toEqual({
    status: "failed",
    error: "先在设置里选主模型",
  });
  expect((await app.fastify.inject({ method: "DELETE", url, headers })).statusCode).toBe(403);
  ipad.ws.close();
});

it("配对 iPad 可以增改删标注，当前会话的两端都收到刷新通知", async () => {
  const f = app.fastify;
  const headers = { ...LAN, "x-vesper-token": await pair() };
  const sessionId = "marked-session";
  database.sqlite.exec(`INSERT INTO sessions (id,title,updated_at) VALUES ('marked-session','会话',1);
    INSERT INTO messages (id,session_id,seq,role,parts) VALUES
    ('reply','marked-session',1,'assistant','[]');
    INSERT INTO plans(id,session_id,title,updated_at) VALUES ('mark-plan','marked-session','合成',1);
    INSERT INTO plan_nodes(id,plan_id,label,point_ids,status,ord)
    VALUES ('mark-node','mark-plan','合成','["point-first"]','doing',0);`);
  const watch = vi.spyOn(app.hub, "watchSession");
  const mac = await inbox(LOCAL);
  const ipad = await inbox(headers);
  try {
    for (const client of [mac, ipad])
      client.send({ type: "session.watch", sessionId, watching: true });
    await vi.waitFor(() => expect(watch).toHaveBeenCalledTimes(2));
    const changed = (count: number) =>
      vi.waitFor(() => {
        for (const client of [mac, ipad]) {
          expect(
            client.messages.filter(
              (m) => m.type === "session.changed" && m.sessionId === sessionId,
            ),
          ).toHaveLength(count);
        }
      });
    const url = `/api/sessions/${sessionId}`;
    const read = async (requestHeaders: Record<string, string>) =>
      (await f.inject({ url, headers: requestHeaders })).json().marks;
    const response = await f.inject({
      method: "POST",
      url: `${url}/marks`,
      headers,
      payload: { messageId: "reply", kind: "weak", quote: "重点原话", occurrence: 0 },
    });
    expect(response.statusCode).toBe(200);
    const mark = response.json();
    expect(mark.pointIds).toEqual(["point-first"]);
    await changed(1);
    expect(await read(LOCAL)).toEqual([mark]);
    const markUrl = `/api/marks/${mark.id}`;
    expect(
      (await f.inject({ method: "PATCH", url: markUrl, headers, payload: { kind: "key" } }))
        .statusCode,
    ).toBe(200);
    await changed(2);
    expect(await read(headers)).toEqual([{ ...mark, kind: "key", pointIds: null }]);
    database.sqlite.exec(`UPDATE plan_nodes SET point_ids='["point-next"]' WHERE id='mark-node'`);
    expect(
      (await f.inject({ method: "PATCH", url: markUrl, headers, payload: { kind: "weak" } }))
        .statusCode,
    ).toBe(200);
    await changed(3);
    expect(await read(headers)).toEqual([expect.objectContaining({ pointIds: ["point-next"] })]);
    expect((await f.inject({ method: "DELETE", url: markUrl, headers })).statusCode).toBe(200);
    await changed(4);
    expect(await read(LOCAL)).toEqual([]);
  } finally {
    mac.ws.terminate();
    ipad.ws.terminate();
  }
});

function paperFixtures() {
  question("q1");
  database.sqlite.exec(`
    UPDATE questions SET type = '解答' WHERE id = 'q1';
    INSERT INTO question_assets (id, question_id, kind, path) VALUES
      ('figure', 'q1', 'figure', 'bank/figure.png'), ('page', 'q1', 'page', 'bank/page.png');
    INSERT INTO sessions (id, title, updated_at) VALUES ('session', '合成会话', 123);
    INSERT INTO widgets (id, session_id, message_id, kind, question_id, payload, status) VALUES
      ('w1', 'session', 'm1', 'essay', 'q1', '{"stem":"先写第一题"}', 'open'),
      ('w2', 'session', 'm1', 'essay', 'q1', '{"stem":"再写第二题"}', 'open'),
      ('w3', 'session', 'm1', 'choice', 'q1', '{"stem":"选择题","options":[{"key":"A","text":"甲"},{"key":"B","text":"乙"}]}', 'open'),
      ('w5', 'session', 'm1', 'multi', 'q1', '{"stem":"多选题","options":[{"key":"A","text":"甲"},{"key":"B","text":"乙"}]}', 'open'),
      ('w6', 'session', 'm1', 'blank', 'q1', '{"stem":"填空题"}', 'open'),
      ('w7', 'session', 'm1', 'confirm', NULL, '{"stem":"看懂了吗"}', 'open'),
      ('w4', 'session', 'm1', 'essay', 'q1', '{"stem":"答完的题"}', 'answered');
  `);
}

const strokes = [
  [
    [10, 20, 0.5],
    [30, 40, 0.75],
  ],
];

const richStrokes = [
  [
    [-40, 50, 0.2, 0x123456 + 2, 22, 3, 0.4],
    [2, 4, 0.8],
  ],
  [[1, 1, 0.5, 0, 2, 1]],
];

describe("练习实时同步", () => {
  it("识别发起窗口，合并两端的题目，放弃、恢复和交卷通知另一端", async () => {
    for (const id of ["q1", "q2", "q3"]) question(id);
    const ipadHeaders = { ...LAN, "x-vesper-token": await pair() };
    const mac = await inbox(LOCAL);
    const ipad = await inbox(ipadHeaders);
    await vi.waitFor(() => {
      expect(mac.messages[0]?.type).toBe("hello");
      expect(ipad.messages[0]?.type).toBe("hello");
    });
    const macId = mac.messages[0]?.type === "hello" ? mac.messages[0].clientId : "";
    const ipadId = ipad.messages[0]?.type === "hello" ? ipad.messages[0].clientId : "";
    expect(macId).not.toBe(ipadId);
    const f = app.fastify;
    const { id: setId } = (
      await f.inject({
        method: "POST",
        url: "/api/practice",
        headers: LOCAL,
        payload: { mode: "exam", ids: ["q1", "q2", "q3"] },
      })
    ).json<{ id: string }>();
    const url = `/api/practice/${setId}`;
    const get = () => f.inject({ url, headers: ipadHeaders });
    const patch = (headers: Record<string, string>, payload: object) =>
      f.inject({ method: "PUT", url: `${url}/draft`, headers, payload });
    const change = (action: string, headers: Record<string, string>, payload?: object) =>
      f.inject({
        method: "POST",
        url: `${url}/${action}`,
        headers,
        ...(payload ? { payload } : {}),
      });
    database.sqlite
      .prepare("UPDATE practice_sets SET result = ? WHERE id = ?")
      .run(
        JSON.stringify({ draft: { answers: { q1: { choice: "A" } }, ink: {}, elapsedSec: 10 } }),
        setId,
      );
    expect((await get()).json().draft).toMatchObject({ revision: 0, questionUpdatedAt: {} });

    const fromMac = { ...LOCAL, "x-vesper-client": macId };
    const fromIpad = { ...ipadHeaders, "x-vesper-client": ipadId };
    const saves = await Promise.all([
      patch(fromMac, {
        draft: { answers: { q2: { choice: "A" } }, ink: { q2: strokes }, elapsedSec: 22 },
      }),
      patch(fromIpad, {
        draft: { answers: { q3: { choice: "A" } }, ink: { q3: strokes }, elapsedSec: 15 },
      }),
    ]);
    expect(saves.map((res) => res.statusCode)).toEqual([200, 200]);
    await vi.waitFor(() => {
      expect(ipad.messages).toContainEqual({ type: "practice.draft", setId, by: macId });
      expect(mac.messages).toContainEqual({ type: "practice.draft", setId, by: ipadId });
    });
    const merged = (await get()).json().draft;
    expect(merged).toMatchObject({
      answers: { q1: { choice: "A" }, q2: { choice: "A" }, q3: { choice: "A" } },
      ink: { q2: strokes, q3: strokes },
      elapsedSec: 22,
      questionUpdatedAt: { q2: expect.any(Number), q3: expect.any(Number) },
    });
    expect(merged.questionUpdatedAt.q2).not.toBe(merged.questionUpdatedAt.q3);

    const cleared = await patch(
      { ...ipadHeaders, "x-vesper-client": macId },
      {
        draft: { answers: { q2: {} }, ink: { q2: [] } },
      },
    );
    expect(cleared.statusCode).toBe(200);
    const now = (await get()).json().draft;
    expect(now.answers.q2).toEqual({});
    expect(now.ink.q2).toEqual([]);
    expect(now.questionUpdatedAt.q2).toBeGreaterThan(merged.questionUpdatedAt.q2);
    expect(now.questionUpdatedAt.q3).toBe(merged.questionUpdatedAt.q3);
    expect(
      (await patch(fromMac, { expectedRevision: merged.revision, draft: merged })).statusCode,
    ).toBe(409);
    await vi.waitFor(() =>
      expect(mac.messages).toContainEqual({ type: "practice.draft", setId, by: null }),
    );
    expect(
      (await change("submit", fromMac, { expectedRevision: merged.revision })).statusCode,
    ).toBe(409);
    expect((await change("abandon", fromIpad)).statusCode).toBe(200);
    expect((await get()).json().status).toBe("abandoned");
    expect((await change("resume", LOCAL)).statusCode).toBe(200);
    expect((await get()).json().status).toBe("doing");
    expect(
      (
        await change("submit", fromMac, {
          expectedRevision: now.revision,
          draft: { answers: { q2: { choice: "A" } } },
        })
      ).statusCode,
    ).toBe(200);
    await vi.waitFor(() => {
      expect(mac.messages).toContainEqual({
        type: "practice.state",
        setId,
        status: "abandoned",
        by: ipadId,
      });
      expect(ipad.messages).toEqual(
        expect.arrayContaining([
          { type: "practice.state", setId, status: "doing", by: null },
          { type: "practice.state", setId, status: "grading", by: macId },
          { type: "practice.done", setId },
        ]),
      );
    });
    expect((await get()).json()).toMatchObject({
      status: "submitted",
      grading: false,
      result: { answers: { q1: { choice: "A" }, q2: { choice: "A" }, q3: { choice: "A" } } },
    });
    expect((await change("submit", fromMac, { expectedRevision: now.revision })).statusCode).toBe(
      400,
    );
  });
});

describe("纸上作答", () => {
  it("打开解答题、镜像笔迹、退出后再发，并拒绝访问旧任务", async () => {
    paperFixtures();
    const f = app.fastify;
    const headers = { ...LAN, "x-vesper-token": await pair() };
    const mac = await inbox(LOCAL);
    const ipad = await inbox(headers);
    const open = (widgetId: string, requestHeaders = LOCAL, sessionId = "session") =>
      f.inject({
        method: "POST",
        url: "/api/paper",
        headers: requestHeaders,
        payload: { sessionId, widgetId },
      });
    const current = () => f.inject({ url: "/api/paper", headers });
    const write = (id: string, payload: object, requestHeaders: Record<string, string> = headers) =>
      f.inject({ method: "PUT", url: `/api/paper/${id}/ink`, headers: requestHeaders, payload });
    const close = (id: string, reason: string, requestHeaders: Record<string, string> = headers) =>
      f.inject({
        method: "DELETE",
        url: `/api/paper/${id}`,
        headers: requestHeaders,
        payload: { reason },
      });
    expect((await current()).json()).toBeNull();
    for (const widgetId of ["missing", "w4", "w7"])
      expect((await open(widgetId)).statusCode).toBe(404);
    expect((await open("w1", LOCAL, "wrong-session")).statusCode).toBe(404);
    expect((await f.inject({ url: "/api/sessions/session", headers })).statusCode).toBe(200);
    const job = (await open("w1")).json<PaperJob>();
    expect(job).toMatchObject({
      id: expect.any(String),
      sessionId: "session",
      widgetId: "w1",
      source: "合成会话",
      kind: "essay",
      stem: "先写第一题",
      options: [],
      choice: [],
      figures: ["bank/figure.png"],
      ink: { width: 1400, height: 2400, strokes: [], redStrokes: [] },
    });
    expect((await open("w1")).json().id).toBe(job.id);
    expect((await current()).json()).toEqual(job);
    expect((await write("old-job", { strokes })).statusCode).toBe(404);
    expect((await write(job.id, { strokes }, LOCAL)).statusCode).toBe(403);
    expect((await write(job.id, { strokes: [[[1, 2]]] })).statusCode).toBe(400);
    expect(
      (await write(job.id, { strokes: Array.from({ length: 10001 }, () => strokes[0]) }))
        .statusCode,
    ).toBe(400);
    expect((await write(job.id, { strokes, redStrokes: [1] })).statusCode).toBe(400);
    const saved = (await write(job.id, { strokes, redStrokes: [0] })).json();
    expect(saved).toEqual({ revision: 1 });
    await vi.waitFor(() => {
      expect(mac.messages).toContainEqual({ type: "paper.presence", connected: true });
      expect(mac.messages).toContainEqual({
        type: "paper.ink",
        jobId: job.id,
        revision: 1,
        strokes,
        redStrokes: [0],
        choice: [],
      });
      expect(ipad.messages).toContainEqual({ type: "paper.open", job });
    });
    expect(ipad.messages.some((msg) => msg.type === "paper.ink")).toBe(false);
    expect((await current()).json().ink).toMatchObject({ strokes, redStrokes: [0] });
    expect((await close(job.id, "recalled")).statusCode).toBe(400);
    expect((await close(job.id, "left")).statusCode).toBe(200);
    expect((await current()).json()).toBeNull();
    const restore = (sessionId: string, headers = LOCAL) =>
      f.inject({ url: `/api/paper?sessionId=${sessionId}`, headers });
    expect((await restore("session", headers)).json().drafts).toHaveLength(1);
    expect((await restore("wrong-session")).json()).toEqual({ job: null, drafts: [] });
    expect((await restore("session")).json()).toEqual({
      job: null,
      drafts: [{ ...job, revision: 1, ink: { ...job.ink, strokes, redStrokes: [0] } }],
    });
    const resumed = (await open("w1")).json<PaperJob>();
    expect(resumed.id).not.toBe(job.id);
    expect(resumed.ink).toMatchObject({ strokes, redStrokes: [0] });
    expect((await restore("session")).json()).toEqual({ job: resumed, drafts: [] });
    expect((await close(job.id, "left")).statusCode).toBe(404);
    expect(
      (await f.inject({ method: "POST", url: `/api/paper/${job.id}/submit`, headers })).statusCode,
    ).toBe(404);

    const replacement = (await open("w2")).json<PaperJob>();
    expect(replacement.ink.strokes).toEqual([]);
    expect((await close(replacement.id, "recalled", LOCAL)).statusCode).toBe(200);
    const next = (await open("w1")).json<PaperJob>();
    expect(next.ink).toEqual(resumed.ink);
    for (const bad of [
      [[[1, 2, 0, 1, 2, 3, 4, 5]]],
      [
        [
          [1, 2, 0],
          [1, 2, 0, 1],
        ],
      ],
      [[[1, 2, 0, null]]],
      [[]],
    ]) {
      expect((await write(next.id, { strokes: bad })).statusCode).toBe(400);
    }
    expect((await write(next.id, { strokes: richStrokes, redStrokes: [] })).statusCode).toBe(200);
    expect((await current()).json().ink).toMatchObject({ strokes: richStrokes, redStrokes: [] });
    await vi.waitFor(() =>
      expect(ipad.messages.filter((m) => m.type === "paper.closed")).toEqual([
        { type: "paper.closed", jobId: job.id, reason: "left" },
        { type: "paper.closed", jobId: resumed.id, reason: "recalled" },
        { type: "paper.closed", jobId: replacement.id, reason: "recalled" },
      ]),
    );
    expect(
      (await f.inject({ method: "DELETE", url: "/api/sessions/session", headers: LOCAL }))
        .statusCode,
    ).toBe(200);
    expect((await current()).json()).toBeNull();
    expect((await restore("session")).json()).toEqual({ job: null, drafts: [] });
    await vi.waitFor(() =>
      expect(ipad.messages).toContainEqual({
        type: "paper.closed",
        jobId: next.id,
        reason: "recalled",
      }),
    );
  });

  it("选择题和填空题也能上纸面：选项跟着草稿走，没打草稿也能交选择", async () => {
    paperFixtures();
    const f = app.fastify;
    const headers = { ...LAN, "x-vesper-token": await pair() };
    const open = async (widgetId: string, choice?: unknown) =>
      f.inject({
        method: "POST",
        url: "/api/paper",
        headers,
        payload: { sessionId: "session", widgetId, ...(choice ? { choice } : {}) },
      });
    const write = (id: string, payload: object) =>
      f.inject({ method: "PUT", url: `/api/paper/${id}/ink`, headers, payload });
    const submit = (id: string, payload: object) =>
      f.inject({ method: "POST", url: `/api/paper/${id}/submit`, headers, payload });
    await f.inject({
      method: "PUT",
      url: "/api/models/slots",
      headers: LOCAL,
      payload: { main: { provider: FAUX_PROVIDER, model: "faux-echo" } },
    });

    const blank = (await open("w6")).json<PaperJob>();
    expect(blank).toMatchObject({ kind: "blank", stem: "填空题", options: [], choice: [] });
    expect((await write(blank.id, { strokes, choice: ["A"] })).statusCode).toBe(400);
    expect((await submit(blank.id, { revision: 0 })).json()).toEqual({ error: "还没写答案" });

    expect((await open("w5", ["C"])).statusCode).toBe(400);
    const multi = (await open("w5", ["B"])).json<PaperJob>();
    expect(multi).toMatchObject({ kind: "multi", choice: ["B"] });
    expect((await write(multi.id, { strokes, choice: ["B", "A"] })).statusCode).toBe(200);

    const job = (await open("w3")).json<PaperJob>();
    expect(job).toMatchObject({ kind: "choice", options: [{ key: "A" }, { key: "B" }] });
    expect((await submit(job.id, { revision: 0 })).json()).toEqual({ error: "还没选答案" });
    expect((await write(job.id, { strokes: [], choice: ["A", "B"] })).statusCode).toBe(400);
    expect((await write(job.id, { strokes: [], choice: ["B"] })).statusCode).toBe(200);

    expect((await open("w5")).json()).toMatchObject({ choice: ["A", "B"], ink: { strokes } });
    const again = (await open("w3")).json<PaperJob>();
    expect(again.choice).toEqual(["B"]);
    const ipad = await inbox(headers);
    expect((await submit(again.id, { revision: 0 })).statusCode).toBe(202);
    await vi.waitFor(() =>
      expect(ipad.messages).toContainEqual({
        type: "paper.closed",
        jobId: again.id,
        reason: "submitted",
      }),
    );
    // 提交成功但回执丢失，原任务重试不能再接受一次作答。
    expect((await submit(again.id, { revision: 0 })).statusCode).toBe(404);
    const unknown = await vi.waitFor(async () => {
      const response = await open("w6");
      expect(response.statusCode).toBe(200);
      return response.json<PaperJob>();
    });
    const done = () =>
      expect(ipad.messages).toContainEqual({
        type: "paper.closed",
        jobId: unknown.id,
        reason: "submitted",
      });
    expect((await submit(unknown.id, { revision: 0, unknown: true })).statusCode).toBe(202);
    await vi.waitFor(done);
    expect(
      JSON.parse(
        String(database.sqlite.prepare("SELECT state FROM widgets WHERE id = 'w6'").get()?.state),
      ),
    ).toMatchObject({ unknown: true, result: "wrong" });

    const row = database.sqlite.prepare("SELECT status, state FROM widgets WHERE id = 'w3'").get();
    expect(row?.status).toBe("answered");
    expect(JSON.parse(String(row?.state)).choice).toEqual(["B"]);
  });

  it("iPad 没开电脑会话也能直接提交，两端同步作答，失败时保留笔迹", async () => {
    paperFixtures();
    const f = app.fastify;
    const headers = { ...LAN, "x-vesper-token": await pair() };
    const ipad = await inbox(headers);
    const open = async (widgetId: string) =>
      (
        await f.inject({
          method: "POST",
          url: "/api/paper",
          headers: LOCAL,
          payload: { sessionId: "session", widgetId },
        })
      ).json<PaperJob>();
    const mixed = [...strokes, ...richStrokes];
    const write = (id: string) =>
      f.inject({
        method: "PUT",
        url: `/api/paper/${id}/ink`,
        headers,
        payload: { strokes: mixed },
      });
    const job = await open("w1");
    expect((await write(job.id)).statusCode).toBe(200);
    const upload = await f.inject({
      method: "POST",
      url: "/api/files",
      headers: { ...headers, "content-type": "image/png" },
      payload: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
      ),
    });
    expect(upload.statusCode).toBe(200);
    const image = upload.json();
    const submit = (revision = 1) =>
      f.inject({
        method: "POST",
        url: `/api/paper/${job.id}/submit`,
        headers,
        payload: { image, revision },
      });
    expect((await submit(0)).statusCode).toBe(409);
    const failed = await submit();
    expect(failed.statusCode).toBe(202);
    await vi.waitFor(() =>
      expect(ipad.messages).toContainEqual({
        type: "paper.submit.failed",
        jobId: job.id,
        submissionId: failed.json().submissionId,
        error: expect.stringContaining("主模型"),
      }),
    );
    expect((await f.inject({ url: "/api/paper", headers })).json().ink.strokes).toEqual(mixed);
    expect(
      (
        await f.inject({
          method: "PUT",
          url: "/api/models/slots",
          headers: LOCAL,
          payload: { main: { provider: FAUX_PROVIDER, model: "faux-echo" } },
        })
      ).statusCode,
    ).toBe(200);

    const mac = await inbox(LOCAL);
    const another = await inbox(LOCAL);
    mac.send({ type: "session.watch", sessionId: job.sessionId, watching: true });
    ipad.send({ type: "session.watch", sessionId: job.sessionId, watching: true });
    another.send({ type: "session.watch", sessionId: "another-session", watching: true });
    const saved = await submit();
    expect(saved.statusCode).toBe(202);
    const requestId = (
      await vi.waitFor(() => {
        const start = mac.messages.find((m) => m.type === "session.started");
        expect(start).toMatchObject({ type: "session.started", sessionId: job.sessionId });
        return start;
      })
    )?.requestId;
    await vi.waitFor(() => {
      expect(ipad.messages).toContainEqual({
        type: "paper.closed",
        jobId: job.id,
        reason: "submitted",
      });
      for (const client of [mac, ipad]) {
        expect(client.messages).toContainEqual(
          expect.objectContaining({
            type: "session.event",
            requestId,
            event: expect.objectContaining({
              type: "widget",
              widget: expect.objectContaining({ id: job.widgetId, status: "answered" }),
            }),
          }),
        );
        for (const type of ["text", "done"])
          expect(client.messages).toContainEqual(
            expect.objectContaining({
              type: "chat.event",
              requestId,
              event: expect.objectContaining({ type }),
            }),
          );
      }
    });
    expect(
      another.messages.some((m) => m.type === "chat.event" || m.type === "session.event"),
    ).toBe(false);
    const persisted = database.sqlite
      .prepare("SELECT strokes, width, height, image_path FROM ink")
      .get();
    expect(persisted).toMatchObject({
      strokes: JSON.stringify(mixed),
      width: 1400,
      height: 2400,
      image_path: image.path,
    });

    const desktopJob = await open("w2");
    expect((await write(desktopJob.id)).statusCode).toBe(200);
    mac.send({
      type: "widget.answer",
      requestId: "desktop",
      widgetId: desktopJob.widgetId,
      paperJobId: desktopJob.id,
      paperRevision: 1,
      images: [image],
      ink: { ...desktopJob.ink, strokes: mixed },
    });
    await vi.waitFor(() =>
      expect(ipad.messages).toContainEqual({
        type: "paper.closed",
        jobId: desktopJob.id,
        reason: "submitted",
      }),
    );
    await vi.waitFor(() =>
      expect(mac.messages).toContainEqual(
        expect.objectContaining({
          type: "chat.event",
          requestId: "desktop",
          event: expect.objectContaining({ type: "done" }),
        }),
      ),
    );
    expect(database.sqlite.prepare("SELECT strokes FROM ink").all()).toEqual([
      { strokes: JSON.stringify(mixed) },
      { strokes: JSON.stringify(mixed) },
    ]);
    expect((await f.inject({ url: "/api/paper", headers })).json()).toBeNull();
  });
});

describe("学习会话实时同步", () => {
  it("iPad 会话无法调用桌面笔记工具，也读不到旧工具结果", async () => {
    const settings = new SettingsRepo(database.db);
    const vault = join(root, "notes");
    mkdirSync(vault);
    const fixture = "仅桌面可读的合成笔记";
    writeFileSync(join(vault, "test.md"), fixture);
    await settings.set("notes.vaultPath", vault);
    await settings.set("models.slots", { main: { provider: FAUX_PROVIDER, model: "faux-echo" } });
    database.sqlite
      .prepare("INSERT INTO sessions (id, title, updated_at) VALUES (?, ?, ?)")
      .run("notes", "合成会话", 1);
    const toolCall = fauxAssistantMessage([fauxToolCall("notes_read", { path: "test" })]);
    const reply = fauxAssistantMessage([fauxText("合成回复")]);
    const ipadHeaders = { ...LAN, "x-vesper-token": await pair() };
    const mac = await inbox(LOCAL);
    const ipad = await inbox(ipadHeaders);
    for (const sender of [mac, ipad]) {
      const requestId = sender === mac ? "local-notes" : "ipad-notes";
      app.models.scriptFaux([toolCall, reply]);
      sender.send({ type: "chat.send", requestId, sessionId: "notes", text: "合成提问" });
      await vi.waitFor(() =>
        expect(sender.messages).toContainEqual(
          expect.objectContaining({
            type: "chat.event",
            requestId,
            event: expect.objectContaining({ type: "done" }),
          }),
        ),
      );
    }
    const local = await app.fastify.inject({ url: "/api/sessions/notes", headers: LOCAL });
    expect(local.body).toContain(fixture);
    expect(local.body).toContain("notes_unavailable");
    const lan = await app.fastify.inject({ url: "/api/sessions/notes", headers: ipadHeaders });
    expect(lan.statusCode).toBe(200);
    expect(lan.body).toContain("合成回复");
    expect(lan.body).not.toContain(fixture);
    expect(lan.body).not.toContain("notes_read");
  });

  it("iPad 开新会话、追问，两端双向流式显示并接收控件状态", async () => {
    const f = app.fastify;
    const headers = { ...LAN, "x-vesper-token": await pair() };
    expect(
      (
        await f.inject({
          method: "PUT",
          url: "/api/models/slots",
          headers: LOCAL,
          payload: { main: { provider: FAUX_PROVIDER, model: "faux-echo" } },
        })
      ).statusCode,
    ).toBe(200);
    const mac = await inbox(LOCAL);
    const ipad = await inbox(headers);
    const waitDone = (client: typeof mac, requestId: string) =>
      vi.waitFor(() =>
        expect(client.messages).toContainEqual(
          expect.objectContaining({
            type: "chat.event",
            requestId,
            event: expect.objectContaining({ type: "done" }),
          }),
        ),
      );
    const setup = { kind: "topic", depth: "intro", minutes: 30 } as const;
    expect((await f.inject({ url: "/api/study-setup", headers })).json()).toEqual({});
    ipad.send({ type: "chat.send", requestId: "new", text: "新会话", setup });
    const sessionId =
      (
        await vi.waitFor(() => {
          const created = ipad.messages.find((m) => m.type === "chat.session");
          expect(created).toBeDefined();
          return created;
        })
      )?.sessionId ?? "";
    await waitDone(ipad, "new");
    for (const client of [ipad, mac])
      expect(client.messages).toContainEqual({ type: "study-setup.changed" });
    expect((await f.inject({ url: `/api/sessions/${sessionId}`, headers })).json()).toMatchObject({
      setup,
    });
    expect((await f.inject({ url: "/api/study-setup", headers })).json()).toEqual({ setup });
    for (const client of [ipad, mac])
      client.send({ type: "session.watch", sessionId, watching: true });
    const others = await inbox(LOCAL);
    others.send({ type: "session.watch", sessionId: "unrelated", watching: true });
    for (const [sender, receiver, requestId] of [
      [mac, ipad, "mac"],
      [ipad, mac, "ipad"],
    ] as const) {
      sender.send({ type: "chat.send", requestId, sessionId, text: "跨端回复" });
      if (requestId === "mac") {
        await vi.waitFor(() =>
          expect(receiver.messages).toContainEqual(
            expect.objectContaining({
              type: "chat.event",
              requestId,
              event: expect.objectContaining({ type: "text" }),
            }),
          ),
        );
        const late = await inbox(headers);
        late.send({ type: "session.watch", sessionId, watching: true });
        await waitDone(late, requestId);
        expect(late.messages).toContainEqual(
          expect.objectContaining({ type: "session.started", sessionId, requestId }),
        );
        expect(late.messages).toContainEqual(
          expect.objectContaining({
            type: "chat.event",
            requestId,
            event: expect.objectContaining({ type: "text" }),
          }),
        );
        late.ws.close();
      }
      await waitDone(receiver, requestId);
      expect(receiver.messages).toContainEqual(
        expect.objectContaining({
          type: "session.started",
          sessionId,
          requestId,
          text: "跨端回复",
          baseSeq: expect.any(Number),
        }),
      );
      expect(receiver.messages).toContainEqual(
        expect.objectContaining({
          type: "chat.event",
          requestId,
          event: expect.objectContaining({ type: "text" }),
        }),
      );
    }
    const message = (await f.inject({ url: `/api/sessions/${sessionId}/messages`, headers }))
      .json()
      .find((m: { role: string }) => m.role === "assistant");
    ipad.send({
      type: "chat.send",
      requestId: "branch",
      text: "请详解",
      branch: { parentId: sessionId, quote: "选中的文字", fromMessageId: message.id },
    });
    await waitDone(ipad, "branch");
    const branch = ipad.messages.find((m) => m.type === "chat.session" && m.requestId === "branch");
    expect(branch).toBeDefined();
    expect(
      (await f.inject({ url: `/api/sessions/${sessionId}`, headers })).json().branches,
    ).toMatchObject([{ id: branch?.type === "chat.session" ? branch.sessionId : undefined }]);

    database.sqlite
      .prepare(
        "INSERT INTO widgets (id, session_id, message_id, kind, payload, status) VALUES (?, ?, ?, 'confirm', ?, 'open')",
      )
      .run(
        "confirm",
        sessionId,
        message.id,
        JSON.stringify({ stem: "明白了吗", options: [{ key: "A", text: "明白了" }] }),
      );
    ipad.send({ type: "widget.answer", requestId: "answer", widgetId: "confirm", choice: ["A"] });
    await waitDone(mac, "answer");
    expect(mac.messages).toContainEqual(
      expect.objectContaining({
        type: "session.event",
        requestId: "answer",
        event: expect.objectContaining({
          type: "widget",
          widget: expect.objectContaining({ id: "confirm", status: "answered" }),
        }),
      }),
    );
    expect(
      others.messages.some((m) => m.type === "session.started" || m.type === "chat.event"),
    ).toBe(false);
  });
});

describe("iPad 局域网配对", () => {
  it("按真实监听入口区分令牌，并验证局域网当前 Host 和端口", async () => {
    const f = app.fastify;
    expect(app.ipad.lan.listen).not.toHaveBeenCalled();
    expect((await f.inject({ url: "/api/health", headers: { host: LOCAL.host } })).statusCode).toBe(
      401,
    );
    expect((await f.inject({ url: "/api/health", headers: LOCAL })).statusCode).toBe(200);
    expect(
      (await f.inject({ url: "/api/health", headers: { ...LOCAL, host: LAN.host } })).statusCode,
    ).toBe(403);
    const token = await pair();
    expect((await f.inject({ url: "/pair", headers: LAN })).body).toBe("<h1>配对页外壳</h1>");
    expect((await f.inject({ url: "/assets/main.js", headers: LAN })).body).toBe("/* 前端入口 */");
    // 本机令牌不能在局域网使用，设备令牌也不能在本机入口使用。
    expect((await f.inject({ url: "/api/today", headers: LAN })).statusCode).toBe(401);
    expect(
      (
        await f.inject({
          url: "/api/today",
          headers: { ...LAN, "x-vesper-token": LOCAL["x-vesper-token"] },
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (await f.inject({ url: "/api/today", headers: { ...LOCAL, "x-vesper-token": token } }))
        .statusCode,
    ).toBe(401);
    for (const host of [
      "localhost:43123",
      "localhost.evil.test:43123",
      "192.168.1.21:43123",
      IP,
      `${IP}:43124`,
      "vesper.local.evil.test:43123",
    ]) {
      expect((await f.inject({ url: "/pair", headers: { ...LAN, host } })).statusCode).toBe(403);
    }
    for (const host of [LAN.host, "10.0.1.20:43123", "VESPER.LOCAL:43123"]) {
      expect(
        (
          await f.inject({
            url: "/api/appearance",
            headers: { ...LAN, host, "x-vesper-token": token },
          })
        ).statusCode,
      ).toBe(200);
    }
    vi.mocked(app.ipad.lan.network).addresses.splice(0, 1);
    expect(
      (await f.inject({ url: "/api/appearance", headers: { ...LAN, "x-vesper-token": token } }))
        .statusCode,
    ).toBe(403);
  });

  it("用请求体兑换一次口令，只存哈希，换一个和过期都让旧口令失效", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const original = await issue();
    const rotated = await issue(true);
    expect(rotated).not.toBe(original);
    expect((await exchange(original)).statusCode).toBe(401);
    const queryOnly = await app.fastify.inject({
      method: "POST",
      url: `${PAIR}?code=${rotated}`,
      headers: { ...LAN, origin: ORIGIN },
      payload: {},
    });
    expect(queryOnly.statusCode).toBe(401);
    const results = await Promise.all([exchange(rotated), exchange(rotated)]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 401]);
    const token = results.find((r) => r.statusCode === 200)?.json<{ token: string }>().token ?? "";
    const stored = database.sqlite.prepare("SELECT * FROM ipad_devices").all();
    expect(stored).toEqual([
      {
        id: expect.any(String),
        name: expect.stringMatching(/^iPad · /),
        token_hash: createHash("sha256").update(token).digest("hex"),
        paired_at: now,
        last_seen_at: now,
      },
    ]);
    const expiring = await issue(true);
    clock.mockReturnValue(now + 10 * 60_000);
    expect((await exchange(expiring)).statusCode).toBe(401);
    expect(
      (await app.fastify.inject({ url: "/api/ipad", headers: LOCAL })).json().qrSvg,
    ).toBeNull();
  });

  it("默认拒绝表外方法和路由，允许今日、题库、专项、练习及照片", async () => {
    const f = app.fastify;
    const token = await pair();
    const headers = { ...LAN, "x-vesper-token": token };
    database.sqlite
      .prepare("INSERT INTO sessions (id, title, updated_at) VALUES (?, ?, ?)")
      .run("ai", "会话标题", Date.now());
    for (const url of [
      "/api/appearance",
      "/api/today",
      "/api/practice",
      "/api/practice/papers",
      "/api/bank",
      "/api/bank/points",
      "/api/questions/ai-fixes",
      "/api/mistakes",
      "/api/specialty?subject=数学",
      "/api/english",
      "/api/sessions",
      "/api/sessions/ai",
      "/api/sessions/ai/messages",
      "/api/usage/session/ai",
      "/api/usage/session/ai/summary",
    ]) {
      const response = await f.inject({ url, headers });
      expect(response.statusCode, url).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
    }
    expect(
      (
        await f.inject({
          method: "POST",
          url: "/api/practice/plan",
          headers,
          payload: { subject: "数学" },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (await f.inject({ method: "DELETE", url: "/api/specialty/mistakes/missing", headers }))
        .statusCode,
    ).toBe(409);
    expect((await f.inject({ url: "/api/today", headers })).json()).toMatchObject({
      last: null,
      plan: { found: false },
    });
    expect((await f.inject({ url: "/api/today", headers: LOCAL })).json().last.title).toBe(
      "会话标题",
    );
    for (const [method, url] of [
      ["GET", "/api/models"],
      ["GET", "/api/usage"],
      ["GET", "/api/ipad"],
      ["GET", "/api/notes/list"],
      ["GET", "/api/usage/quota"],
      ["POST", "/api/widgets/w1/note"],
      ["POST", "/api/notes/open"],
      ["GET", "/api/momo"],
      ["GET", "/api/bank/pack"],
      ["GET", "/api/transfer/options"],
      ["POST", "/api/transfer/export"],
      ["POST", "/api/transfer/preview"],
      ["POST", "/api/transfer/confirm"],
      ["POST", "/api/bank/pack/import"],
      ["POST", "/api/questions/ai-fixes"],
      ["HEAD", "/api/questions/ai-fixes"],
      ["PUT", "/api/appearance"],
      ["POST", "/api/today/task"],
      ["POST", "/api/questions/1/typo"],
      ["POST", "/api/mistakes/ocr"],
      ["DELETE", "/api/mistakes/1"],
      ["POST", "/api/models/chatgpt/login"],
      ["GET", "/api/not-added-yet"],
    ] as const) {
      expect((await f.inject({ method, url, headers })).statusCode, `${method} ${url}`).toBe(403);
    }
    expect((await f.inject({ url: `/api/today?token=${token}`, headers: LAN })).statusCode).toBe(
      401,
    );
    const upload = await f.inject({
      method: "POST",
      url: "/api/files",
      headers: { ...headers, "content-type": "image/png" },
      payload: Buffer.from("photo"),
    });
    expect(upload.statusCode).toBe(200);
    const photo = await f.inject({
      url: `/api/files/${upload.json().path}?token=${token}`,
      headers: LAN,
    });
    expect(photo.statusCode).toBe(200);
    expect(photo.headers["cache-control"]).toBe("no-store");
    const text = await f.inject({
      method: "POST",
      url: "/api/files",
      headers: {
        ...LOCAL,
        "content-type": "application/octet-stream",
        "x-vesper-mime": "text/plain",
      },
      payload: Buffer.from("attachment"),
    });
    expect(text.statusCode).toBe(200);
    expect((await f.inject({ url: `/api/files/${text.json().path}`, headers })).statusCode).toBe(
      403,
    );
    expect(
      (
        await f.inject({
          method: "POST",
          url: "/api/files",
          headers: {
            ...headers,
            "content-type": "application/octet-stream",
            "x-vesper-mime": "text/plain",
          },
          payload: Buffer.from("attachment"),
        })
      ).statusCode,
    ).toBe(403);
  });

  it("拒绝未配对升级和笔记命令，只给设备推送允许的通知", async () => {
    const f = app.fastify;
    const token = await pair();
    await expect(f.injectWS("/api/ws", { headers: LAN })).rejects.toThrow("401");
    const { ws, messages } = await inbox({ ...LAN, "x-vesper-token": token });
    app.hub.broadcast({ type: "sessions.changed" });
    app.hub.broadcast({ type: "models.changed" });
    app.hub.broadcast({ type: "login.event", event: { type: "need_code", message: "仅本机" } });
    app.hub.broadcast({
      type: "session.event",
      requestId: "fixture",
      event: {
        type: "note_progress",
        progress: { files: [{ path: "数学/合成", status: "running", chars: 1 }], line: "仅本机" },
      },
    });
    app.hub.broadcast({
      type: "session.event",
      requestId: "fixture",
      event: {
        type: "arrangement_progress",
        progress: { startedAt: 0, stage: "plan", points: 6, units: 2, retry: false },
      },
    });
    app.hub.broadcast({ type: "data.changed", what: ["usage", "practice"] });
    app.hub.broadcast({ type: "practice.done", setId: "fixture" });
    await vi.waitFor(() =>
      expect(messages).toEqual([
        { type: "hello", clientId: expect.any(String) },
        { type: "sessions.changed" },
        { type: "data.changed", what: ["usage", "practice"] },
        { type: "practice.done", setId: "fixture" },
      ]),
    );
    const closed = once(ws, "close");
    ws.send(
      JSON.stringify({
        type: "session.command",
        command: "note",
        requestId: "fixture",
        sessionId: "ai",
      }),
    );
    expect((await closed)[0]).toBe(1003);
    expect(database.sqlite.prepare("SELECT id FROM sessions").all()).toEqual([]);
  });

  it("数字码与二维码共用一次机会，五次输错时同时作废", async () => {
    const read = async () =>
      (await app.fastify.inject({ url: "/api/ipad", headers: LOCAL })).json();
    const qr = await issue();
    const digits = (await read()).pairingCode as string;
    expect(digits).toMatch(/^\d{6}$/);
    const wrong = digits === "000000" ? "000001" : "000000";
    for (let i = 0; i < 4; i++) expect((await exchange(wrong)).statusCode).toBe(401);
    expect((await read()).pairingCode).toBe(digits);
    expect((await exchange(wrong)).statusCode).toBe(401);
    expect((await read()).pairingCode).toBeNull();
    expect((await exchange(digits)).statusCode).toBe(401);
    expect((await exchange(qr)).statusCode).toBe(401);

    const rotatedQr = await issue(true);
    const next = (await read()).pairingCode as string;
    expect((await exchange(next)).statusCode).toBe(200);
    expect((await exchange(rotatedQr)).statusCode).toBe(401);

    const finalQr = await issue(true);
    const finalDigits = (await read()).pairingCode as string;
    expect((await exchange(finalQr)).statusCode).toBe(200);
    expect((await exchange(finalDigits)).statusCode).toBe(401);
  });

  it("通过 cookie 读接口、连 WebSocket 和传图，拒绝跨站写入和升级", async () => {
    const paired = await exchange(await issue());
    const setCookie = String(paired.headers["set-cookie"]);
    expect(setCookie).toMatch(
      /^vesper-ipad-token=[\w-]{43}; Max-Age=\d+; Path=\/; SameSite=Strict; HttpOnly$/,
    );
    const headers = { ...LAN, cookie: setCookie.split(";")[0] ?? "" };
    const f = app.fastify;
    expect((await f.inject({ url: "/api/today", headers })).statusCode).toBe(200);
    const upload = (extra: Record<string, string>) =>
      f.inject({
        method: "POST",
        url: "/api/files",
        headers: { ...headers, "content-type": "image/png", ...extra },
        payload: Buffer.from("photo"),
      });
    expect((await upload({})).statusCode).toBe(403);
    expect((await upload({ origin: "http://other.local", "x-vesper-lan": "1" })).statusCode).toBe(
      403,
    );
    const accepted = await upload({ "x-vesper-lan": "1" });
    expect(accepted.statusCode).toBe(200);
    expect((await upload({ origin: ORIGIN })).statusCode).toBe(200);
    expect(
      (await f.inject({ url: `/api/files/${accepted.json().path}`, headers })).statusCode,
    ).toBe(200);
    expect(
      (await f.inject({ method: "POST", url: PAIR, headers: LAN, payload: {} })).statusCode,
    ).toBe(403);
    await expect(f.injectWS("/api/ws", { headers })).rejects.toThrow("401");
    await expect(
      f.injectWS("/api/ws", { headers: { ...headers, origin: "http://other.local" } }),
    ).rejects.toThrow("403");
    const mac = await inbox(LOCAL);
    await inbox({ ...headers, origin: ORIGIN });
    await inbox({ ...headers, origin: ORIGIN });
    const [, first, second] = [...f.websocketServer.clients];
    if (!first || !second) throw new Error("找不到模拟的设备连接");
    await vi.waitFor(() =>
      expect(mac.messages).toContainEqual({ type: "ipad.presence", onlineDevices: 1 }),
    );
    const closed = once(first, "close");
    first.terminate();
    await closed;
    expect(
      mac.messages.filter((m) => m.type === "ipad.presence").map((m) => m.onlineDevices),
    ).toEqual([0, 1]);
    second.terminate();
    await vi.waitFor(() =>
      expect(
        mac.messages.filter((m) => m.type === "ipad.presence").map((m) => m.onlineDevices),
      ).toEqual([0, 1, 0]),
    );
  });

  it("更新最后访问和设备名，作废后拒绝 HTTP 并断开同一设备的两个连接", async () => {
    const first = await pair();
    const second = await pair(true);
    const f = app.fastify;
    const firstUrl = `/api/ws?token=${first}`;
    const ws1 = await f.injectWS(firstUrl, { headers: LAN });
    const ws2 = await f.injectWS(firstUrl, { headers: LAN });
    const other = await f.injectWS(`/api/ws?token=${second}`, { headers: LAN });
    const old = database.sqlite
      .prepare("SELECT id, paired_at FROM ipad_devices WHERE token_hash = ?")
      .get(createHash("sha256").update(first).digest("hex"));
    const id = old?.id;
    const at = Number(old?.paired_at) + 1000;
    vi.spyOn(Date, "now").mockReturnValue(at);
    const url = `/api/ipad/devices/${id}`;
    expect(
      (
        await f.inject({
          method: "PATCH",
          url,
          headers: LOCAL,
          payload: { name: "书桌 iPad" },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (await f.inject({ url: "/api/appearance", headers: { ...LAN, "x-vesper-token": first } }))
        .statusCode,
    ).toBe(200);
    expect((await f.inject({ url: "/api/ipad", headers: LOCAL })).json().devices).toContainEqual({
      id,
      name: "书桌 iPad",
      pairedAt: old?.paired_at,
      lastSeenAt: at,
    });
    const closed = Promise.all([once(ws1, "close"), once(ws2, "close")]);
    expect((await f.inject({ method: "DELETE", url, headers: LOCAL })).statusCode).toBe(200);
    expect((await closed).map(([code]) => code)).toEqual([1008, 1008]);
    expect(
      (await f.inject({ url: "/api/today", headers: { ...LAN, "x-vesper-token": first } }))
        .statusCode,
    ).toBe(401);
    await expect(f.injectWS(firstUrl, { headers: LAN })).rejects.toThrow("401");
    const update = once(other, "message");
    app.hub.broadcast({ type: "appearance.changed" });
    expect(JSON.parse(String((await update)[0]))).toEqual({ type: "appearance.changed" });
    other.close();
  });

  it("开关共用固定端口，恢复配置遇到端口被占用时保留原端口", async () => {
    const settings = new SettingsRepo(database.db);
    await app.ipad.restore();
    expect(app.ipad.lan.listen).not.toHaveBeenCalled();
    const token = await pair();
    expect(app.ipad.lan.listen).toHaveBeenLastCalledWith(0);
    expect(await settings.get("ipad.lan")).toEqual({ enabled: true, port: PORT });
    expect((await setEnabled(false)).json()).toMatchObject({ enabled: false, qrSvg: null });
    expect(app.ipad.lan.close).toHaveBeenCalledTimes(1);
    expect(
      (
        await app.fastify.inject({
          url: "/api/today",
          headers: { ...LAN, "x-vesper-token": token },
        })
      ).statusCode,
    ).toBe(403);
    expect(await settings.get("ipad.lan")).toEqual({ enabled: false, port: PORT });
    await setEnabled(true);
    expect(app.ipad.lan.listen).toHaveBeenLastCalledWith(PORT);
    await app.ipad.lan.close();
    vi.mocked(app.ipad.lan.listen).mockRejectedValueOnce(
      Object.assign(new Error("busy"), { code: "EADDRINUSE" }),
    );
    await app.ipad.restore();
    expect(await app.ipad.status()).toMatchObject({
      enabled: true,
      address: null,
      error: "iPad 连接端口已被占用",
    });
    expect(await settings.get("ipad.lan")).toEqual({ enabled: true, port: PORT });
    await app.ipad.restore();
    expect(app.ipad.lan.listen).toHaveBeenLastCalledWith(PORT);
    expect(await app.ipad.status()).toMatchObject({ enabled: true, error: null });
  });
});

it("计时：作答开始走，两端同步，时间行随消息存但不给界面；到时间能再学；iPad 能暂停", async () => {
  const { sqlite } = database;
  sqlite
    .prepare("INSERT INTO sessions (id, title, setup, updated_at) VALUES ('st', '计时会话', ?, 1)")
    .run(JSON.stringify({ kind: "chapter-study", minutes: 30 }));
  question("q-time");
  sqlite.exec(`INSERT INTO messages (id, session_id, seq, role, parts, created_at) VALUES ('tm', 'st', 0, 'assistant', '[{"type":"text","text":"做题"}]', 1);
    INSERT INTO widgets (id, session_id, message_id, kind, question_id, payload, status) VALUES ('tw', 'st', 'tm', 'choice', 'q-time', '{"stem":"选","options":[{"key":"A","text":"甲"},{"key":"B","text":"乙"}]}', 'open')`);
  const f = app.fastify;
  await f.inject({
    method: "PUT",
    url: "/api/models/slots",
    headers: LOCAL,
    payload: { main: { provider: FAUX_PROVIDER, model: "faux-echo" } },
  });
  const headers = { ...LAN, "x-vesper-token": await pair() };
  const mac = await inbox(LOCAL);
  const ipad = await inbox(headers);
  for (const client of [mac, ipad])
    client.send({ type: "session.watch", sessionId: "st", watching: true });
  const states = (client: typeof mac) =>
    client.messages.flatMap((m) => (m.type === "timer.state" ? [m.state] : []));
  await vi.waitFor(() =>
    expect(states(mac).at(-1)).toMatchObject({ paused: "off", targetMinutes: 30 }),
  );
  mac.send({ type: "widget.answer", requestId: "r", widgetId: "tw", choice: ["A"] });
  await vi.waitFor(() => {
    expect(states(mac).at(-1)?.running).toBe(true);
    expect(states(ipad).at(-1)?.running).toBe(true);
  });
  await vi.waitFor(() =>
    expect(sqlite.prepare("SELECT status FROM widgets WHERE id = 'tw'").get()?.status).toBe(
      "answered",
    ),
  );
  await vi.waitFor(() => {
    const saved = sqlite
      .prepare("SELECT parts FROM messages WHERE session_id = 'st' AND role = 'user'")
      .get();
    expect(String(saved?.parts)).toContain("已学 0 / 30 分钟");
  });
  const view = (await f.inject({ url: "/api/sessions/st", headers })).body;
  expect(view).not.toContain("已学 0 / 30 分钟");

  const act = (payload: object, h: Record<string, string> = headers) =>
    f.inject({ method: "POST", url: "/api/sessions/st/timer", headers: h, payload });
  expect((await act({ action: "pause" })).json()).toMatchObject({ paused: "manual" });
  await vi.waitFor(() => expect(states(mac).at(-1)?.paused).toBe("manual"));
  await vi.waitFor(() => expect(states(mac).at(-1)?.busy).toBe(false));
  expect((await act({ action: "extend", minutes: 7 })).statusCode).toBe(400);
  expect((await act({ action: "extend", minutes: 30 })).json()).toMatchObject({
    targetMinutes: 60,
  });
  sqlite.exec(
    "INSERT INTO sessions (id,title,archived_from,updated_at) VALUES ('archived-timer','存档','learnharness',1)",
  );
  for (const id of ["none", "archived-timer"]) {
    const url = `/api/sessions/${id}/timer`;
    expect((await f.inject({ url, headers })).json()).toBeNull();
    expect(
      (await f.inject({ method: "POST", url, headers, payload: { action: "resume" } })).statusCode,
    ).toBe(404);
  }
  expect(
    (
      await f.inject({
        method: "PUT",
        url: "/api/study-timer",
        headers,
        payload: { enabled: false },
      })
    ).statusCode,
  ).toBe(403);
  await f.inject({
    method: "PUT",
    url: "/api/study-timer",
    headers: LOCAL,
    payload: { enabled: false },
  });
  await vi.waitFor(() => {
    expect(states(mac).at(-1)).toBeNull();
    expect(states(ipad).at(-1)).toBeNull();
  });
  expect((await act({ action: "resume" })).statusCode).toBe(404);
  await f.inject({
    method: "PUT",
    url: "/api/study-timer",
    headers: LOCAL,
    payload: { enabled: true },
  });
  await vi.waitFor(() => {
    expect(states(mac).at(-1)).toMatchObject({ paused: "off", targetMinutes: 60 });
    expect(states(ipad).at(-1)).toMatchObject({ paused: "off", targetMinutes: 60 });
  });
  ipad.send({ type: "timer.set", sessionId: "st", action: "resume" });
  await vi.waitFor(() => expect(states(mac).at(-1)?.running).toBe(true));
  mac.send({
    type: "chat.send",
    sessionId: "st",
    requestId: "setup-time",
    text: "",
    setup: { minutes: null },
  });
  await vi.waitFor(() => {
    expect(states(mac).at(-1)?.targetMinutes).toBeNull();
    expect(states(ipad).at(-1)?.targetMinutes).toBeNull();
    expect(states(mac).at(-1)?.busy).toBe(false);
  });
});

it("桌面与配对 iPad 同时收到目标秒的暂停和再学状态", async () => {
  const start = Date.now();
  const now = vi.spyOn(Date, "now").mockReturnValue(start);
  database.sqlite.exec(`INSERT INTO sessions (id,title,phase,setup,updated_at)
    VALUES ('deadline','到时间','teach','{"minutes":1}',1)`);
  const headers = { ...LAN, "x-vesper-token": await pair() };
  const mac = await inbox(LOCAL);
  const ipad = await inbox(headers);
  for (const c of [mac, ipad])
    c.send({ type: "session.watch", sessionId: "deadline", watching: true });
  const assertState = async (state: object) =>
    vi.waitFor(() => {
      for (const c of [mac, ipad]) {
        const message = c.messages.findLast((m) => m.type === "timer.state");
        expect(message?.state).toMatchObject(state);
      }
    });
  await assertState({ paused: "off" });
  ipad.send({ type: "timer.set", sessionId: "deadline", action: "resume" });
  await assertState({ running: true });
  now.mockReturnValue(start + 63_000);
  mac.send({ type: "timer.activity", sessionId: "deadline", kind: "input" });
  await assertState({ running: false, paused: "target", seconds: 60 });
  now.mockReturnValue(start + 100_000);
  const act = (payload: object) =>
    app.fastify.inject({
      method: "POST",
      url: "/api/sessions/deadline/timer",
      headers,
      payload,
    });
  expect((await act({ action: "show" })).json().due.kind).toBe("time");
  const due = { kind: "time", targetMinutes: 1 };
  expect((await act({ action: "extend", minutes: 15, due })).statusCode).toBe(200);
  await assertState({ running: true, seconds: 60, targetMinutes: 16, due: null });
  expect((await act({ action: "extend", minutes: 15, due })).statusCode).toBe(409);
});

it("配对 iPad 能纠错、同步和撤销，仍不能手工编辑或撤销桌面手改", async () => {
  question("typo-ipad");
  const headers = { ...LAN, "x-vesper-token": await pair() };
  const ipad = await inbox(headers);
  const base = "/api/questions/typo-ipad";
  const payload = { field: "stem", baseline: "合成题", start: 1, end: 2, selected: "成" };
  await new SettingsRepo(database.db).set("models.slots", {
    main: { provider: FAUX_PROVIDER, model: "faux-echo" },
  });
  app.models.scriptFaux([
    fauxAssistantMessage(
      JSON.stringify({ field: "stem", fixed: "合称题", reason: "纠正合成字。", changed: true }),
    ),
  ]);
  const fix = await app.fastify.inject({ url: `${base}/ai-fix`, headers, method: "POST", payload });
  expect(fix.statusCode).toBe(200);
  await vi.waitFor(() =>
    expect(ipad.messages).toContainEqual({
      type: "data.changed",
      what: ["bank", "practice", "mistakes"],
    }),
  );
  const undo = () => app.fastify.inject({ url: `${base}/typo`, headers, method: "DELETE" });
  expect((await undo()).statusCode).toBe(200);
  expect((await app.fastify.inject({ url: base, headers })).json().stem).toBe("合成题");
  const manual = { url: `${base}/typo`, method: "POST" as const, payload: { stem: "桌面修正" } };
  expect((await app.fastify.inject({ ...manual, headers })).statusCode).toBe(403);
  expect((await app.fastify.inject({ ...manual, headers: LOCAL })).statusCode).toBe(200);
  expect((await undo()).statusCode).toBe(409);
  ipad.ws.close();
});

it("配对 iPad 可开周测、出口题和起步题，不返回计划原文，重复开始只留一套", async () => {
  const f = app.fastify;
  const headers = { ...LAN, "x-vesper-token": await pair() };
  const get = (url: string) => f.inject({ url, headers });
  const post = (url: string, payload: object = {}) =>
    f.inject({ url, headers, method: "POST", payload });
  const { weekStart } = (await get("/api/weekly")).json<{ weekStart: string }>();
  const date = new Date(`${weekStart}T00:00:00`);
  const mmdd = `${date.getMonth() + 1}/${date.getDate()}`;
  const dir = join(root, "计划", weekStart.slice(0, 7));
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "合成周计划.md"),
    `# 合成周计划（${mmdd}）\n## 本周任务\n### 数学\n- [ ] ${mmdd} 行列式（私密计划原文）`,
  );
  await new SettingsRepo(database.db).set("notes.vaultPath", root);
  for (const id of ["x", "y"]) {
    question(id);
    database.sqlite.prepare("UPDATE questions SET source='习题' WHERE id=?").run(id);
    database.sqlite
      .prepare(
        "INSERT INTO question_points VALUES(?,'数学/线性代数/行列式/行列式的计算与展开','scored',1,'pack')",
      )
      .run(id);
    database.sqlite.prepare("INSERT INTO question_difficulty VALUES(?,2,1,'user',1)").run(id);
  }
  const results = await Promise.all([post("/api/weekly/start"), post("/api/weekly/start")]);
  const id = results[0]?.json().id;
  expect(id).toBeTruthy();
  for (const r of results) expect(r.json()).toEqual({ id });
  const path = `/api/practice/${id}`;
  expect((await get(path)).body).not.toContain("私密计划原文");
  const draft = { answers: { x: { choice: "A", confident: false } } };
  expect(
    (await f.inject({ method: "PUT", url: `${path}/draft`, headers, payload: { draft } }))
      .statusCode,
  ).toBe(200);
  expect((await get(path)).json().draft.answers).toEqual(draft.answers);
  expect((await post(`${path}/submit`, { draft })).statusCode).toBe(200);
  await vi.waitFor(async () => expect((await get(path)).json().status).toBe("submitted"));
  expect((await get(path)).json().result.answers).toEqual(draft.answers);
  expect((await get(path)).json().weekStart).toBe(weekStart);
  const base = `/api/weekly/${weekStart}`;
  expect((await get(`${base}/words`)).json()).toEqual({ words: [], graded: true });
  const report = await get(`${base}/review`);
  expect(report.body).not.toContain("私密计划原文");
  expect(report.body).not.toContain(root);
  expect(report.json().quiz.lucky[0].id).toBe("x");
  expect((await post(`${base}/apply`, { ids: [] })).statusCode).toBe(403);
  expect(
    (
      await f.inject({ method: "POST", url: `${base}/apply`, headers: LOCAL, payload: { ids: [] } })
    ).json(),
  ).toEqual({ applied: [] });
  const logs = await Promise.all(
    [1, 2].map(() => post("/api/study-logs", { subject: "数学", label: "行列式" })),
  );
  expect(logs.map((r) => r.statusCode).sort()).toEqual([200, 400]);
  const log = logs.find((r) => r.statusCode === 200)?.json().id;
  const end = await post(`/api/study-logs/${log}/finish`, { check: true });
  expect(end.json().setId).toBeTruthy();
  const today = (await get("/api/effort/today")).json();
  expect(today.running).toBeNull();
  expect(today.checks[0].id).toBe(end.json().setId);
  expect(
    (await f.inject({ method: "DELETE", url: `/api/study-logs/${log}`, headers })).statusCode,
  ).toBe(200);
  expect((await get("/api/effort/today")).json().checks).toEqual([]);
  expect((await get(`/api/practice/${end.json().setId}`)).json().status).toBe("abandoned");
  expect((await post("/api/kickoff", { text: "行列式" })).json().id).toBeTruthy();
  expect((await get("/api/practice")).json()).toEqual([]);
  expect((await get("/api/effort?from=2026-02-31&to=2027-03-01")).statusCode).toBe(400);
  expect((await get("/api/effort?from=2026-01-01&to=2027-03-01")).statusCode).toBe(200);
  const items = [
    { name: "专业课", minutes: 0 },
    { name: "数学", minutes: 100 },
  ];
  expect(
    (await f.inject({ method: "PUT", headers, url: "/api/effort/items", payload: { items } }))
      .statusCode,
  ).toBe(403);
  const localLog = await f.inject({
    method: "POST",
    headers: LOCAL,
    url: "/api/study-logs",
    payload: { subject: "数学", label: "私密计划原文" },
  });
  const live = await get("/api/effort/today");
  expect(live.json().running.id).toBe(localLog.json().id);
  expect(live.body).not.toContain("私密计划原文");
  const put = (payload: object) =>
    f.inject({ method: "PUT", headers: LOCAL, url: "/api/effort/items", payload });
  expect((await put({ items })).json()).toEqual({ items });
  const blocked = await put({ items: [{ name: "专业课", minutes: 5 }] });
  expect(blocked.statusCode).toBe(400);
  expect(blocked.json().error).toContain("请先停止");
  expect(await new SettingsRepo(database.db).get("study.timeItems")).toEqual(items);
  expect(
    (await get("/api/effort/today")).json().items.map((i: { name: string }) => i.name),
  ).toEqual(["专业课", "数学"]);
});

it("计时项目整组校验、并发写入保护、只允许当前项目开表", async () => {
  const f = app.fastify;
  const put = (items: unknown, expected?: unknown) =>
    f.inject({
      method: "PUT",
      headers: LOCAL,
      url: "/api/effort/items",
      payload: { items, expected },
    });
  const start = (subject: string) =>
    f.inject({
      method: "POST",
      headers: LOCAL,
      url: "/api/study-logs",
      payload: { subject, label: subject },
    });
  const valid = Array.from({ length: 8 }, (_, i) => ({ name: `项目${i}`, minutes: i ? 600 : 0 }));
  expect((await put(valid.map((i) => ({ ...i, name: ` ${i.name} ` })))).json()).toEqual({
    items: valid,
  });
  for (const items of [
    null,
    {},
    [],
    [...valid, { name: "第九项", minutes: 1 }],
    [null],
    [{ name: "  ", minutes: 1 }],
    [{ name: "一二三四五六七八九", minutes: 1 }],
    [
      { name: "甲", minutes: 1 },
      { name: " 甲 ", minutes: 2 },
    ],
    ...[-1, 601, 2.5, "2", null].map((minutes) => [{ name: "甲", minutes }]),
  ]) {
    const r = await put(items);
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBeTruthy();
  }
  expect(await new SettingsRepo(database.db).get("study.timeItems")).toEqual(valid);
  const results = await Promise.all(
    ["政治", "专业课"].map((name) => put([{ name, minutes: 30 }], valid)),
  );
  expect(results.map((r) => r.statusCode).sort()).toEqual([200, 400]);
  const name = results.find((r) => r.statusCode === 200)?.json().items[0].name;
  expect((await start("数学")).statusCode).toBe(400);
  const log = await start(name);
  expect(log.statusCode).toBe(200);
  const end = await f.inject({
    method: "POST",
    headers: LOCAL,
    url: `/api/study-logs/${log.json().id}/finish`,
    payload: { check: true },
  });
  expect(end.json()).toEqual({ setId: null });
  expect(
    (await f.inject({ method: "PUT", headers: LOCAL, url: "/api/effort/targets", payload: {} }))
      .statusCode,
  ).toBe(404);
});

it("本机和配对设备能传纸面记录，限制大小、字段和事件，写满后只留上一份", async () => {
  const headers = { ...LAN, "x-vesper-token": await pair() };
  const body = {
    header: {
      entry: "index-abc.js",
      kind: "paper",
      version: "0.1.17",
      ua: "iPad",
      standalone: true,
      secure: false,
      coalesced: false,
      width: 1024,
      height: 768,
      dpr: 2,
      tool: "fine",
    },
    counts: { stylus: 1, down: 1, accepted: 1, ended: 1, resumed: 0 },
    events: [
      [10, "touchstart", 1, 0],
      [11, "pointerdown", 3, 0, 1],
      [12, "accept", 3],
      [30, "end-lost", 3, 5],
    ],
  };
  const post = (payload: object, auth: Record<string, string> = headers) =>
    app.fastify.inject({ method: "POST", url: "/api/paper/trace", headers: auth, payload });
  expect((await post(body, { ...LAN, "x-vesper-lan": "1" })).statusCode).toBe(401);

  expect((await post({ ...body, x: 1 })).statusCode).toBe(400);
  expect((await post({ ...body, events: [[0, "pointermove", 3, 100, 200]] })).statusCode).toBe(400);
  expect((await post({ ...body, events: Array(401).fill([0, "missing"]) })).statusCode).toBe(400);
  expect(
    (await post({ ...body, header: { ...body.header, ua: "a".repeat(65536) } })).statusCode,
  ).toBe(413);
  const dir = join(root, "logs"),
    file = join(dir, "paper-trace.jsonl");
  expect((await post(body)).statusCode).toBe(200);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
    ...body,
    at: expect.any(Number),
    version: expect.any(String),
    source: "ipad",
  });
  expect((await post({ ...body, header: { ...body.header, kind: "pad" } }, LOCAL)).statusCode).toBe(
    200,
  );
  const download = await app.fastify.inject({ url: "/api/diagnostics/export", headers: LOCAL });
  expect(download.json().paper).toMatchObject([
    { source: "ipad", header: { version: "0.1.17" } },
    { source: "web", header: { kind: "pad" } },
  ]);
  const full = "x".repeat(1024 * 1024);
  writeFileSync(file, full);
  writeFileSync(`${file}.1`, "旧");
  await Promise.all([post(body), post(body)]);
  expect(readFileSync(`${file}.1`, "utf8")).toBe(full);
  expect(readFileSync(file, "utf8").trim().split("\n")).toHaveLength(2);
  expect(
    readdirSync(dir)
      .filter((name) => name.startsWith("paper-trace"))
      .sort(),
  ).toEqual(["paper-trace.jsonl", "paper-trace.jsonl.1"]);
  rmSync(dir, { recursive: true });
  writeFileSync(dir, "无法建目录");
  expect((await post(body)).statusCode).toBe(200);
});

it("诊断导出仅限本机，空记录也有环境信息，局域网上报不带设备名称、查询串和真实编号", async () => {
  const url = "/api/diagnostics/export";
  const download = () => app.fastify.inject({ url, headers: LOCAL });
  const empty = await download();
  expect(empty.statusCode).toBe(200);
  expect(decodeURIComponent(empty.headers["content-disposition"] as string)).toMatch(
    /夕星诊断-\d{8}-\d{4}\.json/,
  );
  expect(empty.json()).toMatchObject({
    paper: [],
    app: [],
    skipped: 0,
    pairedIpads: 0,
    platform: process.platform,
    node: process.versions.node,
    migration: expect.any(String),
  });
  const headers = { ...LAN, "x-vesper-token": await pair() };
  expect((await app.fastify.inject({ url, headers })).statusCode).toBe(403);
  expect((await app.fastify.inject({ url, headers: { host: LOCAL.host } })).statusCode).toBe(401);
  const payload = {
    version: "0.1.10",
    route: "/session/privateId?token=secret",
    name: "TypeError",
    message: "broken Bearer private",
    stack: ["init@https://192.168.1.1/assets/main.js:42:5"],
  };
  for (const h of [headers, LOCAL]) {
    expect(
      (
        await app.fastify.inject({
          url: "/api/diagnostics/error",
          method: "POST",
          headers: h,
          payload,
        })
      ).statusCode,
    ).toBe(200);
  }
  const out = await download();
  expect(out.json()).toMatchObject({
    pairedIpads: 1,
    app: [
      {
        source: "ipad",
        clientVersion: "0.1.10",
        route: "/session/{-$id}",
        name: "TypeError",
        stack: ["main.js:42:5"],
      },
      { source: "web", clientVersion: "0.1.10" },
    ],
  });
  expect(out.body).not.toMatch(/private|secret|Bearer|192\.168|x-vesper|Mozilla/);
});

it("接口异常和主动返回的 5xx 只记模板，模型错误不记请求或回复", async () => {
  const f = app.fastify;
  f.get("/api/failure/:id", async () => {
    throw new TypeError("fault at /Users/alice/project/test.js");
  });
  f.get("/api/manual/:id", async (_req, reply) => reply.code(503).send({ error: "私有内容" }));
  f.get("/api/models/failure/:id", async () => {
    throw new Error("私有内容");
  });
  for (const name of ["failure", "manual", "models/failure"]) {
    const r = await f.inject({ url: `/api/${name}/privateId?query=secret`, headers: LOCAL });
    expect(r.statusCode).toBeGreaterThanOrEqual(500);
  }
  const out = await f.inject({ url: "/api/diagnostics/export", headers: LOCAL });
  expect(out.json().app).toMatchObject([
    { source: "server", name: "TypeError", route: "/api/failure/:id", status: 500 },
    { status: 503, message: "HTTP 503", route: "/api/manual/:id" },
    { name: "ModelError", message: "HTTP 500", stack: [], status: 500 },
  ]);
  expect(out.body).not.toMatch(/privateId|secret|私有内容|alice|project/);
});
