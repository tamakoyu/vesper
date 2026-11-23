/**
 * 图片：上传前在浏览器里缩到长边 2400 像素以内、转成 JPEG（手机照片动辄几 MB，模型也用不到那么大），
 * 再原样字节 POST /api/files，拿回存放路径。显示用 fileUrl（<img> 带不了请求头，令牌放在地址里）。
 */
import { ApiError, token } from "./api.ts";

export interface ImageRef {
  path: string;
  mime: string;
}

const MAX_SIDE = 2400;

export const fileUrl = (path: string) =>
  `/api/files/${path.split("/").map(encodeURIComponent).join("/")}?token=${encodeURIComponent(token)}`;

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
  g.fillStyle = "#fff";
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  bmp.close();
  return new Promise((ok, no) =>
    canvas.toBlob((b) => (b ? ok(b) : no(new Error("图片转换失败"))), "image/jpeg", 0.88),
  );
}

export async function uploadImage(file: Blob): Promise<ImageRef> {
  const blob = await prepareImage(file);
  const res = await fetch("/api/files", {
    method: "POST",
    headers: { "x-vesper-token": token, "content-type": blob.type || "image/jpeg" },
    body: blob,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok)
    throw new ApiError((data as { error?: string }).error ?? `上传失败（${res.status}）`);
  return data as ImageRef;
}

/** 从粘贴 / 拖进来的东西里挑出图片文件 */
export function imagesFrom(list: DataTransfer | FileList | null | undefined): File[] {
  if (!list) return [];
  const files = "files" in list ? [...list.files] : [...list];
  return files.filter((f) => f.type.startsWith("image/"));
}
