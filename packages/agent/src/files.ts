/**
 * 会话里的图片（卷子照片、手写、拍照作答）：存在数据目录的 files/uploads 下，消息里只记相对路径。
 * 交给模型时读出来转成 base64（主模型本身能看图，不另走视觉模型，见 plan.md 决定记录）。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, normalize, sep } from "node:path";
import { newId } from "@vesper/core";

export const IMAGE_TYPES: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
};

export interface ImageRef {
  /** 相对数据目录 files/ 的路径，比如 uploads/01a2….jpg */
  path: string;
  mime: string;
}

/** 单张图片最大 12 MB（前端会先缩到长边 2400 像素以内，通常一两百 KB） */
export const MAX_IMAGE_BYTES = 12 * 1024 * 1024;

export function saveImage(
  filesDir: string,
  data: Buffer,
  mime: string,
  now = Date.now(),
): ImageRef {
  const ext = IMAGE_TYPES[mime];
  if (!ext) throw new Error("只支持 JPG、PNG、WebP、GIF 图片");
  if (!data.length) throw new Error("图片是空的");
  if (data.length > MAX_IMAGE_BYTES) throw new Error("图片太大了（超过 12 MB）");
  mkdirSync(join(filesDir, "uploads"), { recursive: true });
  const path = `uploads/${newId(now)}.${ext}`;
  writeFileSync(join(filesDir, path), data);
  return { path, mime };
}

/** 相对路径 → 绝对路径；不允许跑出 files 目录 */
export function resolveFile(filesDir: string, rel: string): string | null {
  const root = normalize(filesDir + sep);
  const full = normalize(join(filesDir, rel));
  return full.startsWith(root) ? full : null;
}

/** 检查学生发来的图片引用：必须是已经上传、在 uploads 下、格式认得的 */
export function checkImages(filesDir: string | undefined, refs: unknown): ImageRef[] {
  if (!Array.isArray(refs) || !refs.length) return [];
  if (!filesDir) throw new Error("没有配置文件目录，不能发图片");
  if (refs.length > 12) throw new Error("一次最多 12 张图片");
  return refs.map((r) => {
    const { path, mime } = (r ?? {}) as Partial<ImageRef>;
    const full = typeof path === "string" ? resolveFile(filesDir, path) : null;
    if (!full || !path?.startsWith("uploads/") || !mime || !IMAGE_TYPES[mime] || !existsSync(full))
      throw new Error("图片找不到了，重新选一次");
    return { path, mime };
  });
}

export function readImageBase64(filesDir: string | undefined, path: string): string | null {
  const full = filesDir ? resolveFile(filesDir, path) : null;
  if (!full || !existsSync(full)) return null;
  return readFileSync(full).toString("base64");
}

/* ───────── 文本附件（txt / md / csv）：交给模型时把内容放进消息 ───────── */

export const TEXT_TYPES: Record<string, string> = {
  "text/plain": "txt",
  "text/markdown": "md",
  "text/csv": "csv",
};
/** 文本附件最大 1 MB；交给模型时最多放 40000 字 */
export const MAX_TEXT_BYTES = 1024 * 1024;
const MAX_TEXT_CHARS = 40000;

export interface FileRef {
  path: string;
  mime: string;
  /** 原来的文件名（显示用） */
  name: string;
}

const cleanName = (n: unknown) =>
  String(n ?? "")
    .replace(/[\\/\0]/g, "_")
    .trim()
    .slice(0, 120) || "附件";

export function saveTextFile(
  filesDir: string,
  data: Buffer,
  mime: string,
  name: string,
  now = Date.now(),
): FileRef {
  const ext = TEXT_TYPES[mime];
  if (!ext) throw new Error("附件只支持图片和 txt / md / csv 文本文件");
  if (!data.length) throw new Error("文件是空的");
  if (data.length > MAX_TEXT_BYTES) throw new Error("文本文件太大了（超过 1 MB）");
  if (data.includes(0)) throw new Error("这不像文本文件");
  mkdirSync(join(filesDir, "uploads"), { recursive: true });
  const path = `uploads/${newId(now)}.${ext}`;
  writeFileSync(join(filesDir, path), data);
  return { path, mime, name: cleanName(name) };
}

/** 检查学生发来的文本附件引用：已经上传、在 uploads 下、格式认得 */
export function checkFiles(filesDir: string | undefined, refs: unknown): FileRef[] {
  if (!Array.isArray(refs) || !refs.length) return [];
  if (!filesDir) throw new Error("没有配置文件目录，不能发附件");
  if (refs.length > 6) throw new Error("一次最多 6 个文本附件");
  return refs.map((r) => {
    const { path, mime, name } = (r ?? {}) as Partial<FileRef>;
    const full = typeof path === "string" ? resolveFile(filesDir, path) : null;
    if (!full || !path?.startsWith("uploads/") || !mime || !TEXT_TYPES[mime] || !existsSync(full))
      throw new Error("附件找不到了，重新选一次");
    return { path, mime, name: cleanName(name) };
  });
}

export function readTextFile(filesDir: string | undefined, path: string): string | null {
  const full = filesDir ? resolveFile(filesDir, path) : null;
  if (!full || !existsSync(full)) return null;
  const t = readFileSync(full, "utf8");
  return t.length > MAX_TEXT_CHARS
    ? `${t.slice(0, MAX_TEXT_CHARS)}\n…（后面还有 ${t.length - MAX_TEXT_CHARS} 字没放进来）`
    : t;
}
