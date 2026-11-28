import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const ico = readFileSync(new URL("../build/icon.ico", import.meta.url));
const png256 = readFileSync(new URL("../build/icon-win.png", import.meta.url));
const sizes = [16, 24, 32, 48, 64, 128, 256];
const signature = Buffer.from("89504e470d0a1a0a", "hex");

let nextOffset = 6 + sizes.length * 16;
assert.ok(ico.length >= nextOffset, "ICO 目录不完整");
assert.equal(ico.readUInt16LE(0), 0, "保留字段应为 0");
assert.equal(ico.readUInt16LE(2), 1, "文件类型应为图标");
assert.equal(ico.readUInt16LE(4), sizes.length, "ICO 应包含七个条目");

for (const [index, size] of sizes.entries()) {
  const entry = 6 + index * 16;
  const width = ico[entry] || 256;
  const height = ico[entry + 1] || 256;
  const bytes = ico.readUInt32LE(entry + 8);
  const offset = ico.readUInt32LE(entry + 12);
  assert.deepEqual([width, height], [size, size], "ICO 目录尺寸不符");
  assert.equal(ico.readUInt16LE(entry + 4), 1, "图标应只有一个颜色平面");
  assert.equal(ico.readUInt16LE(entry + 6), 32, "图标应为 32 位色");
  assert.equal(offset, nextOffset, "ICO 图像偏移不符");
  nextOffset += bytes;
  assert.ok(bytes >= 33 && nextOffset <= ico.length, "ICO 图像长度不符");

  const png = ico.subarray(offset, nextOffset);
  assert.ok(png.subarray(0, 8).equals(signature), "条目应使用 PNG 压缩");
  assert.equal(png.toString("ascii", 12, 16), "IHDR", "PNG 缺少 IHDR");
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [size, size], "PNG 尺寸不符");
  assert.deepEqual([png[24], png[25]], [8, 6], "PNG 应为 8 位 RGBA");
  if (size === 256) assert.ok(png.equals(png256), "独立 PNG 应与 256 像素条目一致");
  console.log(`${width}×${height} PNG，${bytes} 字节`);
}

assert.equal(nextOffset, ico.length, "ICO 尾部有多余数据");
