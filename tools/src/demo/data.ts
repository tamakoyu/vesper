import {
  copyFileSync,
  cpSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expandHomePath } from "@vesper/core/platform-paths";
import { migrate, openDatabase, SettingsRepo } from "@vesper/db";
import { FAUX_PROVIDER, type SlotConfig } from "@vesper/models";
import { hasExistingStudyData, ONBOARDING_KEY } from "@vesper/server";
import { seedKnownReview } from "./study.ts";

const DB_FILE = "vesper.db";
const VAULT_SETTING = "notes.vaultPath";
const databaseFiles = [DB_FILE, `${DB_FILE}-wal`, `${DB_FILE}-journal`];

interface DemoDataOptions {
  realDir: string;
  tempRoot: string;
  protectedVaults?: string[];
  realCopy?: boolean;
  vaultCopy?: string;
  data?: string;
  faux?: boolean;
  knownReview?: boolean;
}

/** 新路径也要解析其已有的父目录，避免从符号链接写到正式目录。 */
function canonicalPath(path: string): string {
  const full = resolve(expandHomePath(path));
  try {
    return realpathSync.native(full);
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code !== "ENOENT" ||
      lstatSync(full, { throwIfNoEntry: false })
    )
      throw error;
    return join(canonicalPath(dirname(full)), basename(full));
  }
}

function isWithin(root: string, path: string): boolean {
  // macOS 默认的 APFS 和 Windows 默认的 NTFS 都不区分路径大小写。
  if (process.platform === "darwin") {
    root = root.normalize("NFC");
    path = path.normalize("NFC");
  }
  if (process.platform === "darwin" || process.platform === "win32") {
    root = root.toLowerCase();
    path = path.toLowerCase();
  }
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function checkDataTarget(path: string, protectedDirs: string[], reuse: boolean) {
  for (const root of protectedDirs) {
    if (isWithin(root, path) || (reuse && isWithin(path, root)))
      throw new Error(`演示数据目录与正式数据目录或原笔记库重叠：${root}`);
  }
  for (let dir = path; ; dir = dirname(dir)) {
    if (lstatSync(join(dir, ".obsidian"), { throwIfNoEntry: false }))
      throw new Error(`演示数据目录不能放在 Obsidian 笔记库里：${dir}`);
    if (dir === dirname(dir)) break;
  }
}

function checkWritableTree(path: string) {
  const entry = lstatSync(path);
  if (entry.isDirectory()) {
    for (const name of readdirSync(path)) checkWritableTree(join(path, name));
  } else if (!entry.isFile() || entry.nlink !== 1) {
    throw new Error(`复用的演示目录含链接或特殊文件：${path}`);
  }
}

function copyTree(source: string, target: string) {
  if (!lstatSync(source).isDirectory()) throw new Error(`要复制的目录须为普通目录：${source}`);
  cpSync(source, target, {
    recursive: true,
    // 拷普通目录和文件。原库里指向外部的链接不能带进可写的演示目录。
    filter: (path) => {
      const entry = lstatSync(path);
      return entry.isDirectory() || entry.isFile();
    },
  });
}

function sourceSignature(path: string) {
  const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!entry) return null;
  if (!entry.isFile()) throw new Error(`正式数据库及其日志须为普通文件：${path}`);
  return [entry.dev, entry.ino, entry.size, entry.mtimeNs, entry.ctimeNs].join("/");
}

function copyDatabase(realDir: string, dataDir: string) {
  const stageDir = mkdtempSync(join(dataDir, "sqlite-"));
  try {
    // SQLite 的只读连接仍可能创建 WAL 辅助文件。先暂存主库和日志，
    // 检查拷贝期间文件状态是否稳定，再让 SQLite 在暂存目录恢复日志并生成快照。
    const sources = databaseFiles.map((file) => ({ file, path: join(realDir, file) }));
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = sources.map(({ path }) => sourceSignature(path));
      if (before[0] == null) throw new Error(`找不到正式数据库：${join(realDir, DB_FILE)}`);
      try {
        sources.forEach(({ file, path }, index) => {
          const destination = join(stageDir, file);
          if (before[index] == null) rmSync(destination, { force: true });
          else copyFileSync(path, destination);
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      if (!sources.every(({ path }, index) => sourceSignature(path) === before[index])) continue;
      const snapshot = new DatabaseSync(join(stageDir, DB_FILE));
      try {
        snapshot.prepare("VACUUM INTO ?").run(join(dataDir, DB_FILE));
        return;
      } finally {
        snapshot.close();
      }
    }
    throw new Error("正式数据库在复制时持续变化，请稍后重试");
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

export async function prepareDemoData(opts: DemoDataOptions) {
  const realDir = canonicalPath(opts.realDir);
  const vaultSource = opts.vaultCopy ? canonicalPath(opts.vaultCopy) : undefined;
  const protectedDirs = [realDir, ...(opts.protectedVaults ?? []).map(canonicalPath)];
  if (vaultSource) {
    if (isWithin(vaultSource, realDir))
      throw new Error(`要复制的笔记库不能包含正式数据目录：${vaultSource}`);
    protectedDirs.push(vaultSource);
  }
  const reuse = opts.data !== undefined;
  const target = canonicalPath(opts.data ?? opts.tempRoot);
  checkDataTarget(target, protectedDirs, reuse);
  if (reuse && !lstatSync(join(target, DB_FILE), { throwIfNoEntry: false })?.isFile())
    throw new Error(`--data 需要包含 vesper.db 的演示数据目录：${target}`);
  if (reuse) checkWritableTree(target);
  const dataDir = reuse ? target : mkdtempSync(join(target, "vesper-demo-"));
  const checkVaultPath = (path: string) => {
    const canonical = canonicalPath(path);
    if (
      isWithin(canonical, dataDir) ||
      !isWithin(dataDir, canonical) ||
      protectedDirs.some((root) => isWithin(root, canonical) || isWithin(canonical, root))
    )
      throw new Error("演示服务只使用演示数据目录里的笔记库");
  };

  let vaultCopy: string | undefined;
  try {
    if (!reuse && opts.realCopy) {
      copyDatabase(realDir, dataDir);
      const files = join(realDir, "files");
      if (lstatSync(files, { throwIfNoEntry: false })) copyTree(files, join(dataDir, "files"));
    }
    if (vaultSource) {
      // 临时目录名每次独立，显式再拷一次也不会覆盖上一份。
      vaultCopy = mkdtempSync(join(dataDir, "vault-"));
      copyTree(vaultSource, vaultCopy);
    }
    const database = openDatabase(join(dataDir, DB_FILE));
    try {
      migrate(database.sqlite);
      const settings = new SettingsRepo(database.db);
      database.sqlite.exec("BEGIN IMMEDIATE");
      try {
        if (vaultCopy) {
          await settings.set(VAULT_SETTING, vaultCopy);
        } else {
          const existing = await settings.get<string>(VAULT_SETTING);
          if (!reuse || (existing && !isDemoVault(existing, checkVaultPath)))
            await settings.delete(VAULT_SETTING);
        }
        if (!(await settings.get(ONBOARDING_KEY)) && !hasExistingStudyData(database.sqlite))
          await settings.set(ONBOARDING_KEY, "skipped");
        if (opts.faux && opts.knownReview) seedKnownReview(database);
        if (opts.faux) {
          const slots = await settings.get<SlotConfig>("models.slots", {});
          await settings.set("models.slots", {
            ...slots,
            main: { provider: FAUX_PROVIDER, model: "faux-echo" },
          });
        }
        database.sqlite.exec("COMMIT");
      } catch (error) {
        database.sqlite.exec("ROLLBACK");
        throw error;
      }
    } finally {
      database.close();
    }
    return { dataDir, checkVaultPath };
  } catch (error) {
    if (!reuse) rmSync(dataDir, { recursive: true, force: true });
    else if (vaultCopy) rmSync(vaultCopy, { recursive: true, force: true });
    throw error;
  }
}

function isDemoVault(path: string, checkVaultPath: (path: string) => void): boolean {
  try {
    checkVaultPath(path);
    return true;
  } catch {
    return false;
  }
}
