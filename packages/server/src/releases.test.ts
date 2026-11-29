import { migrate, openDatabase, SettingsRepo } from "@vesper/db";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { releaseRoutes } from "./releases.ts";

const current = "0.1.0";
const day = 86_400_000;
const stable = (tag_name: string) => ({ tag_name, draft: false, prerelease: false });
let db: ReturnType<typeof openDatabase>;
let app: ReturnType<typeof Fastify> | undefined;
let now: number;

function start(fetcher?: typeof fetch, installed = current) {
  app = Fastify();
  releaseRoutes(
    app,
    new SettingsRepo(db.db),
    fetcher ? { current: installed, repo: "test/vesper", fetcher, now: () => now } : undefined,
  );
  return app;
}

const get = async () => (await app?.inject("/api/release"))?.json();

beforeEach(() => {
  db = openDatabase(":memory:");
  migrate(db.sqlite);
  now = 100 * day;
});

afterEach(async () => {
  await app?.close();
  app = undefined;
  db.close();
  vi.unstubAllGlobals();
});

describe("新版本提示", () => {
  it("按 SemVer 找最新正式版，忽略草稿、预发行和非法标签", async () => {
    const fetcher = vi.fn(async () =>
      Response.json([
        stable("v0.2.0"),
        stable("v0.10.0+build.7"),
        stable("v3.0.0-rc.1"),
        stable("v03.0.0"),
        { ...stable("v2.0.0"), prerelease: true },
        { ...stable("v1.0.0"), draft: true },
      ]),
    );
    start(fetcher);
    expect(await get()).toEqual({
      version: "0.10.0",
      url: "https://github.com/test/vesper/releases/tag/v0.10.0%2Bbuild.7",
    });
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(
      "https://api.github.com/repos/test/vesper/releases?per_page=100",
      expect.anything(),
    );
  });

  it.each([
    ["同版本", "v0.1.0+build.2"],
    ["更低版本", "v0.0.99"],
    ["预发行", "v0.2.0-rc.1"],
  ])("%s不提示", async (_label, tag) => {
    start(async () => Response.json([stable(tag)]));
    expect(await get()).toBeNull();
  });

  it("正式版高于相同数字的测试包", async () => {
    start(async () => Response.json([stable("v0.1.0")]), "0.1.0-rc.1");
    expect(await get()).toMatchObject({ version: "0.1.0" });
  });

  it("打开应用时不管 24 小时间隔都查一次；查到新版本后界面轮询直接拿到", async () => {
    let tags = ["v0.1.0"];
    const fetcher = vi.fn(async () => Response.json(tags.map(stable)));
    start(fetcher);
    expect(await get()).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
    await app?.close();
    // 一小时后重新打开应用：间隔没到 24 小时，也照样去查
    tags = ["v0.2.0"];
    now += 60 * 60_000;
    start(fetcher);
    await app?.listen({ port: 0, host: "127.0.0.1" });
    expect(await get()).toMatchObject({ version: "0.2.0" });
    expect(fetcher).toHaveBeenCalledTimes(2);
    // 界面每 15 分钟的轮询还是按 24 小时间隔，不额外请求
    now += 15 * 60_000;
    expect(await get()).toMatchObject({ version: "0.2.0" });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("Mac 上关窗后从 Dock 点开（服务没重启）：窗口第一次取带 fresh=1，也照样查", async () => {
    let tags = ["v0.1.0"];
    const fetcher = vi.fn(async () => Response.json(tags.map(stable)));
    start(fetcher);
    expect(await get()).toBeNull();
    tags = ["v0.2.0"];
    now += 60 * 60_000;
    expect(await get()).toBeNull(); // 平时轮询：24 小时内不查
    expect((await app?.inject("/api/release?fresh=1"))?.json()).toMatchObject({ version: "0.2.0" });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("打开应用时查不到（断网）静默，不弹错", async () => {
    const fetcher = vi.fn(async () => {
      throw new Error("网络失败");
    });
    start(fetcher);
    await app?.listen({ port: 0, host: "127.0.0.1" });
    expect(await get()).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("网络失败静默，界面轮询在 24 小时内不重复查询", async () => {
    const fetcher = vi.fn(async () => {
      throw new Error("网络失败");
    });
    start(fetcher);
    expect(await Promise.all([get(), get()])).toEqual([null, null]);
    await app?.close();
    start(fetcher);
    now += day - 1;
    expect(await get()).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
    now++;
    expect(await get()).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("按平台和架构挑安装包，只认本仓库的下载地址，带上 SHA-256", async () => {
    const sha = "a".repeat(64);
    const asset = (name: string, extra: object = {}) => ({
      name,
      size: 1024,
      browser_download_url: `https://github.com/test/vesper/releases/download/v0.2.0/${name}`,
      ...extra,
    });
    const release = {
      ...stable("v0.2.0"),
      assets: [
        asset("Vesper-0.2.0-mac-x64.dmg", { digest: `sha256:${sha}` }),
        asset("Vesper-0.2.0-mac-arm64.dmg", { digest: `sha256:${sha.toUpperCase()}` }),
        asset("Vesper-0.2.0-win-x64.exe", {
          browser_download_url: "https://evil.example/Vesper-0.2.0-win-x64.exe",
        }),
      ],
    };
    const fetcher = vi.fn(async () => Response.json([release]));
    const pick = async (platform: NodeJS.Platform, arch: string) => {
      app = Fastify();
      releaseRoutes(app, new SettingsRepo(db.db), {
        current,
        repo: "test/vesper",
        fetcher,
        now: () => now,
        platform,
        arch,
      });
      const notice = await get();
      await app.close();
      now += day;
      return notice?.asset;
    };
    expect(await pick("darwin", "arm64")).toEqual({
      name: "Vesper-0.2.0-mac-arm64.dmg",
      url: "https://github.com/test/vesper/releases/download/v0.2.0/Vesper-0.2.0-mac-arm64.dmg",
      size: 1024,
      sha256: sha,
    });
    expect((await pick("darwin", "x64"))?.name).toBe("Vesper-0.2.0-mac-x64.dmg");
    expect(await pick("win32", "x64")).toBeUndefined();
    expect(await pick("linux", "x64")).toBeUndefined();
  });

  it("手动检查不受 24 小时限制，查不到时报错", async () => {
    let tag = "v0.2.0";
    let fail = false;
    const fetcher = vi.fn(async () =>
      fail
        ? new Response("", {
            status: 403,
            headers: {
              "x-ratelimit-remaining": "0",
              "x-ratelimit-reset": String(now / 1000 + 600),
            },
          })
        : Response.json([stable(tag)]),
    );
    const server = start(fetcher);
    expect(await get()).toMatchObject({ version: "0.2.0" });
    tag = "v0.3.0";
    expect(await get()).toMatchObject({ version: "0.2.0" });
    const checked = await server.inject({ method: "POST", url: "/api/release/check" });
    expect(checked.json()).toMatchObject({ current, latest: { version: "0.3.0" } });
    expect(await get()).toMatchObject({ version: "0.3.0" });
    fail = true;
    const failed = await server.inject({ method: "POST", url: "/api/release/check" });
    expect(failed.statusCode).toBe(502);
    expect(failed.json()).toEqual({ error: "GitHub 查询次数到上限，约 10 分钟后再试" });
    expect((await server.inject("/api/release/current")).json()).toEqual({ current });
  });

  it("开发和测试未启用查询时不调用 fetch", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    start();
    expect(await get()).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe("更新介绍已读版本", () => {
  it("开发模式提供当前版本、持久保存已读版本，且不查询 GitHub", async () => {
    const fetcher = vi.fn();
    const settings = new SettingsRepo(db.db);
    app = Fastify();
    releaseRoutes(app, settings, { current: "0.1.6", fetcher }, false);
    expect((await app.inject("/api/release/current")).json()).toEqual({ current: "0.1.6" });
    expect((await app.inject("/api/release/seen")).json()).toEqual({ seenVersion: null });
    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/api/release/seen",
          payload: { version: "0.1.6" },
        })
      ).json(),
    ).toEqual({ seenVersion: "0.1.6" });
    expect(await settings.get("release.seenVersion")).toBe("0.1.6");
    expect(await get()).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("拒绝写入与当前版本不符的记录，回退时保留更高的已读版本", async () => {
    const settings = new SettingsRepo(db.db);
    await settings.set("release.seenVersion", "0.1.10");
    const server = start(vi.fn(), "0.1.6");
    const mark = (version: string) =>
      server.inject({ method: "PUT", url: "/api/release/seen", payload: { version } });
    expect((await mark("0.1.7")).statusCode).toBe(409);
    expect((await mark("0.1.6")).json()).toEqual({ seenVersion: "0.1.10" });
    expect((await server.inject("/api/release/seen")).json()).toEqual({ seenVersion: "0.1.10" });
  });
});
