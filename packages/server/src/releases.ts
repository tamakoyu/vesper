import type { SettingsRepo } from "@vesper/db";
import type { FastifyInstance } from "fastify";
import { compareVersions, parseVersion } from "./release-version.ts";

const DEFAULT_REPOSITORY = "tamakoyu/vesper";
const DAY = 24 * 60 * 60 * 1000;
const SEEN_VERSION_KEY = "release.seenVersion";

/** 这台电脑能用的安装包：Mac 用对应架构的 DMG，Windows 用 x64 的 NSIS 安装程序。 */
export interface ReleaseAsset {
  name: string;
  url: string;
  size: number;
  /** GitHub 给的 SHA-256（十六进制）；老的发布没有这一项 */
  sha256?: string;
}

export interface ReleaseNotice {
  version: string;
  url: string;
  asset?: ReleaseAsset;
}

interface ReleaseOptions {
  current: string;
  repo?: string;
  fetcher?: typeof fetch;
  now?: () => number;
  platform?: NodeJS.Platform;
  arch?: string;
}

interface ReleaseCache {
  checkedAt: number;
  latest: ReleaseNotice | null;
}

// 左侧始终是正式版，右侧也可以是当前安装的测试版。
function newer(a: ReturnType<typeof parseVersion>, b: ReturnType<typeof parseVersion>) {
  return !!a && !a.prerelease.length && (!b || compareVersions(a, b) > 0);
}

function assetSuffix(platform: NodeJS.Platform, arch: string) {
  if (platform === "darwin") return arch === "arm64" ? "-mac-arm64.dmg" : "-mac-x64.dmg";
  if (platform === "win32") return "-win-x64.exe";
  return null;
}

function pickAsset(assets: unknown, repo: string, suffix: string | null): ReleaseAsset | undefined {
  if (!suffix || !Array.isArray(assets)) return undefined;
  const prefix = `https://github.com/${repo}/releases/download/`;
  for (const asset of assets as unknown[]) {
    if (!asset || typeof asset !== "object") continue;
    const { name, browser_download_url: url, size, digest } = asset as Record<string, unknown>;
    if (typeof name !== "string" || !name.endsWith(suffix)) continue;
    if (typeof url !== "string" || !url.toLowerCase().startsWith(prefix)) continue;
    if (typeof size !== "number" || !(size > 0)) continue;
    const sha256 =
      typeof digest === "string" && /^sha256:[0-9a-f]{64}$/i.test(digest)
        ? digest.slice(7).toLowerCase()
        : undefined;
    return { name, url, size, ...(sha256 ? { sha256 } : {}) };
  }
  return undefined;
}

class CheckError extends Error {}

/** 不登录的 GitHub 接口每个 IP 每小时 60 次，用完返回 403 / 429 */
function failure(response: Response, nowMs: number) {
  const reset = Number(response.headers.get("x-ratelimit-reset"));
  if (
    (response.status === 403 || response.status === 429) &&
    response.headers.get("x-ratelimit-remaining") === "0"
  ) {
    const minutes = reset > 0 ? Math.max(1, Math.ceil((reset * 1000 - nowMs) / 60_000)) : 0;
    return `GitHub 查询次数到上限，${minutes ? `约 ${minutes} 分钟后` : "稍后"}再试`;
  }
  return `GitHub 返回错误（HTTP ${response.status}），请稍后再试`;
}

export function releaseRoutes(
  app: FastifyInstance,
  settings: SettingsRepo,
  opts?: ReleaseOptions,
  checkGitHub = true,
) {
  const repo = (opts?.repo ?? DEFAULT_REPOSITORY).trim().toLowerCase();
  const current = parseVersion(opts?.current);
  const enabled =
    checkGitHub &&
    current &&
    /^[a-z\d][a-z\d-]*\/[a-z\d_.-]+$/i.test(repo) &&
    !/\/\.\.?$/.test(repo);
  // v2：缓存里带上安装包信息，旧缓存（只有版本号）作废重查
  const cacheKey = `release.check.v2.${repo}`;
  const suffix = assetSuffix(opts?.platform ?? process.platform, opts?.arch ?? process.arch);
  const now = opts?.now ?? Date.now;
  const shutdown = new AbortController();
  let pending: Promise<ReleaseNotice | null> | undefined;

  // force：设置里「检查更新」，不管 24 小时间隔，查不到要报错
  // fresh：打开应用时，不管 24 小时间隔，查不到静默（界面平时的轮询仍按 24 小时一次）
  async function refresh(force = false, fresh = force) {
    if (!enabled || !current) return null;
    const cache = await settings.get<ReleaseCache>(cacheKey);
    const checkedAt = now();
    if (!fresh && cache && checkedAt - cache.checkedAt < DAY) return cache.latest;
    let latest = cache?.latest ?? null;
    // 先记本次尝试，网络失败或退出后也遵守 24 小时的间隔。
    await settings.set(cacheKey, { checkedAt, latest });
    try {
      const response = await (opts?.fetcher ?? fetch)(
        `https://api.github.com/repos/${repo}/releases?per_page=100`,
        {
          headers: { accept: "application/vnd.github+json" },
          signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(8_000)]),
        },
      );
      if (!response.ok) {
        if (force) throw new CheckError(failure(response, now()));
        return latest;
      }
      const releases: unknown = await response.json();
      if (!Array.isArray(releases)) return latest;
      let highest: ReturnType<typeof parseVersion> = null;
      let notice: ReleaseNotice | null = null;
      for (const release of releases as unknown[]) {
        if (!release || typeof release !== "object") continue;
        const { draft, prerelease, tag_name: tag, assets } = release as Record<string, unknown>;
        if (draft || prerelease || typeof tag !== "string") continue;
        const version = parseVersion(tag);
        if (!version || !newer(version, highest)) continue;
        highest = version;
        const asset = pickAsset(assets, repo, suffix);
        notice = {
          version: version.text,
          url: `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}`,
          ...(asset ? { asset } : {}),
        };
      }
      latest = notice;
      await settings.set(cacheKey, { checkedAt, latest });
    } catch (error) {
      // 网络、超时或格式有误时保留上次成功查询的结果。
      if (force) throw error instanceof CheckError ? error : new Error("连不上 GitHub，请稍后再试");
    }
    return latest;
  }

  function check(fresh = false) {
    pending ??= refresh(false, fresh).finally(() => {
      pending = undefined;
    });
    return pending;
  }

  if (enabled) {
    // 每次打开应用都查一次（本地服务随应用启动）
    app.addHook("onListen", async () => {
      void check(true).catch(() => {});
    });
    app.addHook("preClose", async () => {
      shutdown.abort();
      await pending?.catch(() => {});
    });
  }

  app.get("/api/release/current", async () => ({
    current: current?.text ?? null,
  }));
  const readSeen = async () => parseVersion(await settings.get(SEEN_VERSION_KEY));

  async function markCurrentSeen() {
    const seen = await readSeen();
    if (!current || (seen && compareVersions(seen, current) >= 0)) return seen?.text ?? null;
    await settings.set(SEEN_VERSION_KEY, current.text);
    return current.text;
  }

  app.get("/api/release/seen", async () => ({ seenVersion: (await readSeen())?.text ?? null }));
  app.put<{ Body: { version?: string } }>("/api/release/seen", async (req, reply) => {
    const version = parseVersion(req.body?.version);
    if (!current || !version || compareVersions(version, current) !== 0)
      return reply.code(409).send({ error: "当前版本已变化，请重新打开夕星" });
    return { seenVersion: await markCurrentSeen() };
  });

  app.post("/api/release/check", async (_req, reply) => {
    if (!enabled || !current) return reply.code(400).send({ error: "开发版不检查更新" });
    await pending?.catch(() => {});
    try {
      const latest = await refresh(true);
      return {
        current: current.text,
        latest: newer(parseVersion(latest?.version), current) ? latest : null,
      };
    } catch (error) {
      return reply.code(502).send({ error: (error as Error).message });
    }
  });
  // ?fresh=1：窗口刚打开（Mac 上关窗后从 Dock 点开，本地服务没重启），不管间隔查一次
  app.get<{ Querystring: { fresh?: string } }>("/api/release", async (req) => {
    try {
      const latest = await check(req.query.fresh === "1");
      return newer(parseVersion(latest?.version), current) ? latest : null;
    } catch {
      return null;
    }
  });
  return markCurrentSeen;
}
