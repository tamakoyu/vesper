import { lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { checkVault, hashText } from "@vesper/agent";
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
export async function pack(
  ctx: Ctx,
  work: string,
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
  }
  if (options.notes) {
    check(
      vault && !(await lstat(expandHomePath(configured))).isSymbolicLink(),
      "笔记库必须是普通文件夹",
    );
    check(!within(vault, realpathSync(work)), "笔记库不能包含夕星数据目录");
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
  async function walk(root: string, prefix: string) {
    signal.throwIfAborted();
    for (const entry of await readdir(root, { withFileTypes: true })) {
      signal.throwIfAborted();
      const name = entry.name,
        source = join(root, name),
        path = `${prefix}/${name}`;
      if (entry.isSymbolicLink() || (prefix.startsWith("notes") && excludes.has(name))) continue;
      safePath(path, false);
      if (entry.isDirectory()) {
        await walk(source, path);
        continue;
      }
      if (!entry.isFile()) continue;
      const size = (await lstat(source)).size;
      bytes += size;
      sizeLimit(bytes);
      check(sources.length < 65534, tooMany);
      sources.push({ path, source, size });
      if (path.startsWith("notes/")) manifest.counts.notes++;
      if (imageFile(path)) manifest.counts.images++;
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
  space(work, bytes + sources.length * 256);
  let images = 0;
  await writeArchive(join(work, "export.vesper"), signal, async (add) => {
    for (const s of sources) {
      const image = imageFile(s.path);
      progress(
        image
          ? `正在打包 · 图片 ${images} / ${manifest.counts.images}`
          : `正在打包 · 文件 ${manifest.files.length} / ${sources.length}`,
      );
      if (s.path !== "vesper.db")
        check(realpathSync(s.source) === s.source, "文件路径已变化，请重新导出");
      const info = await add(s.path, s.source, s.size);
      if (image) images++;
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
  });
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
