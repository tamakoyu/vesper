import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { TextDecoder } from "node:util";

const privateDirs = new Set([".obsidian", ".trash", ".git", "node_modules"]);
export const skippedNoteEntry = (name: string) =>
  name.startsWith(".") || privateDirs.has(name.toLowerCase());

export class NoteFileError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

export const missingFile = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

const FILE_ERRORS: Record<string, string> = {
  EACCES: "没有权限读写笔记库里的这个位置",
  EPERM: "没有权限读写笔记库里的这个位置",
  EROFS: "笔记库所在的磁盘是只读的",
  ENOSPC: "磁盘空间不够",
  EBUSY: "文件正被别的程序占用，关掉后再试",
  ENAMETOOLONG: "笔记的名字太长，改短再试",
  ENOENT: "笔记库里的文件夹或文件不见了，重新打开笔记库再试",
  EIO: "磁盘读写出错，检查笔记库所在的磁盘",
};
/** 系统的文件错误换成看得懂的话，错误码留在括号里方便排查 */
export function noteErrorText(error: unknown) {
  const { code, message } = error as NodeJS.ErrnoException;
  const text = code && FILE_ERRORS[code];
  return text ? `${text}（${code}）` : message;
}

export function vaultRelative(relative: string, markdown = true) {
  if (typeof relative !== "string") throw new NoteFileError(400, "缺少笔记路径");
  const path = relative.replace(/\\/g, "/");
  if (
    path
      .split("/")
      .some(
        (name) =>
          !name ||
          name === "." ||
          name === ".." ||
          /[:<>*"|?]/.test(name) ||
          [...name].some((char) => char.charCodeAt(0) < 32) ||
          (process.platform === "win32" &&
            (/[. ]$/.test(name) ||
              /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name))),
      )
  )
    throw new NoteFileError(400, `路径跑出了笔记库或包含无效字符：${relative}`);
  if (path.split("/").some(skippedNoteEntry))
    throw new NoteFileError(400, "不能访问笔记库的隐藏目录或文件");
  if (markdown && !/\.md$/i.test(path))
    throw new NoteFileError(400, `只能写 .md 笔记：${relative}`);
  return path;
}

/** root 必须是已选仓库的真实路径。隐藏的 .trash 只能由内部移动逻辑访问。 */
export function vaultFile(root: string, relative: string, allowTrash = false) {
  const path =
    allowTrash && relative.startsWith(".trash/")
      ? `.trash/${vaultRelative(relative.slice(7), false)}`
      : vaultRelative(relative, false);
  let current = resolve(root);
  try {
    if (realpathSync(current) !== current)
      throw new NoteFileError(409, "笔记库位置已变更，请重新打开");
  } catch (error) {
    if (missingFile(error)) throw new NoteFileError(404, "笔记库文件夹不存在");
    throw error;
  }
  const parts = path.split("/");
  for (const [index, name] of parts.entries()) {
    current = join(current, name);
    const st = lstatSync(current, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) throw new NoteFileError(400, "不能通过符号链接访问笔记库");
    if (st && (index < parts.length - 1 ? !st.isDirectory() : !st.isFile()))
      throw new NoteFileError(400, "笔记路径不是普通文件");
    if (!st) return join(current, ...parts.slice(index + 1));
  }
  return current;
}

export function* vaultNotes(root: string, dir = "", markdownOnly = true): Generator<string> {
  const directory = join(root, dir);
  if (realpathSync(directory) !== directory)
    throw new NoteFileError(409, "笔记库目录位置变更，请重新扫描");
  const entries = readdirSync(directory, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    if (skippedNoteEntry(entry.name)) continue;
    const path = dir ? `${dir}/${entry.name}` : entry.name;
    // POSIX 可以有反斜杠文件名，API 中反斜杠表示路径分隔符。
    if (entry.name.includes("\\")) continue;
    try {
      vaultRelative(path, false);
    } catch (error) {
      if (error instanceof NoteFileError) continue;
      throw error;
    }
    if (entry.isDirectory()) {
      try {
        yield* vaultNotes(root, path, markdownOnly);
      } catch (error) {
        if (!missingFile(error)) throw error;
      }
    } else if (entry.isFile() && (!markdownOnly || /\.md$/i.test(entry.name))) yield path;
  }
}

export interface NoteVersion {
  mtime: number;
  hash: string;
}

export interface NoteFile {
  text: string;
  version: NoteVersion;
  size: number;
  ctime: number;
  mode: number;
}

const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function readVaultFile(root: string, path: string, allowTrash = false, maxBytes = Infinity) {
  const file = vaultFile(root, path, allowTrash);
  try {
    const fd = openSync(
      file,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    try {
      const before = fstatSync(fd);
      if (!before.isFile()) throw new NoteFileError(400, "笔记路径不是普通文件");
      if (before.size > maxBytes) throw new NoteFileError(413, "文件太大");
      const buffer = readFileSync(fd);
      const after = fstatSync(fd);
      if (
        before.mtimeMs !== after.mtimeMs ||
        before.ctimeMs !== after.ctimeMs ||
        buffer.length !== after.size
      )
        throw new NoteFileError(409, "文件正在被修改，请重试");
      return { buffer, stat: after };
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (missingFile(error)) return null;
    throw error;
  }
}

export function readNoteFile(root: string, path: string, allowTrash = false): NoteFile | null {
  const result = readVaultFile(root, path, allowTrash);
  if (!result) return null;
  const { buffer, stat } = result;
  let text: string;
  try {
    text = utf8.decode(buffer);
  } catch {
    throw new NoteFileError(422, "笔记须使用 UTF-8 编码");
  }
  return {
    text,
    version: { mtime: stat.mtimeMs, hash: hash(buffer) },
    size: stat.size,
    ctime: stat.ctimeMs,
    mode: stat.mode,
  };
}

export function sameNoteVersion(a: NoteVersion | null, b: NoteVersion | null) {
  return a?.mtime === b?.mtime && a?.hash === b?.hash;
}

/**
 * exFAT、部分网盘不支持硬链接。先独占建一个空文件占住名字，再改名换掉它，
 * 同样不会覆盖已有的笔记，修改时间也不变。
 */
function renameWithoutLink(source: string, target: string) {
  try {
    closeSync(openSync(target, "wx"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new NoteFileError(409, "已经有同名的笔记");
    throw error;
  }
  const placeholder = () => {
    const st = lstatSync(target, { throwIfNoEntry: false });
    return !!st?.isFile() && st.size === 0;
  };
  try {
    if (!placeholder()) throw new NoteFileError(409, "已经有同名的笔记");
    renameSync(source, target);
  } catch (error) {
    if (placeholder()) unlinkSync(target);
    throw error;
  }
}

/** 临时文件与目标同目录。提交时重新检查；新建用独占链接发布，避免覆盖同步软件刚创建的文件。 */
function stageFile(
  root: string,
  path: string,
  text: string | Uint8Array,
  current: NoteFile | null,
) {
  const target = vaultFile(root, path);
  mkdirSync(dirname(target), { recursive: true });
  vaultFile(root, path);
  const temporary = join(dirname(target), `.vesper-${randomUUID()}.tmp`);
  const discard = () => {
    try {
      unlinkSync(temporary);
    } catch (error) {
      if (!missingFile(error)) throw error;
    }
  };
  try {
    writeFileSync(temporary, text, {
      flag: "wx",
      mode: current ? current.mode & 0o777 : 0o666,
      flush: true,
    });
    if (current) chmodSync(temporary, current.mode & 0o777);
  } catch (error) {
    discard();
    throw error;
  }
  function publish() {
    try {
      linkSync(temporary, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST")
        throw new NoteFileError(409, "已经有同名的笔记");
      renameWithoutLink(temporary, target);
    }
  }
  return { temporary, target, discard, publish };
}

/** 图片也用同目录临时文件、复查路径和独占发布。已有的普通文件始终保留。 */
export function addNoteImage(root: string, path: string, data: Uint8Array) {
  const exists = () => !!lstatSync(vaultFile(root, path), { throwIfNoEntry: false });
  if (exists()) return;
  const staged = stageFile(root, path, data, null);
  try {
    if (!exists()) staged.publish();
  } catch (error) {
    if (!(error instanceof NoteFileError && error.statusCode === 409 && exists())) throw error;
  } finally {
    staged.discard();
  }
}

export function stageNoteWrite(root: string, path: string, text: string, current: NoteFile | null) {
  const { temporary, target, discard, publish } = stageFile(root, path, text, current);
  const tempStat = statSync(temporary);
  const saved: NoteFile = {
    text,
    size: tempStat.size,
    ctime: tempStat.ctimeMs,
    mode: tempStat.mode,
    version: { mtime: tempStat.mtimeMs, hash: hash(Buffer.from(text)) },
  };
  return {
    discard,
    commit() {
      const fresh = readNoteFile(root, path);
      if (!sameNoteVersion(fresh?.version ?? null, current?.version ?? null))
        throw new NoteFileError(409, "笔记在外面被改过，请先处理冲突");
      if (current) renameSync(temporary, target);
      else publish();
      return saved;
    },
  };
}

export function atomicNoteWrite(
  root: string,
  path: string,
  text: string,
  current: NoteFile | null,
) {
  const staged = stageNoteWrite(root, path, text, current);
  try {
    return staged.commit();
  } finally {
    staged.discard();
  }
}

/** 按原文件的主要换行风格写入，正文之外的字节由调用方原样拼回。 */
export function noteNewlines(text: string, original: string) {
  const crlf = original.match(/\r\n/g)?.length ?? 0;
  const lf = (original.match(/\n/g)?.length ?? 0) - crlf;
  return text.replace(/\r\n?|\n/g, crlf > lf ? "\r\n" : "\n");
}

export function checkNoteDestination(root: string, from: string, to: string, toTrash = false) {
  const target = vaultFile(root, to, toTrash);
  const existing = lstatSync(target, { throwIfNoEntry: false });
  if (!existing) return false;
  const source = vaultFile(root, from, true);
  const original = lstatSync(source, { throwIfNoEntry: false });
  // 大小写不敏感的文件系统上，改成只有大小写差异的新名字仍指向原文件。
  if (
    dirname(source) === dirname(target) &&
    original?.ino === existing.ino &&
    original.dev === existing.dev &&
    !readdirSync(dirname(target)).includes(basename(target))
  )
    return true;
  throw new NoteFileError(409, "已经有同名的笔记");
}

export function moveNoteFile(
  root: string,
  from: string,
  to: string,
  expected: NoteVersion,
  toTrash = false,
) {
  const source = vaultFile(root, from, true);
  const target = vaultFile(root, to, toTrash);
  const caseOnly = checkNoteDestination(root, from, to, toTrash);
  mkdirSync(dirname(target), { recursive: true });
  vaultFile(root, to, toTrash);
  const current = readNoteFile(root, from, true);
  if (!sameNoteVersion(current?.version ?? null, expected))
    throw new NoteFileError(409, "笔记在外面被改过，请先处理冲突");
  if (caseOnly) {
    // 同一文件在别名路径上已存在，直接 rename 可由文件系统完成大小写改名。
    renameSync(source, target);
    return;
  }
  // 普通 rename 会覆盖竞态创建的同名文件。独占链接成功后，再移除旧名字。
  const original = lstatSync(source);
  try {
    linkSync(source, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new NoteFileError(409, "已经有同名的笔记");
    renameWithoutLink(source, target);
    return;
  }
  try {
    const fromStat = lstatSync(vaultFile(root, from, true));
    const toStat = lstatSync(vaultFile(root, to, toTrash));
    const linked = readNoteFile(root, to, toTrash);
    if (
      fromStat.ino !== toStat.ino ||
      fromStat.dev !== toStat.dev ||
      !sameNoteVersion(linked?.version ?? null, expected)
    )
      throw new NoteFileError(409, "笔记在移动时被修改，请重试");
    unlinkSync(source);
  } catch (error) {
    const published = lstatSync(vaultFile(root, to, toTrash), { throwIfNoEntry: false });
    if (
      published?.ino === original.ino &&
      published.dev === original.dev &&
      lstatSync(vaultFile(root, from, true), { throwIfNoEntry: false })?.ino === original.ino
    )
      unlinkSync(target);
    throw error;
  }
}
