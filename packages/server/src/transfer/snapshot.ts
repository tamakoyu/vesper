import { existsSync, lstatSync, mkdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { lstat, open, readdir, rename } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { builtinVault, checkVault, hashText } from "@vesper/agent";
import { expandHomePath } from "@vesper/core/platform-paths";
import { MIGRATIONS, migrate } from "@vesper/db";
import type { Ctx } from "../routes/ctx.ts";
import type { SetupPaths } from "../routes/setup.ts";
import { encrypt } from "./secrets.ts";
import {
  check,
  directory,
  extract,
  type FileInfo,
  imageFile,
  MAX_MANIFEST,
  MAX_SECRET,
  safePath,
  sizeLimit,
  space,
  TransferError,
  tooMany,
  writeArchive,
} from "./zip.ts";

export type Progress = (text: string) => void;
export function counts(db: DatabaseSync) {
  const n = (table: string) => Number(db.prepare(`SELECT count(*) n FROM ${table}`).get()?.n);
  return {
    sessions: n("sessions"),
    questions: n("questions"),
    answers: n("answer_events"),
    mistakes: n("mistakes"),
  };
}
function checkDrafts(drafts: Record<string, string> | undefined) {
  if (drafts === undefined) return;
  check(drafts && typeof drafts === "object" && !Array.isArray(drafts), "作答草稿无效");
  for (const [key, value] of Object.entries(drafts)) {
    check(/^vesper-(essay|redo)-.+$/.test(key) && typeof value === "string", "作答草稿无效");
    const draft = JSON.parse(value);
    check(
      draft &&
        typeof draft === "object" &&
        !Array.isArray(draft) &&
        Object.keys(draft).every((k) => ["text", "photos", "ink", "pick"].includes(k)) &&
        (draft.text === undefined || typeof draft.text === "string") &&
        (draft.pick === undefined || typeof draft.pick === "string") &&
        (draft.ink === undefined || Array.isArray(draft.ink)) &&
        (draft.photos === undefined || Array.isArray(draft.photos)),
      "作答草稿无效",
    );
  }
}
interface Manifest {
  drafts?: Record<string, string>;
  format: "vesper-transfer";
  version: 1;
  appVersion: string;
  exportedAt: string;
  migrations: string[];
  vaultHash: string | null;
  notes: boolean;
  counts: ReturnType<typeof counts> & { notes: number; images: number };
  files: (FileInfo & { receiptKey?: string })[];
}
export type TransferPreview = Pick<Manifest, "appVersion" | "exportedAt" | "counts"> & {
  current: ReturnType<typeof counts>;
  target: string | null;
  secrets: boolean;
};
const tags = (db: DatabaseSync) =>
  db
    .prepare("SELECT tag FROM _migrations ORDER BY tag")
    .all()
    .map((r) => String(r.tag));
const excludes = new Set([".git", ".trash", "node_modules", ".DS_Store"]);
function clean(db: DatabaseSync) {
  db.exec(`DELETE FROM ipad_devices; DELETE FROM jobs;
 DELETE FROM settings WHERE key IN ('ipad.lan','papers.path','models.catalog','models.catalogStatus','notes.vaultPath','device.id','momo.token','credentials.index')
 OR key GLOB 'release.*' OR key GLOB 'usage.quota.*' OR key GLOB 'credential.*';
 UPDATE settings SET value=json_remove(value,'$.vaultPath','$.papersPath','$.momoToken') WHERE key='learnharness.settings'`);
}
function snapshot(source: DatabaseSync, file: string) {
  const bytes =
    Number(source.prepare("PRAGMA page_count").get()?.page_count) *
    Number(source.prepare("PRAGMA page_size").get()?.page_size);
  sizeLimit(bytes);
  space(dirname(file), bytes * 3);
  source.prepare("VACUUM INTO ?").run(file);
  const db = new DatabaseSync(file);
  try {
    const configured = JSON.parse(
      String(
        db.prepare("SELECT value FROM settings WHERE key='notes.vaultPath'").get()?.value ?? "null",
      ),
    );
    clean(db);
    db.exec("VACUUM");
    return { configured, migrations: tags(db), counts: counts(db) };
  } finally {
    db.close();
  }
}
export function within(root: string, path: string) {
  const rel = relative(root, path);
  return (
    rel === "" ||
    (!rel.startsWith(`..${sep}`) && rel !== ".." && !rel.startsWith(sep) && !rel.includes(":"))
  );
}
/** 导出要写进去的文件夹。不能放进会被一起打包或整体替换的地方。 */
export function exportFolder(requested: unknown, dataDir: string) {
  check(typeof requested === "string" && isAbsolute(requested), "请选择保存位置");
  check(
    statSync(requested, { throwIfNoEntry: false })?.isDirectory(),
    `找不到这个文件夹：${requested}`,
  );
  const folder = realpathSync(requested);
  check(!within(realpathSync(dataDir), folder), "不能保存到夕星自己的数据文件夹里");
  return folder;
}
const errorCode = (e: unknown) => (e as NodeJS.ErrnoException)?.code ?? (e as Error)?.name;
function unreadable(path: string, e: unknown) {
  if (e instanceof TransferError || (e as Error)?.name === "AbortError") return e;
  console.error(`迁移时读不出 ${path}`, e);
  const note = path.startsWith("notes/");
  return new TransferError(
    `读不出${note ? "笔记库里" : "附件"}的「${path.slice(path.indexOf("/") + 1)}」（${errorCode(e)}）。${note ? "如果笔记库在网盘里，请先把它下载到本机。" : ""}关掉正在使用它的软件后重试`,
  );
}
/**
 * 打包前确认文件读得出来，返回当时的大小，已经不在了返回 null。
 * Windows 上同步软件、杀毒软件会短暂占住文件；网盘里没下载的文件，第一次读才开始取。
 */
async function readableSize(source: string) {
  for (let tries = 0; ; ) {
    try {
      const file = await open(source, "r");
      try {
        const { size } = await file.stat();
        if (size) await file.read(Buffer.alloc(1), 0, 1, 0);
        return size;
      } finally {
        await file.close();
      }
    } catch (e) {
      if (errorCode(e) === "ENOENT") return null;
      if (!["EBUSY", "EPERM", "EACCES", "EIO", "UNKNOWN"].includes(errorCode(e)) || ++tries >= 5)
        throw e;
      await sleep(200);
    }
  }
}
// 杀毒软件常在文件刚写完时占住它，Windows 上改名会短暂失败，稍等再试。
async function publishFile(from: string, folder: string, name: string) {
  const dot = name.lastIndexOf(".");
  for (let i = 1, tries = 0; ; ) {
    const to = join(folder, i === 1 ? name : `${name.slice(0, dot)} ${i}${name.slice(dot)}`);
    if (existsSync(to)) {
      i++;
      continue;
    }
    try {
      await rename(from, to);
      return to;
    } catch (e) {
      if (!["EPERM", "EACCES", "EBUSY"].includes(errorCode(e)) || ++tries >= 10) throw e;
      await sleep(200);
    }
  }
}
/** 直接写进选好的文件夹，写完才改成正式文件名，返回完整路径。 */
export async function pack(
  ctx: Ctx,
  work: string,
  out: { folder: string; name: string },
  options: { drafts?: Record<string, string>; notes?: boolean; password?: string; repeat?: string },
  version: string,
  paths: SetupPaths,
  signal: AbortSignal,
  progress: Progress,
) {
  checkDrafts(options.drafts);
  progress("正在打包 · 数据库");
  const file = join(work, "vesper.db");
  const { configured, migrations, counts } = snapshot(ctx.database.sqlite, file);
  let vault: string | undefined;
  if (configured) {
    try {
      vault = checkVault(configured);
      paths.checkVaultPath?.(vault);
    } catch {
      if (options.notes) throw new TransferError("无法读取笔记库");
    }
  } else vault = builtinVault(ctx.database);
  if (options.notes) {
    check(
      vault && !(await lstat(expandHomePath(configured || vault))).isSymbolicLink(),
      "笔记库必须是普通文件夹",
    );
    check(!within(vault, realpathSync(work)), "笔记库不能包含夕星数据目录");
    check(!within(vault, out.folder), "保存位置在笔记库里，请换个文件夹");
  }
  const manifest: Manifest = {
    ...(options.drafts ? { drafts: options.drafts } : {}),
    format: "vesper-transfer",
    version: 1,
    appVersion: version,
    exportedAt: new Date().toISOString(),
    migrations,
    vaultHash: vault ? hashText(vault) : null,
    notes: !!options.notes,
    counts: { ...counts, notes: 0, images: 0 },
    files: [],
  };
  let bytes = statSync(file).size;
  const sources = [{ path: "vesper.db", source: file, size: bytes }];
  let totalImages = 0;
  async function walk(root: string, prefix: string) {
    signal.throwIfAborted();
    for (const entry of await readdir(root, { withFileTypes: true })) {
      signal.throwIfAborted();
      const name = entry.name,
        source = join(root, name),
        path = `${prefix}/${name}`;
      if (prefix.startsWith("notes") && excludes.has(name)) continue;
      // Windows 的目录列表把网盘占位文件也标成链接，要再看一次才知道是不是真的链接。
      const st = await lstat(source).catch((e) => {
        if (errorCode(e) === "ENOENT") return null;
        throw unreadable(path, e);
      });
      if (!st || st.isSymbolicLink()) continue;
      safePath(path, false);
      if (st.isDirectory()) {
        await walk(source, path);
        continue;
      }
      if (!st.isFile()) continue;
      const { size } = st;
      bytes += size;
      sizeLimit(bytes);
      check(sources.length < 65534, tooMany);
      sources.push({ path, source, size });
      if (imageFile(path)) totalImages++;
      progress(`正在打包 · 已扫描 ${sources.length} 项`);
    }
  }
  const files = ctx.filesDir ?? join(dirname(work), "files");
  const rootStat = lstatSync(files, { throwIfNoEntry: false });
  if (rootStat) {
    check(rootStat.isDirectory(), "附件目录必须是普通文件夹");
    await walk(realpathSync(files), "files");
  }
  if (options.notes && vault) await walk(vault, "notes");
  space(out.folder, bytes + sources.length * 256);
  const part = join(out.folder, `.${out.name}.${Date.now()}.part`);
  const build: Parameters<typeof writeArchive>[2] = async (add) => {
    for (const s of sources) {
      const image = imageFile(s.path);
      progress(
        image
          ? `正在打包 · 图片 ${manifest.counts.images} / ${totalImages}`
          : `正在打包 · 文件 ${manifest.files.length} / ${sources.length}`,
      );
      let info: FileInfo;
      try {
        // 从扫描到读到它可能隔了一会儿：已经删掉的不带，改过的按现在的大小写。
        const size = await readableSize(s.source);
        if (size === null && s.path !== "vesper.db") continue;
        if (s.path !== "vesper.db")
          check(realpathSync(s.source) === s.source, "文件路径已变化，请重新导出");
        info = await add(s.path, s.source, size ?? s.size);
      } catch (e) {
        // 写不进去（磁盘满等）不是这个文件的问题，照原样报。
        throw s.path === "vesper.db" || errorCode(e) === "ENOSPC" ? e : unreadable(s.path, e);
      }
      if (image) manifest.counts.images++;
      if (s.path.startsWith("notes/")) manifest.counts.notes++;
      manifest.files.push(
        s.path.startsWith("notes/") && /\.md$/i.test(s.path)
          ? { ...info, receiptKey: hashText(`${vault}\0${s.path.slice(6)}`) }
          : info,
      );
    }
    if (options.password !== undefined) {
      progress("正在打包 · 密钥");
      const data = await encrypt(ctx.secrets, options.password, options.repeat);
      manifest.files.push(await add("secrets.enc", data, data.length));
    }
    const json = Buffer.from(JSON.stringify(manifest));
    check(json.length <= MAX_MANIFEST, "迁移清单过大");
    await add("manifest.json", json, json.length);
  };
  try {
    await writeArchive(part, signal, build);
    signal.throwIfAborted();
    progress("正在保存");
    return await publishFile(part, out.folder, out.name);
  } catch (e) {
    rmSync(part, { force: true, maxRetries: 5, retryDelay: 100 });
    throw e;
  }
}
// integrity_check 只能判断 SQLite 文件本身。带着当前 tag 但缺表、缺列的库也不能上线。
function checkTables(db: DatabaseSync) {
  const expected = new DatabaseSync(":memory:");
  try {
    migrate(expected);
    const sql =
      "SELECT m.name AS tbl,t.name AS col FROM sqlite_master m JOIN pragma_table_info(m.name) t WHERE m.type='table' AND m.name NOT GLOB 'sqlite_*' AND m.name NOT GLOB 'notes_fts_*'";
    const columns = new Set(
      db
        .prepare(sql)
        .all()
        .map(({ tbl, col }) => `${tbl}.${col}`),
    );
    for (const { tbl, col } of expected.prepare(sql).iterate())
      check(columns.has(`${tbl}.${col}`), "数据库缺少必要的表或字段");
  } finally {
    expected.close();
  }
}
function checkDatabase(path: string, m: Manifest) {
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA trusted_schema=OFF");
    check(
      db.prepare("PRAGMA integrity_check(1)").get()?.integrity_check === "ok",
      "数据库完整性检查失败",
    );
    const actual = tags(db);
    check(
      actual.every((tag) => MIGRATIONS.some((t) => t.tag === tag)),
      `这个文件来自更新的夕星（${m.appVersion}），请先更新这台设备`,
    );
    check(
      JSON.stringify(actual) === JSON.stringify(m.migrations) &&
        actual.every((tag, i) => MIGRATIONS[i]?.tag === tag),
      "数据库迁移记录与清单不符",
    );
    check(
      !db.prepare("SELECT 1 FROM sqlite_master WHERE type IN ('trigger','view')").get(),
      "数据库结构不正确",
    );
    migrate(db);
    checkTables(db);
    clean(db);
    const actualCounts = counts(db);
    for (const [key, n] of Object.entries(actualCounts))
      check(m.counts[key as keyof typeof actualCounts] === n, "数据库数量与清单不符");
  } catch (e) {
    if (e instanceof TransferError) throw e;
    throw new TransferError("数据库校验或升级失败");
  } finally {
    db.close();
  }
}
export async function unpack(work: string, signal: AbortSignal, progress: Progress) {
  progress("正在校验 · 文件目录");
  const file = join(work, "import.vesper");
  const { entries, total } = directory(file);
  const meta = entries.get("manifest.json");
  check(meta && meta.size <= MAX_MANIFEST, "迁移清单无效");
  const m: Manifest = JSON.parse((await extract(file, meta, undefined, signal)).toString());
  check(
    m?.format === "vesper-transfer" &&
      m.version === 1 &&
      typeof m.appVersion === "string" &&
      m.appVersion.length <= 100 &&
      typeof m.exportedAt === "string" &&
      Number.isFinite(Date.parse(m.exportedAt)) &&
      typeof m.notes === "boolean" &&
      (!m.notes || m.vaultHash) &&
      (m.vaultHash === null || /^[a-f0-9]{16}$/.test(m.vaultHash)) &&
      Array.isArray(m.files) &&
      Array.isArray(m.migrations) &&
      m.counts,
    "迁移清单无效",
  );
  checkDrafts(m.drafts);
  const databaseEntry = entries.get("vesper.db");
  check(databaseEntry && m.files.length === entries.size - 1, "文件与清单不符");
  const seen = new Set<string>();
  for (const f of m.files) {
    const e = entries.get(f.path);
    check(
      e && !seen.has(f.path) && f.size === e.size && /^[0-9a-f]{64}$/.test(f.sha256),
      "文件与清单不符",
    );
    seen.add(f.path);
    check(
      f.path === "vesper.db" ||
        f.path.startsWith("files/") ||
        (f.path === "secrets.enc" && f.size <= MAX_SECRET) ||
        (m.notes && f.path.startsWith("notes/") && !f.path.split("/").some((p) => excludes.has(p))),
      "迁移文件包含不支持的内容",
    );
  }
  check(
    m.files.filter((f) => imageFile(f.path)).length === m.counts.images &&
      m.files.filter((f) => f.path.startsWith("notes/")).length === m.counts.notes,
  );
  space(work, total + databaseEntry.size * 2 + m.files.length * 4096);
  const stage = join(work, "stage");
  mkdirSync(join(stage, "files"), { recursive: true });
  let bytes = 0;
  for (const f of m.files) {
    signal.throwIfAborted();
    const dest = join(stage, f.path);
    mkdirSync(dirname(dest), { recursive: true });
    const entry = entries.get(f.path);
    check(entry);
    await extract(file, entry, dest, signal, f.sha256, (n) => {
      bytes += n;
      progress(`正在校验 · ${Math.floor((100 * bytes) / total)}%`);
    });
  }
  progress("正在校验 · 数据库");
  checkDatabase(join(stage, "vesper.db"), m);
  return m;
}

// 自动读笔记的回执使用「根目录 + 相对路径」的摘要，和工具返回的 noteVault 分开迁移。
export function bindSnapshot(
  source: DatabaseSync,
  path: string,
  m: Manifest,
  target: string | null,
  temporary: string | null,
) {
  const db = new DatabaseSync(path);
  try {
    db.exec("BEGIN");
    const insert = db.prepare(
      "INSERT OR REPLACE INTO settings(key,value,updated_at) VALUES(?,?,?)",
    );
    // 只和这台设备有关的设置留着原来的
    for (const key of ["ipad.lan", "papers.path", ...(target ? [] : ["notes.vaultPath"])]) {
      const row = source.prepare("SELECT value,updated_at FROM settings WHERE key=?").get(key);
      if (row) insert.run(key, String(row.value), Number(row.updated_at));
    }
    if (target && temporary) {
      insert.run("notes.vaultPath", JSON.stringify(target), Date.now());
      const next = hashText(target);
      const refs = new Map(
        m.files
          .filter((f) => f.receiptKey && f.path.startsWith("notes/"))
          .map((f) => [f.receiptKey, hashText(`${target}\0${f.path.slice(6)}`)]),
      );
      const update = db.prepare("UPDATE messages SET parts=? WHERE id=?");
      for (const row of db
        .prepare(
          "SELECT id,parts FROM messages WHERE instr(parts,'noteVault') OR instr(parts,'noteReceipt')",
        )
        .iterate()) {
        const parts = JSON.parse(String(row.parts));
        let changed = false;
        for (const part of parts) {
          if (part?.noteVault === m.vaultHash) {
            part.noteVault = next;
            changed = true;
          }
          for (const ref of part?.noteReceipt?.refs ?? []) {
            const key = refs.get(ref.key);
            if (key) {
              ref.key = key;
              changed = true;
            }
          }
        }
        if (changed) update.run(JSON.stringify(parts), String(row.id));
      }
      // NotesIndex 用目录实际路径、设备和 inode 作标识。清掉旧标识，启动后从新库重建全文索引。
      db.exec("UPDATE notes SET vault=NULL,ctime=NULL");
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}
