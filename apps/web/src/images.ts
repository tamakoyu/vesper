/**
 * 图片：上传前在浏览器里缩到长边 2400 像素以内、转成 JPEG（手机照片动辄几 MB，模型也用不到那么大），
 * 再原样字节 POST /api/files，拿回存放路径。显示用 fileUrl。
 */
import {
  authHeaders,
  isLanClient,
  lanReload,
  readApiResponse,
  resourceToken,
  withRequestTimeout,
} from "./api.ts";

export interface ImageRef {
  path: string;
  mime: string;
}

const MAX_SIDE = 2400;

export const fileUrl = (path: string) =>
  `/api/files/${path.split("/").map(encodeURIComponent).join("/")}${resourceToken()}`;

/** 照片 → 缩小的 JPEG；手写板这种本来就小的 PNG 原样交 */
export async function prepareImage(file: Blob): Promise<Blob> {
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(file);
  } catch {
    throw new Error("这张图打不开，换成 JPG 或 PNG 再试");
  }
  const scale = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
  if (file.type === "image/png" && scale === 1 && file.size < 2_000_000) {
    bmp.close();
    return file;
  }
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bmp.width * scale);
  canvas.height = Math.round(bmp.height * scale);
  const g = canvas.getContext("2d");
  if (!g) throw new Error("浏览器不支持画布");
  // JPEG 没有透明：先铺白底，免得透明的地方变黑
  g.fillStyle = "#fff"; // theme-ok: 压缩照片的白底
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  bmp.close();
  return new Promise((ok, no) =>
    canvas.toBlob((b) => (b ? ok(b) : no(new Error("图片转换失败"))), "image/jpeg", 0.88),
  );
}

export async function uploadImage(file: Blob, timeoutMs?: number): Promise<ImageRef> {
  const release = isLanClient ? lanReload.blockWhile(() => true) : undefined;
  try {
    const upload = async (signal?: AbortSignal) => {
      const blob = await prepareImage(file);
      signal?.throwIfAborted();
      const res = await fetch("/api/files", {
        method: "POST",
        headers: { ...authHeaders(), "content-type": blob.type || "image/jpeg" },
        body: blob,
        ...(signal ? { signal } : {}),
      });
      return readApiResponse<ImageRef>(res, "上传");
    };
    return await (timeoutMs ? withRequestTimeout(timeoutMs, "上传", upload) : upload());
  } finally {
    release?.();
  }
}

/** 从粘贴 / 拖进来的东西里挑出图片文件 */
export function imagesFrom(list: DataTransfer | FileList | null | undefined): File[] {
  if (!list) return [];
  const files = "files" in list ? [...list.files] : [...list];
  return files.filter((f) => f.type.startsWith("image/"));
}

/* ───────── 文本附件（txt / md / csv）：原始字节上传，类型和文件名放在头里 ───────── */

export interface FileRef {
  path: string;
  mime: string;
  name: string;
}

/** 选文件框能选的：图片和文本文件 */
export const ATTACH_ACCEPT = "image/*,.txt,.md,.markdown,.csv,.tex";

/** 文本附件的类型；不是文本附件返回 null（浏览器常常认不出 .md，按扩展名补） */
export function textMimeOf(file: File): string | null {
  if (["text/plain", "text/markdown", "text/csv"].includes(file.type)) return file.type;
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  if (ext === "md" || ext === "markdown") return "text/markdown";
  if (ext === "csv") return "text/csv";
  if (ext === "txt" || ext === "tex") return "text/plain";
  return null;
}

/** 从粘贴 / 拖进来 / 选文件框里的东西挑出能当附件的（图片、文本文件）；另外列出不支持的文件名 */
export function attachmentsFrom(list: DataTransfer | FileList | null | undefined) {
  if (!list) return { ok: [] as File[], skipped: [] as string[] };
  const files = "files" in list ? [...list.files] : [...list];
  const usable = (f: File) => f.type.startsWith("image/") || !!textMimeOf(f);
  return { ok: files.filter(usable), skipped: files.filter((f) => !usable(f)).map((f) => f.name) };
}

export async function uploadTextFile(file: File): Promise<FileRef> {
  const mime = textMimeOf(file);
  if (!mime) throw new Error(`${file.name} 不是 txt / md / csv`);
  const res = await fetch("/api/files", {
    method: "POST",
    headers: {
      ...authHeaders(),
      "content-type": "application/octet-stream",
      "x-vesper-mime": mime,
      "x-vesper-name": encodeURIComponent(file.name),
    },
    body: file,
  });
  return readApiResponse<FileRef>(res, "上传");
}
