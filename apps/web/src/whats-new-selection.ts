import { compareVersions, parseVersion } from "@vesper/server/release-version";
import type { WhatsNewRelease } from "./whats-new.ts";

/**
 * 更新介绍是 0.1.6 才有的：没有已读记录又走完了向导的老用户，升级前一定在 0.1.5 或更早，
 * 按 0.1.5 算，0.1.6 起的每个版本都列出来，跨几个版本升级也不漏。
 */
const BEFORE_WHATS_NEW = "0.1.5";

export function unseenReleases(
  releases: readonly WhatsNewRelease[],
  currentVersion: string,
  seenVersion: string | null,
) {
  const current = parseVersion(currentVersion);
  if (!current) return [];
  const seen = parseVersion(seenVersion) ?? parseVersion(BEFORE_WHATS_NEW);
  if (!seen || compareVersions(seen, current) >= 0) return [];

  // 已读版本之后、当前版本及以前的每个版本都列出来，新版在上
  return releases.filter((release) => {
    const version = parseVersion(release.version);
    if (!version || !release.items.length) return false;
    return compareVersions(version, current) <= 0 && compareVersions(version, seen) > 0;
  });
}
