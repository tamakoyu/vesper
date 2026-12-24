/** 用哪个笔记库：选过位置的用选的，没选过的用数据目录里的内置笔记库（和笔记页一致）。 */
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import type { Database } from "@vesper/db";
import { vaultNotes } from "./note-files.ts";
import { checkVault } from "./notes.ts";

// 讲课、工具这些地方只拿得到数据库，按数据库登记内置笔记库的位置
const builtins = new WeakMap<Database["sqlite"], string>();

export function registerBuiltinVault(db: Database, path: string) {
  builtins.set(db.sqlite, path);
}

function configured(db: Database): string | undefined {
  const row = db.sqlite.prepare("SELECT value FROM settings WHERE key='notes.vaultPath'").get();
  return row ? JSON.parse(String(row.value)) || undefined : undefined;
}

/** 内置笔记库的真实位置。还没建、里面一篇笔记都没有时返回 undefined。 */
export function builtinVault(db: Database) {
  const path = builtins.get(db.sqlite);
  if (!path || !lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) return;
  const root = realpathSync(path);
  return vaultNotes(root).next().done ? undefined : root;
}

/** 读笔记用。没有能读的笔记库时返回 undefined，内置笔记库还空着也算没有。 */
export function readableVault(db: Database) {
  try {
    const path = configured(db);
    return path ? checkVault(path) : builtinVault(db);
  } catch {
    return;
  }
}

/** 写笔记用。打不开时说明原因，内置笔记库没有就新建。 */
export function writableVault(db: Database) {
  const path = configured(db);
  const builtin = builtins.get(db.sqlite);
  if (path || !builtin) return checkVault(path);
  mkdirSync(builtin, { recursive: true });
  if (!lstatSync(builtin).isDirectory()) throw new Error("内置笔记库须为普通文件夹");
  return checkVault(builtin);
}
