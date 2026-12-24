import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, parse, posix, resolve } from "node:path";
import {
  atomicNoteWrite,
  checkNoteDestination,
  checkVault,
  listNotes,
  moveNoteFile,
  type NoteFile,
  NoteFileError,
  type NoteVersion,
  noteNewlines,
  readNoteFile,
  readVaultFile,
  sameNoteVersion,
  stageNoteWrite,
  vaultFile,
  vaultRelative,
  writableVault,
} from "@vesper/agent";
import {
  noteDir,
  noteResolver,
  noteSourceWithBody,
  noteTitle,
  parseWikiLinks,
  splitNoteSource,
} from "@vesper/core";
import { expandHomePath, isWindowsPathName } from "@vesper/core/platform-paths";
import { NotesIndex } from "../notes-index.ts";
import { detectObsidianVaults } from "../obsidian.ts";
import type { Ctx } from "./ctx.ts";
import type { SetupPaths } from "./setup.ts";

export interface NoteTree {
  id: string;
  name: string;
  kind: "内置" | "文件夹" | "Obsidian";
  paths: string[];
}

export type VaultSelection =
  | { create: true; parentDir?: string; name?: string }
  | { create?: false; vaultPath: string };

export interface VaultPreview {
  vaultPath: string;
  exists: boolean;
  obsidian: boolean;
}

export interface VaultInfo {
  vaultPath: string;
  defaultVaultPath: string;
  defaultVaultParent: string;
  defaultVaultName: string;
  detectedVaults: string[];
  ok: boolean;
  error?: string;
  notes: number;
  hasSpec: boolean;
  obsidian: boolean;
  /** 在 Obsidian 仓库里（包括选了仓库的子文件夹），能用 Obsidian 打开 */
  opensInObsidian: boolean;
}

export interface NoteDocument {
  path: string;
  version: NoteVersion;
  prefix: string;
  body: string;
}

export interface NoteRename {
  note: NoteDocument;
  undo: string;
  links: number;
}

interface VaultQuery {
  vault: string;
  path: string;
}

interface WriteBody extends VaultQuery {
  version: NoteVersion;
  body: string;
  name: string;
}

interface Change {
  path: string;
  before: NoteFile;
  text: string;
}
interface UndoRename {
  id: string;
  from: string;
  to: string;
  version: NoteVersion;
  changes: Change[];
}

const SPEC_PATH = "笔记规范/笔记格式规范.md";
const defaultVaultName = "夕星笔记";
const imageTypes = new Map([
  [".png", "image/png"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".avif", "image/avif"],
  [".bmp", "image/bmp"],
  [".svg", "image/svg+xml"],
]);

function revision(value: NoteVersion | undefined) {
  if (
    !value ||
    !Number.isFinite(value.mtime) ||
    typeof value.hash !== "string" ||
    !/^[a-f0-9]{64}$/.test(value.hash)
  )
    throw new NoteFileError(400, "缺少有效的笔记版本");
  return value;
}

function document(path: string, file: NoteFile): NoteDocument {
  return { path, version: file.version, ...splitNoteSource(file.text) };
}

function currentFile(root: string, path: string, expected: NoteVersion) {
  const file = readNoteFile(root, path);
  if (!file || !sameNoteVersion(file.version, expected))
    throw new NoteFileError(409, "笔记在外面被修改或移走，请先处理冲突");
  return file;
}

function newName(value: string) {
  const name = typeof value === "string" ? value.trim().replace(/\.md$/i, "") : "";
  if (!name || /[/\\#[\]]/.test(name)) throw new NoteFileError(400, "请输入有效的笔记名");
  return name;
}

function inDir(dir: string, name: string) {
  return vaultRelative(`${dir ? `${dir}/` : ""}${name}.md`);
}

function applyRename(
  root: string,
  from: string,
  to: string,
  version: NoteVersion,
  changes: Change[],
) {
  checkNoteDestination(root, from, to);
  currentFile(root, from, version);
  const staged: { change: Change; write: ReturnType<typeof stageNoteWrite> }[] = [];
  const written: Change[] = [];
  try {
    for (const change of changes) {
      currentFile(root, change.path, change.before.version);
      staged.push({ change, write: stageNoteWrite(root, change.path, change.text, change.before) });
    }
    let movedVersion = version;
    for (const { change, write } of staged) {
      const after = write.commit();
      if (change.path === from) movedVersion = after.version;
      written.push({ path: change.path, before: after, text: change.before.text });
    }
    moveNoteFile(root, from, to, movedVersion);
    return {
      version: movedVersion,
      changes: written.map((change) => ({
        ...change,
        path: change.path === from ? to : change.path,
      })),
    };
  } catch (error) {
    const rollbackErrors: unknown[] = [];
    for (const change of written.reverse()) {
      try {
        atomicNoteWrite(root, change.path, change.text, change.before);
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    if (rollbackErrors.length)
      throw new NoteFileError(409, "改名中断，部分文件随后又被修改。请检查这些笔记中的双链");
    throw error;
  } finally {
    for (const { write } of staged) write.discard();
  }
}

function isObsidianVault(root: string) {
  try {
    return statSync(join(root, ".obsidian"), { throwIfNoEntry: false })?.isDirectory() ?? false;
  } catch {
    return false;
  }
}

function insideObsidian(root: string): boolean {
  const parent = dirname(root);
  return isObsidianVault(root) || (parent !== root && insideObsidian(parent));
}

export function notesRoutes(
  ctx: Ctx,
  openExternal?: (url: string) => void,
  paths: SetupPaths = {},
) {
  const defaultVaultParent = paths.documentsDir ?? join(homedir(), "Documents");
  const defaultVaultPath = join(defaultVaultParent, defaultVaultName);
  const { app, database, settings, dataDir, changed } = ctx;
  let index: NotesIndex | undefined;
  const renames = new Map<string, UndoRename>();
  let closed = false;

  function deactivate() {
    index?.stop();
    index = undefined;
    renames.clear();
  }

  async function active(expected?: string) {
    const configured = (await settings.get<string>("notes.vaultPath")) ?? "";
    if (closed) throw new NoteFileError(503, "笔记库已关闭");
    let root: string;
    let name: string;
    try {
      if (configured) {
        root = checkVault(configured);
        paths.checkVaultPath?.(root);
        const location = resolve(expandHomePath(configured));
        name = basename(location) || location;
      } else if (dataDir) {
        root = join(realpathSync(dataDir), "notes");
        mkdirSync(root, { recursive: true });
        if (!lstatSync(root).isDirectory()) throw new Error("内置笔记库须为普通文件夹");
        name = "内置笔记库";
      } else {
        deactivate();
        return null;
      }
      const st = statSync(root);
      const id = createHash("sha256")
        .update(JSON.stringify([root, st.dev, st.ino]))
        .digest("hex");
      if (index?.id !== id) {
        deactivate();
        const next = new NotesIndex(
          database.sqlite,
          root,
          id,
          () => changed("notes"),
          (error) => app.log.warn({ err: error }, "笔记库监听异常"),
        );
        try {
          next.start();
          index = next;
        } catch (error) {
          next.stop();
          throw error;
        }
      }
    } catch (error) {
      deactivate();
      throw new NoteFileError(404, (error as Error).message);
    }
    if (expected !== undefined && index.id !== expected)
      throw new NoteFileError(409, "笔记库位置已变更，请重新打开");
    return { index, name, configured: !!configured };
  }

  async function requireIndex(id: string) {
    if (!id) throw new NoteFileError(400, "缺少笔记库标识");
    const vault = await active(id);
    if (!vault) throw new NoteFileError(404, "没有可用的笔记库");
    return vault.index;
  }

  app.addHook("onReady", async () => {
    // 笔记库为空或暂时离线时，其他页面仍可启动。
    await active().catch((error) => app.log.warn({ err: error }, "无法启动笔记库"));
  });
  app.addHook("onClose", async () => {
    closed = true;
    deactivate();
  });

  async function vaultInfo(): Promise<VaultInfo> {
    const vaultPath = (await settings.get<string>("notes.vaultPath")) ?? "";
    const detectedVaults = await detectObsidianVaults(paths.obsidianConfig);
    const info = {
      vaultPath,
      defaultVaultPath,
      defaultVaultParent,
      defaultVaultName,
      detectedVaults,
    };
    const unavailable = {
      ...info,
      ok: false,
      notes: 0,
      hasSpec: false,
      obsidian: false,
      opensInObsidian: false,
    };
    if (!vaultPath) return unavailable;
    try {
      const root = checkVault(vaultPath);
      return {
        ...info,
        ok: true,
        notes: listNotes(root).length,
        hasSpec: !!readNoteFile(root, SPEC_PATH),
        obsidian: isObsidianVault(root),
        opensInObsidian: insideObsidian(root),
      };
    } catch (error) {
      return { ...unavailable, error: (error as Error).message };
    }
  }

  function vaultTarget(selection: VaultSelection | undefined) {
    if (selection?.create !== true) return String(selection?.vaultPath ?? "").trim();

    const { parentDir = defaultVaultParent, name = defaultVaultName } = selection;
    if (typeof name !== "string" || !isWindowsPathName(name))
      throw new NoteFileError(400, "文件夹名无效");
    if (typeof parentDir !== "string" || !parentDir.trim())
      throw new NoteFileError(400, "请选择上级文件夹");
    const parent = expandHomePath(parentDir);
    if (!isAbsolute(parent) || (process.platform === "win32" && parse(parent).root.length === 1))
      throw new NoteFileError(400, "请输入上级文件夹的完整路径");
    if (selection.parentDir !== undefined) checkVault(parent);
    return join(parent, name);
  }

  function previewVault(selection: VaultSelection | undefined): VaultPreview {
    const vaultPath = vaultTarget(selection);
    if (!vaultPath) throw new NoteFileError(400, "请选择笔记库文件夹");
    paths.checkVaultPath?.(vaultPath);
    if (selection?.create === true && !lstatSync(vaultPath, { throwIfNoEntry: false }))
      return { vaultPath, exists: false, obsidian: false };
    const root = checkVault(vaultPath);
    return { vaultPath, exists: true, obsidian: isObsidianVault(root) };
  }

  app.get("/api/notes/settings", vaultInfo);
  app.post<{ Body: VaultSelection }>("/api/notes/settings/preview", async ({ body }, reply) => {
    try {
      return previewVault(body);
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });
  app.put<{ Body: VaultSelection }>("/api/notes/settings", async ({ body }, reply) => {
    let path: string;
    try {
      if (body?.create === true) {
        const target = previewVault(body);
        path = target.vaultPath;
        if (!target.exists) {
          try {
            mkdirSync(path, { recursive: body.parentDir === undefined });
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          }
          checkVault(path);
        }
      } else {
        path = vaultTarget(body);
        if (path) {
          const root = checkVault(path);
          paths.checkVaultPath?.(root);
        }
      }
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
    await settings.set("notes.vaultPath", path);
    await active().catch((error) => app.log.warn({ err: error }, "无法切换笔记库"));
    changed("notes");
    return vaultInfo();
  });
  app.get("/api/notes/list", async (_req, reply) => {
    try {
      return listNotes(writableVault(database));
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });
  app.post<{ Body: { path?: string } }>("/api/notes/open", async (req, reply) => {
    try {
      const root = writableVault(database);
      const raw = String(req.body?.path ?? "");
      const path = raw ? vaultRelative(/\.md$/i.test(raw) ? raw : `${raw}.md`) : "";
      const query = path
        ? `path=${encodeURIComponent(vaultFile(root, path))}`
        : `vault=${encodeURIComponent(basename(root))}`;
      const url = `obsidian://open?${query}`;
      openExternal?.(url);
      return { url, opened: !!openExternal };
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  app.get("/api/notes/tree", async (): Promise<NoteTree | null> => {
    const vault = await active();
    if (!vault) return null;
    return {
      id: vault.index.id,
      name: vault.name,
      kind: vault.configured ? (isObsidianVault(vault.index.root) ? "Obsidian" : "文件夹") : "内置",
      paths: vault.index
        .rows()
        .map((note) => note.path)
        .sort((a, b) => a.localeCompare(b, "zh")),
    };
  });

  app.get<{ Querystring: VaultQuery }>("/api/notes/document", async ({ query }) => {
    const { root } = await requireIndex(query.vault);
    const path = vaultRelative(query.path);
    const file = readNoteFile(root, path);
    return file ? document(path, file) : null;
  });

  app.put<{ Body: WriteBody }>("/api/notes/document", async ({ body }) => {
    const vault = await requireIndex(body?.vault);
    const path = vaultRelative(body.path);
    if (typeof body.body !== "string") throw new NoteFileError(400, "缺少笔记正文");
    const current = currentFile(vault.root, path, revision(body.version));
    const { prefix } = splitNoteSource(current.text);
    const text = noteSourceWithBody(prefix, body.body);
    // 保留 YAML 的确切字节，仅将正文和新增的分隔换行换回原文件风格。
    const source = prefix + noteNewlines(text.slice(prefix.length), current.text);
    const saved =
      source === current.text ? current : atomicNoteWrite(vault.root, path, source, current);
    vault.update();
    return document(path, saved);
  });

  app.post<{ Body: { vault: string; path: string; source?: string; unique?: boolean } }>(
    "/api/notes/document",
    async ({ body }) => {
      const vault = await requireIndex(body?.vault);
      const path = vaultRelative(body.path);
      if (body.source !== undefined && typeof body.source !== "string")
        throw new NoteFileError(400, "笔记内容格式无效");
      for (let n = 1; n <= (body.unique ? 999 : 1); n++) {
        const next = n === 1 ? path : inDir(noteDir(path), `${noteTitle(path)} ${n}`);
        try {
          const file = atomicNoteWrite(vault.root, next, body.source ?? "", null);
          vault.update();
          return document(next, file);
        } catch (error) {
          if (!(body.unique && error instanceof NoteFileError && error.statusCode === 409))
            throw error;
        }
      }
      throw new NoteFileError(409, "找不到可用的笔记名");
    },
  );

  app.post<{ Body: WriteBody }>("/api/notes/rename", async ({ body }): Promise<NoteRename> => {
    const vault = await requireIndex(body?.vault);
    const from = vaultRelative(body.path);
    const to = inDir(noteDir(from), newName(body.name));
    const file = currentFile(vault.root, from, revision(body.version));
    if (from === to) return { note: document(from, file), undo: "", links: 0 };
    checkNoteDestination(vault.root, from, to);
    vault.refresh();
    const rows = vault.rows();
    const paths = rows.map((note) => note.path);
    const before = noteResolver(paths);
    const after = noteResolver([...paths.filter((path) => path !== from), to]);
    const changes: Change[] = [];
    let links = 0;
    for (const row of rows) {
      if (
        !row.links ||
        !(JSON.parse(row.links) as string[]).some((link) => before(row.path, link) === from)
      )
        continue;
      const original = currentFile(vault.root, row.path, { hash: row.hash, mtime: row.mtime });
      const parts = splitNoteSource(original.text);
      let text = parts.body;
      for (const link of parseWikiLinks(parts.body).reverse()) {
        if (!link.path || before(row.path, link.path) !== from) continue;
        const short = noteTitle(to);
        const hadSuffix = /\.md$/i.test(link.path);
        const raw = text.slice(link.from, link.to);
        const offset = raw.indexOf("[[") + 2;
        const start = offset + (raw.slice(offset).match(/^\s*/)?.[0].length ?? 0);
        const source = row.path === from ? to : row.path;
        const full = hadSuffix ? to : to.replace(/\.md$/i, "");
        const relative = posix.relative(noteDir(source) || ".", full);
        const explicit = relative.startsWith("../") ? relative : `./${relative}`;
        const previous = link.path.replace(/\\/g, "/");
        const candidate =
          !previous.includes("/") && after(source, short) === to
            ? `${short}${hadSuffix ? ".md" : ""}`
            : full;
        const dest =
          previous.startsWith("./") || previous.startsWith("../") || after(source, candidate) !== to
            ? explicit
            : candidate;
        text =
          text.slice(0, link.from + start) +
          dest +
          text.slice(link.from + start + link.path.length);
        links++;
      }
      if (text !== parts.body)
        changes.push({ path: row.path, before: original, text: parts.prefix + text });
    }
    try {
      const result = applyRename(vault.root, from, to, file.version, changes);
      const id = randomUUID();
      renames.set(id, { id, from: to, to: from, ...result });
      const oldest = renames.keys().next().value;
      if (renames.size > 3 && oldest) renames.delete(oldest);
      return { note: document(to, currentFile(vault.root, to, result.version)), undo: id, links };
    } finally {
      vault.update();
    }
  });

  app.post<{ Body: { vault: string; undo: string } }>(
    "/api/notes/rename/undo",
    async ({ body }) => {
      const vault = await requireIndex(body?.vault);
      const undo = renames.get(body.undo);
      if (!undo) throw new NoteFileError(409, "这次改名已无法撤销");
      try {
        const result = applyRename(vault.root, undo.from, undo.to, undo.version, undo.changes);
        renames.delete(undo.id);
        return document(undo.to, currentFile(vault.root, undo.to, result.version));
      } finally {
        vault.update();
      }
    },
  );

  app.delete<{ Body: WriteBody }>("/api/notes/document", async ({ body }) => {
    const vault = await requireIndex(body?.vault);
    const path = vaultRelative(body.path);
    moveNoteFile(vault.root, path, `.trash/${randomUUID()}/${path}`, revision(body.version), true);
    vault.update();
    return { ok: true };
  });

  app.get<{ Querystring: { vault: string; q: string } }>("/api/notes/search", async ({ query }) =>
    (await requireIndex(query.vault)).search(
      typeof query.q === "string" ? query.q.slice(0, 300) : "",
    ),
  );
  app.get<{ Querystring: VaultQuery }>("/api/notes/backlinks", async ({ query }) =>
    (await requireIndex(query.vault)).backlinks(vaultRelative(query.path)),
  );

  app.get<{ Querystring: VaultQuery & { candidate?: string | string[]; wiki?: string } }>(
    "/api/notes/image",
    async ({ query }, reply) => {
      const vault = await requireIndex(query.vault);
      const path = vaultRelative(query.path, false);
      const type = imageTypes.get(extname(path).toLowerCase());
      if (!type) throw new NoteFileError(404, "找不到图片");
      const alternatives = (Array.isArray(query.candidate) ? query.candidate : [query.candidate])
        .filter((candidate): candidate is string => typeof candidate === "string")
        .slice(0, 2)
        .map((name) => vaultRelative(name, false));
      const asset =
        query.wiki === "1" && !path.includes("/") ? vault.uniqueAttachment(path) : undefined;
      const candidates = [...new Set([path, ...alternatives, ...(asset ? [asset] : [])])];
      let found: ReturnType<typeof readVaultFile> = null;
      for (const candidate of candidates) {
        if (extname(candidate).toLowerCase() !== extname(path).toLowerCase()) continue;
        found = readVaultFile(vault.root, candidate, false, 32 * 1024 * 1024);
        if (found) break;
      }
      if (!found) throw new NoteFileError(404, "找不到图片");
      return reply
        .type(type)
        .headers({
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "content-security-policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'",
        })
        .send(found.buffer);
    },
  );
}
