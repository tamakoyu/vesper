import { compareVersions, parseVersion } from "@vesper/server/release-version";
import type { WhatsNewRelease } from "./whats-new.ts";

export function unseenReleases(
  releases: readonly WhatsNewRelease[],
  currentVersion: string,
  seenVersion: string | null,
) {
  const current = parseVersion(currentVersion);
  if (!current) return [];
  const seen = parseVersion(seenVersion);
  if (seen && compareVersions(seen, current) >= 0) return [];

  return releases.filter((release) => {
    const version = parseVersion(release.version);
    if (!version || !release.items.length) return false;
    const toCurrent = compareVersions(version, current);
    // 已完成向导且没有已读记录的老用户，只看当前版本。
    return seen ? toCurrent <= 0 && compareVersions(version, seen) > 0 : toCurrent === 0;
  });
}
