import type { SettingsRepo } from "@vesper/db";
import type { FastifyInstance } from "fastify";

const DEFAULT_REPOSITORY = "tamakoyu/vesper";
const DAY = 24 * 60 * 60 * 1000;

export interface ReleaseNotice {
  version: string;
  url: string;
}

interface ReleaseOptions {
  current: string;
  repo?: string;
  fetcher?: typeof fetch;
  now?: () => number;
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

export function releaseRoutes(app: FastifyInstance, settings: SettingsRepo, opts?: ReleaseOptions) {
  const repo = (opts?.repo ?? DEFAULT_REPOSITORY).trim().toLowerCase();
  const enabled = opts && /^[a-z\d][a-z\d-]*\/[a-z\d_.-]+$/i.test(repo) && !/\/\.\.?$/.test(repo);
  const current = semver(opts?.current);
  const cacheKey = `release.check.${repo}`;
  const dismissKey = `release.dismissed.${repo}`;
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
        const { draft, prerelease, tag_name: tag } = release as Record<string, unknown>;
        if (draft || prerelease || typeof tag !== "string") continue;
        const version = semver(tag);
        if (!version || !newer(version, highest)) continue;
        highest = version;
        notice = {
          version: version.text,
          url: `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}`,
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
      const dismissed = await settings.get<string>(dismissKey);
      const version = semver(latest?.version);
      return newer(version, current) && newer(version, semver(dismissed)) ? latest : null;
    } catch {
      return null;
    }
  });
  app.put<{ Body: { version?: string } }>("/api/release/dismiss", async (req, reply) => {
    const version = semver(req.body?.version);
    if (!enabled || !version || version.prerelease)
      return reply.code(400).send({ error: "未知的发行版本" });
    const dismissed = semver(await settings.get<string>(dismissKey));
    if (newer(version, dismissed)) await settings.set(dismissKey, version.text);
    return { ok: true };
  });
}
