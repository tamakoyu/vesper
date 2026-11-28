import type { SettingsRepo } from "@vesper/db";
import type { FastifyInstance } from "fastify";

const DEFAULT_REPOSITORY = "tamakoyu/vesper";
const DAY = 24 * 60 * 60 * 1000;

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

// Git 标签可带 v 前缀。比较正式版时，构建元数据不参与排序。
function semver(tag: unknown) {
  if (typeof tag !== "string") return null;
  const parts =
    /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(
      tag,
    );
  if (!parts || parts[4]?.split(".").some((part) => /^0\d+$/.test(part))) return null;
  return {
    text: parts.slice(1, 4).join("."),
    numbers: parts.slice(1, 4).map(BigInt),
    prerelease: !!parts[4],
  };
}

// 左侧始终是正式版，右侧也可以是当前安装的测试版。
function newer(a: ReturnType<typeof semver>, b: ReturnType<typeof semver>) {
  if (!a || a.prerelease) return false;
  if (!b) return true;
  for (const [index, part] of a.numbers.entries()) {
    const other = b.numbers[index];
    if (other !== undefined && part !== other) return part > other;
  }
  return b.prerelease;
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

export function releaseRoutes(app: FastifyInstance, settings: SettingsRepo, opts?: ReleaseOptions) {
  const repo = (opts?.repo ?? DEFAULT_REPOSITORY).trim().toLowerCase();
  const enabled = opts && /^[a-z\d][a-z\d-]*\/[a-z\d_.-]+$/i.test(repo) && !/\/\.\.?$/.test(repo);
  const current = semver(opts?.current);
  // v2：缓存里带上安装包信息，旧缓存（只有版本号）作废重查
  const cacheKey = `release.check.v2.${repo}`;
  const suffix = assetSuffix(opts?.platform ?? process.platform, opts?.arch ?? process.arch);
  const now = opts?.now ?? Date.now;
  const shutdown = new AbortController();
  let pending: Promise<ReleaseNotice | null> | undefined;

  async function refresh() {
    if (!enabled || !current) return null;
    const cache = await settings.get<ReleaseCache>(cacheKey);
    const checkedAt = now();
    if (cache && checkedAt - cache.checkedAt < DAY) return cache.latest;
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
      if (!response.ok) return latest;
      const releases: unknown = await response.json();
      if (!Array.isArray(releases)) return latest;
      let highest: ReturnType<typeof semver> = null;
      let notice: ReleaseNotice | null = null;
      for (const release of releases as unknown[]) {
        if (!release || typeof release !== "object") continue;
        const { draft, prerelease, tag_name: tag, assets } = release as Record<string, unknown>;
        if (draft || prerelease || typeof tag !== "string") continue;
        const version = semver(tag);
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
    } catch {
      // 网络、超时或格式有误时保留上次成功查询的结果。
    }
    return latest;
  }

  function check() {
    pending ??= refresh().finally(() => {
      pending = undefined;
    });
    return pending;
  }

  if (enabled) {
    app.addHook("onListen", async () => {
      void check().catch(() => {});
    });
    app.addHook("preClose", async () => {
      shutdown.abort();
      await pending?.catch(() => {});
    });
  }

  app.get("/api/release", async () => {
    try {
      const latest = await check();
      return newer(semver(latest?.version), current) ? latest : null;
    } catch {
      return null;
    }
  });
}
