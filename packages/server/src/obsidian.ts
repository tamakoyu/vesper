import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { systemPaths } from "@vesper/core/platform-paths";

/** 读 Obsidian 自己记录的仓库，只建议仍存在的目录，先列正在使用的。 */
export async function detectObsidianVaults(
  configFile = systemPaths().obsidianConfig,
  paths = path,
  isDirectory: (folder: string) => boolean | Promise<boolean> = async (folder) =>
    (await stat(folder)).isDirectory(),
): Promise<string[]> {
  let config: { vaults?: Record<string, { path?: unknown; open?: unknown; ts?: unknown }> } | null;
  try {
    config = JSON.parse((await readFile(configFile, "utf8")).replace(/^\uFEFF/, ""));
  } catch {
    return [];
  }
  const candidates = Object.values(config?.vaults ?? {}).filter(
    (vault) => typeof vault?.path === "string",
  );
  const time = (ts: unknown) => (typeof ts === "number" ? ts : 0);
  candidates.sort(
    (a, b) => Number(b.open === true) - Number(a.open === true) || time(b.ts) - time(a.ts),
  );
  const seen = new Set<string>();
  const found: string[] = [];
  for (const vault of candidates) {
    const folder = vault.path;
    if (typeof folder !== "string" || !paths.isAbsolute(folder)) continue;
    // Windows 的「\目录」依赖当前盘符，Obsidian 配置应有盘符或 UNC 共享名。
    if (paths === path.win32 && paths.parse(folder).root.length === 1) continue;
    const normalized = paths.resolve(folder);
    const key = paths === path.win32 ? normalized.toLowerCase() : normalized;
    if (seen.has(key)) continue;
    try {
      if (!(await isDirectory(normalized))) continue;
      found.push(normalized);
      seen.add(key);
    } catch {
      // 单个仓库暂时不可访问时，其他仓库仍能被选中。
    }
  }
  return found;
}
