import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Database, migrate, openDatabase, SettingsRepo } from "@vesper/db";
import { MemorySecretStore } from "@vesper/models";
import QRCode from "qrcode";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type App, createApp } from "./app.ts";

const PORT = 43123;
const IP = "192.168.1.20";
const LOCAL = { host: "127.0.0.1:4321", "x-vesper-token": "desktop-token" };
const LAN = { host: `${IP}:${PORT}`, "x-test-listener": "lan" };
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
    webRoot,
    token: LOCAL["x-vesper-token"],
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
    headers: { ...LAN, "user-agent": "Mozilla/5.0 (iPad)" },
    payload: { code },
  });
}

async function pair(rotate = false) {
  const response = await exchange(await issue(rotate));
  expect(response.statusCode).toBe(200);
  return response.json<{ token: string }>().token;
}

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
      headers: LAN,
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
      "/api/mistakes",
      "/api/specialty?subject=数学",
      "/api/english",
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
      ["GET", "/api/sessions"],
      ["GET", "/api/momo"],
      ["GET", "/api/bank/pack"],
      ["POST", "/api/bank/pack/import"],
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

  it("拒绝未配对升级和 chat 消息，只给设备推送允许的通知", async () => {
    const f = app.fastify;
    const token = await pair();
    await expect(f.injectWS("/api/ws", { headers: LAN })).rejects.toThrow("401");
    const ws = await f.injectWS(`/api/ws?token=${token}`, { headers: LAN });
    const messages: unknown[] = [];
    ws.on("message", (raw) => messages.push(JSON.parse(String(raw))));
    app.hub.broadcast({ type: "sessions.changed" });
    app.hub.broadcast({ type: "models.changed" });
    app.hub.broadcast({ type: "login.event", event: { type: "need_code", message: "仅本机" } });
    app.hub.broadcast({ type: "data.changed", what: ["usage", "practice"] });
    app.hub.broadcast({ type: "practice.done", setId: "fixture" });
    await vi.waitFor(() =>
      expect(messages).toEqual([
        { type: "data.changed", what: ["practice"] },
        { type: "practice.done", setId: "fixture" },
      ]),
    );
    const closed = once(ws, "close");
    ws.send(
      JSON.stringify({ type: "chat.send", requestId: "fixture", text: "配对设备不可以发会话" }),
    );
    expect((await closed)[0]).toBe(1003);
    expect(database.sqlite.prepare("SELECT id FROM sessions").all()).toEqual([]);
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
