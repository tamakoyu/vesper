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

  it("网络失败静默，重启后也不在 24 小时内重复查询", async () => {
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

  it("记住关闭的版本，更新的版本仍提示", async () => {
    let tag = "v0.2.0";
    const fetcher = vi.fn(async () => Response.json([stable(tag)]));
    const server = start(fetcher);
    expect(await get()).toMatchObject({ version: "0.2.0" });
    const response = await server.inject({
      method: "PUT",
      url: "/api/release/dismiss",
      payload: { version: "0.2.0" },
    });
    expect(response.statusCode).toBe(200);
    await server.close();
    start(fetcher);
    expect(await get()).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
    now += day;
    tag = "v0.3.0";
    expect(await get()).toMatchObject({ version: "0.3.0" });
  });

  it("开发和测试未启用查询时不调用 fetch", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    start();
    expect(await get()).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });
});
