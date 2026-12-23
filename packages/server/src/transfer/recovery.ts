import { randomUUID } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  cpSync,
  createReadStream,
  createWriteStream,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { setImmediate as yieldToRequests } from "node:timers/promises";
import { migrate, openDatabase } from "@vesper/db";
import type { SecretStore } from "@vesper/models";
import type { Ctx } from "../routes/ctx.ts";
import type { SetupPaths } from "../routes/setup.ts";
import { decrypt, publish } from "./secrets.ts";
import { bindSnapshot, type Progress, type unpack, within } from "./snapshot.ts";
import { check, space, TransferError } from "./zip.ts";

const originals = ["vesper.db", "vesper.db-wal", "vesper.db-shm", "files"];
const incoming = ["vesper.db", "files"];
export const workspace = (dir: string) => join(dir, ".transfer");
export const noticePath = (dir: string) => join(dir, ".transfer-result.json");
type State = {
  phase: "ready" | "install" | "migrate" | "commit" | "rollback" | "restore" | "finish";
  backup: string;
  temporary: string | null;
  target: string | null;
  key: string | null;
  exportedAt: string;
  error?: string;
  warning?: string;
  keyFailed?: boolean;
};

function syncDir(path: string) {
  if (process.platform !== "win32") syncPath(path);
}
function syncPath(path: string) {
  const fd = openSync(path, process.platform === "win32" ? "r+" : "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
// 文件流已经 flush，另外同步每一层目录项，避免断电后只留下空目录。
function syncFolders(root: string) {
  if (process.platform === "win32") return;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory()) syncFolders(join(root, entry.name));
  }
  syncDir(root);
}
function move(from: string, to: string) {
  renameSync(from, to);
  syncDir(dirname(to));
  if (dirname(from) !== dirname(to)) syncDir(dirname(from));
}
function save(path: string, data: unknown) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(data), { mode: 0o600, flush: true });
  move(tmp, path);
}

export function destination(requested: string, dataDir: string, paths: SetupPaths) {
  check(
    typeof requested === "string" && isAbsolute(requested) && basename(requested),
    "请选择笔记库文件夹",
  );
  const root = resolve(requested);
  check(root !== dirname(root), "请选择笔记库文件夹");
  for (let i = 1; i <= 9999; i++) {
    const path = i === 1 ? root : `${root} ${i}`;
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (st && (!st.isDirectory() || readdirSync(path).length)) continue;
    paths.checkVaultPath?.(path);
    check(
      !within(join(dataDir, "files"), path) &&
        !within(workspace(dataDir), path) &&
        !within(path, dataDir),
      "请选择其他笔记库文件夹",
    );
    return path;
  }
  throw new TransferError("找不到可用的笔记库文件夹");
}

export async function prepare(
  ctx: Ctx,
  work: string,
  manifest: Awaited<ReturnType<typeof unpack>>,
  options: { target?: string; password?: string; skipSecrets?: boolean },
  paths: SetupPaths,
  signal: AbortSignal,
  progress: Progress,
  available: () => void,
) {
  check(ctx.dataDir);
  const dataDir = ctx.dataDir,
    stage = join(work, "stage");
  const secretFile = join(stage, "secrets.enc");
  progress("正在准备 · 密钥");
  const keys =
    existsSync(secretFile) && options.skipSecrets !== true
      ? await decrypt(readFileSync(secretFile), options.password)
      : null;
  check(!keys || !ctx.secrets.plaintext, "开发服务无法安全保存密钥，请选择不导入密钥");
  signal.throwIfAborted();
  available();
  const id = randomUUID();
  const state: State = {
    phase: "ready",
    backup: `before-transfer-${Date.now()}`,
    exportedAt: manifest.exportedAt,
    temporary: null,
    target: null,
    key: keys ? `transfer.${id}` : null,
  };
  const journal = join(work, "state.json");
  try {
    if (manifest.notes) {
      const requested = destination(options.target ?? "", dataDir, paths);
      mkdirSync(dirname(requested), { recursive: true });
      const parent = realpathSync(dirname(requested));
      const target = destination(join(parent, basename(requested)), realpathSync(dataDir), paths);
      const notes = manifest.files.filter((f) => f.path.startsWith("notes/"));
      space(
        parent,
        notes.reduce((n, f) => n + f.size + 4096, 0),
      );
      const temporary = join(parent, `.vesper-notes-${id}`);
      save(join(work, "scratch.json"), { temporary });
      mkdirSync(temporary, { mode: 0o700 });
      state.target = target;
      state.temporary = temporary;
      let done = 0;
      for (const f of notes) {
        signal.throwIfAborted();
        progress(`正在准备 · 笔记 ${done} / ${notes.length}`);
        const dest = join(temporary, f.path.slice(6));
        mkdirSync(dirname(dest), { recursive: true });
        await pipeline(
          createReadStream(join(stage, f.path)),
          createWriteStream(dest, { flags: "wx", flush: true }),
          { signal },
        );
        done++;
      }
      syncFolders(temporary);
      syncDir(parent);
    }
    progress("正在准备 · 数据库");
    signal.throwIfAborted();
    available();
    // 只改独立副本，最后一次忙碌检查失败后可换位置重试。
    const adjusted = join(work, "adjusted.db");
    copyFileSync(join(stage, "vesper.db"), adjusted);
    bindSnapshot(ctx.database.sqlite, adjusted, manifest, state.target, state.temporary);
    syncPath(adjusted);
    syncFolders(join(stage, "files"));
    syncDir(stage);
    syncDir(dataDir);
    await yieldToRequests();
    signal.throwIfAborted();
    available();
    if (manifest.drafts) save(join(work, "drafts.json"), manifest.drafts);
    save(join(work, "prepared.json"), state);
    if (keys && state.key) {
      try {
        await ctx.secrets.set(state.key, JSON.stringify(keys));
      } catch {
        throw new TransferError("无法安全保存密钥");
      }
    }
    signal.throwIfAborted();
    available();
    // 只有完成标记和系统加密的密钥均就绪才允许启动替换。
    move(adjusted, join(stage, "vesper.db"));
    syncDir(dataDir);
    move(join(work, "prepared.json"), journal);
  } catch (e) {
    if (!existsSync(journal)) {
      if (state.key) await ctx.secrets.delete(state.key).catch(() => {});
      if (state.temporary) rmSync(state.temporary, { recursive: true, force: true });
    }
    throw e;
  }
}

async function discard(work: string, secrets: SecretStore) {
  const scratch = join(work, "scratch.json"),
    prepared = join(work, "prepared.json");
  if (existsSync(scratch)) {
    const { temporary } = JSON.parse(readFileSync(scratch, "utf8"));
    if (/^\.vesper-notes-[a-f0-9-]{36}$/.test(basename(temporary)))
      rmSync(temporary, { recursive: true, force: true });
  }
  if (existsSync(prepared)) {
    const { key } = JSON.parse(readFileSync(prepared, "utf8"));
    if (key) await secrets.delete(key);
  }
  rmSync(work, { recursive: true, force: true });
}

// 每一阶段只做单向移动。先持久化阶段，再改名。重进同一阶段时，源已消失表示该步已完成。
export async function recoverTransfer(
  dir: string,
  secrets: SecretStore,
  step?: (label: string) => void,
) {
  const work = workspace(dir),
    journal = join(work, "state.json"),
    stage = join(work, "stage");
  if (!existsSync(journal)) {
    if (existsSync(work)) await discard(work, secrets);
    return;
  }
  const state: State = JSON.parse(readFileSync(journal, "utf8"));
  const backup = join(dir, state.backup);
  function phase(next: State["phase"]) {
    state.phase = next;
    save(journal, state);
    step?.(next);
  }
  if (state.phase === "ready" && state.key && !(await secrets.get(state.key))) {
    state.error = "暂存密钥不可用，已保留原有内容";
    phase("restore");
  }
  if (state.phase === "ready") {
    mkdirSync(backup, { recursive: true, mode: 0o700 });
    syncDir(dir);
    for (const name of originals) {
      const src = join(dir, name);
      if (existsSync(src)) {
        check(!existsSync(join(backup, name)), "迁移备份位置已占用");
        move(src, join(backup, name));
        step?.(`备份 ${name}`);
      }
    }
    phase("install");
  }
  if (state.phase === "install") {
    for (const name of incoming) {
      const src = join(stage, name),
        dest = join(dir, name);
      if (existsSync(src)) {
        move(src, dest);
        step?.(`移入 ${name}`);
      }
      if (!existsSync(dest)) {
        state.error = "迁移暂存文件丢失，已恢复原有内容";
        phase("rollback");
        break;
      }
    }
    if (state.phase === "install") phase("migrate");
  }
  if (state.phase === "migrate") {
    let error: string | undefined;
    try {
      check(existsSync(join(dir, "vesper.db")));
      const database = openDatabase(join(dir, "vesper.db"));
      const db = database.sqlite;
      try {
        migrate(db);
        check(
          db.prepare("PRAGMA integrity_check(1)").get()?.integrity_check === "ok",
          "完整性检查失败",
        );
      } finally {
        database.close();
      }
    } catch (err) {
      const tag = String(err).match(/迁移 ([\w]+) 失败/)?.[1];
      error = `数据库迁移失败${tag ? `（${tag}）` : ""}，已恢复原有内容`;
    }
    if (!error && state.target && state.temporary) {
      try {
        if (existsSync(state.temporary)) {
          // 只允许移除空目录。若准备后有人放入文件，整个迁移退回。
          if (lstatSync(state.target, { throwIfNoEntry: false })) rmdirSync(state.target);
          move(state.temporary, state.target);
        }
        check(lstatSync(state.target).isDirectory());
      } catch {
        error = "笔记库文件夹已变化或不可写，已恢复原有内容";
      }
    }
    if (error) {
      state.error = error;
      phase("rollback");
    } else {
      step?.("笔记就位");
      phase("commit");
    }
  }
  if (state.phase === "rollback") {
    for (const name of originals) {
      const src = join(dir, name);
      if (existsSync(src)) {
        move(src, join(work, `rejected-${name}`));
        step?.(`移走 ${name}`);
      }
    }
    phase("restore");
  }
  if (state.phase === "restore") {
    for (const name of originals) {
      const src = join(backup, name);
      if (existsSync(src) && !existsSync(join(dir, name))) {
        // 从未改动的备份复制。中断只会留下临时副本，不会消耗备份。
        const copy = join(work, `restore-${name}`);
        rmSync(copy, { force: true, recursive: true });
        cpSync(src, copy, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
        move(copy, join(dir, name));
        step?.(`恢复 ${name}`);
      }
    }
    phase("finish");
  }
  if (state.phase === "commit") {
    if (state.key) {
      // 学习内容这时已经换好。写入失败先让用户重开重试一次，仍不行就跳过密钥，不能一直打不开。
      const skipped = "密钥没有导入，请在设置里重新填写";
      const pending = await secrets.get(state.key).catch(() => undefined);
      if (!pending) state.warning = skipped;
      else {
        try {
          await publish(secrets, JSON.parse(pending));
        } catch {
          if (!state.keyFailed) {
            state.keyFailed = true;
            save(journal, state);
            throw new TransferError("暂存密钥写入失败，请重新打开夕星");
          }
          state.warning = skipped;
        }
      }
    }
    phase("finish");
  }
  check(state.phase === "finish", "无法识别迁移步骤");
  if (state.key) await secrets.delete(state.key).catch(() => {});
  const draftFile = join(work, "drafts.json");
  const drafts = existsSync(draftFile) ? JSON.parse(readFileSync(draftFile, "utf8")) : undefined;
  save(
    noticePath(dir),
    state.error
      ? { error: state.error }
      : { exportedAt: state.exportedAt, drafts, warning: state.warning },
  );
  rmSync(journal);
  syncDir(work);
  await discard(work, secrets);
}
