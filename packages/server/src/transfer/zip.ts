import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  createReadStream,
  createWriteStream,
  openSync,
  readSync,
  statfsSync,
  statSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { Readable, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { crc32, createDeflateRaw, createInflateRaw } from "node:zlib";
import { isWindowsPathName } from "@vesper/core/platform-paths";
export class TransferError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}
export function check(condition: unknown, message = "迁移文件损坏或格式不正确"): asserts condition {
  if (!condition) throw new TransferError(message);
}
export const LIMIT = 0xffffffff - 1;
export const MAX_MANIFEST = 24 * 1024 * 1024;
export const MAX_SECRET = 1024 * 1024;
const tooLarge = "迁移文件或解压总量超过 4 GB，请缩小笔记库后重试";
export const tooMany = "迁移文件超过 65535 项，无法处理";
export function sizeLimit(size: number) {
  check(Number.isSafeInteger(size) && size >= 0 && size <= LIMIT, tooLarge);
}
export function space(path: string, required: number) {
  const { bavail, bsize } = statfsSync(path);
  check(
    bavail * bsize >= required + 16 * 1024 * 1024,
    `磁盘空间不足，至少需要 ${Math.ceil(required / 1048576) + 16} MB 可用空间`,
  );
}
export function safePath(name: string, windows = process.platform === "win32") {
  check(
    !name.includes("\\") && !name.includes("\0") && Buffer.byteLength(name) <= 4096,
    "迁移文件中有不安全的路径",
  );
  for (const part of name.split("/")) {
    if (windows)
      check(isWindowsPathName(part) && part.length <= 255, `Windows 不支持此文件名：${name}`);
    check(
      part && part !== "." && part !== ".." && !/^[a-z]:/i.test(part),
      `迁移文件中有不安全的路径：${name}`,
    );
  }
}
export const imageFile = (name: string) =>
  /\.(?:png|jpe?g|webp|avif|heic|gif|bmp|tiff?|ico)$/i.test(name);
export type FileInfo = { path: string; size: number; sha256: string };
type Entry = {
  path: string;
  size: number;
  start: number;
  compressed: number;
  crc: number;
  method: number;
};

// 写到普通文件，流结束后回填本地头。内存中只留目录和正在处理的块。
export async function writeArchive(
  path: string,
  signal: AbortSignal,
  build: (
    add: (name: string, source: string | Buffer, size: number) => Promise<FileInfo>,
  ) => Promise<void>,
) {
  const out = await open(path, "wx", 0o600);
  let offset = 0,
    total = 0,
    centralBytes = 0;
  const entries: Buffer[] = [];
  async function write(buf: Buffer, pos?: number) {
    const at = pos ?? offset;
    sizeLimit(at + buf.length);
    let n = 0;
    while (n < buf.length) {
      const { bytesWritten } = await out.write(buf, n, buf.length - n, at + n);
      check(bytesWritten, "迁移文件写入失败");
      n += bytesWritten;
    }
    if (pos === undefined) offset += n;
  }
  try {
    await build(async (name, source, size) => {
      signal.throwIfAborted();
      safePath(name, false);
      total += size;
      sizeLimit(total);
      check(entries.length < 65535, tooMany);
      const encoded = Buffer.from(name),
        start = offset,
        method = imageFile(name) ? 0 : 8;
      centralBytes += 46 + encoded.length;
      check(centralBytes <= MAX_MANIFEST, "文件目录过大");
      const head = Buffer.alloc(30);
      head.writeUInt32LE(0x04034b50);
      head.writeUInt16LE(20, 4);
      head.writeUInt16LE(0x800, 6);
      head.writeUInt16LE(method, 8);
      head.writeUInt16LE(33, 12);
      head.writeUInt32LE(size, 22);
      head.writeUInt16LE(encoded.length, 26);
      await write(head);
      await write(encoded);
      const dataStart = offset;
      const hash = createHash("sha256");
      let bytes = 0,
        crc = 0;
      const input =
        typeof source === "string"
          ? (
              await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
            ).createReadStream()
          : Readable.from([source]);
      const meter = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          bytes += chunk.length;
          if (bytes > size) return cb(new TransferError("文件正在变化，请重新导出"));
          hash.update(chunk);
          crc = crc32(chunk, crc);
          cb(null, chunk);
        },
      });
      const sink = new Writable({
        write(chunk: Buffer, _enc, cb) {
          write(chunk).then(() => cb(), cb);
        },
      });
      if (method) await pipeline(input, meter, createDeflateRaw(), sink, { signal });
      else await pipeline(input, meter, sink, { signal });
      check(bytes === size, "文件正在变化，请重新导出");
      head.writeUInt32LE(crc, 14);
      head.writeUInt32LE(offset - dataStart, 18);
      await write(head, start);
      const central = Buffer.alloc(46 + encoded.length);
      central.writeUInt32LE(0x02014b50);
      central.writeUInt16LE(20, 4);
      head.copy(central, 6, 4);
      central.writeUInt32LE(start, 42);
      encoded.copy(central, 46);
      entries.push(central);
      return { path: name, size, sha256: hash.digest("hex") };
    });
    const start = offset;
    for (const buf of entries) await write(buf);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(offset - start, 12);
    end.writeUInt32LE(start, 16);
    await write(end);
    await out.sync();
  } finally {
    await out.close();
  }
}

// v1 只生成单卷、无扩展字段、无数据描述符的 ZIP。逐项核对两份头和连续区间，拒绝隐藏条目。
export function directory(file: string) {
  const size = statSync(file).size;
  sizeLimit(size);
  const fd = openSync(file, "r");
  function read(pos: number, length: number) {
    check(pos >= 0 && pos + length <= size);
    const buf = Buffer.alloc(length);
    check(readSync(fd, buf, 0, length, pos) === length);
    return buf;
  }
  try {
    const end = read(size - 22, 22);
    check(
      end.readUInt32LE() === 0x06054b50 && end.readUInt32LE(4) === 0 && end.readUInt16LE(20) === 0,
    );
    const count = end.readUInt16LE(10),
      base = end.readUInt32LE(16);
    check(
      !(size >= 42 && read(size - 42, 4).readUInt32LE() === 0x07064b50) &&
        base !== 0xffffffff &&
        end.readUInt32LE(12) !== 0xffffffff,
      "迁移文件超过 4 GB 或 65535 项，暂不支持 ZIP64",
    );
    check(
      count === end.readUInt16LE(8) &&
        base + end.readUInt32LE(12) === size - 22 &&
        end.readUInt32LE(12) <= MAX_MANIFEST,
    );
    const entries = new Map<string, Entry>();
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    let p = base,
      next = 0,
      total = 0;
    for (let i = 0; i < count; i++) {
      const h = read(p, 46),
        length = h.readUInt16LE(28),
        method = h.readUInt16LE(10);
      check(
        h.readUInt32LE() === 0x02014b50 &&
          h.readUInt16LE(8) === 0x800 &&
          (method === 0 || method === 8),
      );
      check(
        h.readUInt32LE(30) === 0 &&
          h.readUInt16LE(34) === 0 &&
          h.readUInt32LE(42) === next &&
          length <= 4096,
      );
      const mode = h.readUInt16LE(40) & 0xf000;
      check(
        (mode === 0 || mode === 0x8000) && !(h.readUInt32LE(38) & 0x410),
        "迁移文件不能包含符号链接或特殊文件",
      );
      const raw = read(p + 46, length),
        path = decoder.decode(raw);
      safePath(path);
      check(!entries.has(path), "迁移文件含重复路径");
      const local = read(next, 30);
      check(
        local.readUInt32LE() === 0x04034b50 &&
          local.subarray(4).equals(h.subarray(6, 32)) &&
          read(next + 30, length).equals(raw),
      );
      const start = next + 30 + length,
        compressed = h.readUInt32LE(20),
        bytes = h.readUInt32LE(24);
      total += bytes;
      sizeLimit(total);
      check((method === 8 ? compressed > 0 : compressed === bytes) && start + compressed <= base);
      entries.set(path, { path, size: bytes, compressed, start, method, crc: h.readUInt32LE(16) });
      next = start + compressed;
      p += 46 + length;
    }
    check(next === base && p === size - 22);
    return { entries, total };
  } finally {
    closeSync(fd);
  }
}

export async function extract(
  file: string,
  e: Entry,
  dest: string | undefined,
  signal: AbortSignal,
  sha256?: string,
  progress?: (bytes: number) => void,
) {
  const src = e.compressed
    ? createReadStream(file, { start: e.start, end: e.start + e.compressed - 1 })
    : Readable.from([]);
  const hash = createHash("sha256");
  let bytes = 0,
    crc = 0;
  const verify = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      bytes += chunk.length;
      if (bytes > e.size) return cb(new TransferError("解压大小与清单不符"));
      crc = crc32(chunk, crc);
      hash.update(chunk);
      progress?.(chunk.length);
      cb(null, chunk);
    },
  });
  const chunks: Buffer[] = [];
  if (!dest) check(e.path === "manifest.json" && e.size <= MAX_MANIFEST);
  const sink = dest
    ? createWriteStream(dest, { flags: "wx", mode: 0o600, flush: true })
    : new Writable({
        write(chunk, _enc, cb) {
          chunks.push(chunk);
          cb();
        },
      });
  if (e.method) {
    const inflate = createInflateRaw();
    await pipeline(src, inflate, verify, sink, { signal });
    check(inflate.bytesWritten === e.compressed);
  } else await pipeline(src, verify, sink, { signal });
  check(
    bytes === e.size && crc === e.crc && (!sha256 || hash.digest("hex") === sha256),
    "迁移文件校验失败",
  );
  return Buffer.concat(chunks);
}
