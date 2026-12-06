import { homedir } from "node:os";
import path from "node:path";

/** 桌面应用的配置目录。单独导出这个 Node 入口，网页端的 core 入口无需加载它。 */
export function appDataPath(platform = process.platform, home = homedir(), env = process.env) {
  const paths = platform === "win32" ? path.win32 : path.posix;
  return platform === "win32"
    ? env.APPDATA || paths.join(home, "AppData", "Roaming")
    : platform === "darwin"
      ? paths.join(home, "Library", "Application Support")
      : env.XDG_CONFIG_HOME || paths.join(home, ".config");
}

export function systemPaths(platform = process.platform, home = homedir(), env = process.env) {
  const paths = platform === "win32" ? path.win32 : path.posix;
  const appData = appDataPath(platform, home, env);
  return {
    obsidianConfig: paths.join(appData, "obsidian", "obsidian.json"),
    learnHarnessData: paths.join(appData, "LearnHarness", "data"),
  };
}

export function learnHarnessPluginData(root: string, paths = path) {
  return paths.join(root, "plugins", "kaoyan", "data");
}

export function isWindowsPathName(name: string): boolean {
  const stem = name.split(".")[0]?.trimEnd() ?? "";
  return (
    !!name &&
    !/[<>:"/\\|?*]|[ .]$/.test(name) &&
    !Array.from(name).some((char) => char.charCodeAt(0) < 32) &&
    !/^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])$/i.test(stem)
  );
}

/** Vesper 用 / 保存相对资源路径。这里只检查文件系统路径的语法和范围。 */
export function resolveLocalChild(root: string, rel: string, paths = path): string | null {
  if (!rel || rel.includes("\0") || paths.isAbsolute(rel)) return null;
  if (paths === path.win32) {
    for (const part of rel.split(/[\\/]/)) {
      if (!part || part === "." || part === "..") continue;
      if (!isWindowsPathName(part)) return null;
    }
  }
  const full = paths.resolve(root, rel);
  const relative = paths.relative(root, full);
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(`..${paths.sep}`) ||
    paths.isAbsolute(relative)
  )
    return null;
  return full;
}

export function expandHomePath(input: string, home = homedir(), paths = path) {
  if (input === "~") return home;
  return input.startsWith("~/") || (paths === path.win32 && input.startsWith("~\\"))
    ? paths.join(home, input.slice(2))
    : input;
}
