import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export const windowsIconSizes = [16, 24, 32, 48, 64, 128, 256];

function encodeIco(frames) {
  const directory = Buffer.alloc(6 + frames.length * 16);
  directory.writeUInt16LE(1, 2); // 1 表示图标
  directory.writeUInt16LE(frames.length, 4);
  let offset = directory.length;

  for (const [index, { size, png }] of frames.entries()) {
    const entry = 6 + index * 16;
    const dimension = size === 256 ? 0 : size; // 256 在目录中用 0 表示
    directory[entry] = dimension;
    directory[entry + 1] = dimension;
    directory.writeUInt16LE(1, entry + 4); // 颜色平面数
    directory.writeUInt16LE(32, entry + 6); // RGBA 位深
    directory.writeUInt32LE(png.length, entry + 8);
    directory.writeUInt32LE(offset, entry + 12);
    offset += png.length;
  }

  return Buffer.concat([directory, ...frames.map(({ png }) => png)]);
}

function comparisonHtml(frames) {
  const sizes = [16, 24, 32, 48, 256];
  const rows = frames
    .filter(({ size }) => sizes.includes(size))
    .map(({ size, png }) => {
      const oldIcon = "../../apps/desktop/build/icon.png";
      const newIcon =
        size === 256
          ? "../../apps/desktop/build/icon-win.png"
          : `data:image/png;base64,${png.toString("base64")}`;
      return `      <tr>
        <th scope="row">${size} px</th>
        <td><img src="${oldIcon}" width="${size}" height="${size}" alt="旧图标"></td>
        <td><img src="${newIcon}" width="${size}" height="${size}" alt="新图标"></td>
      </tr>`;
    })
    .join("\n");

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>夕星 Windows 图标对比</title>
  <style>
    body { max-width: 720px; margin: 32px auto; padding: 0 16px; color: #181b1f; font: 15px system-ui, sans-serif; }
    h1 { margin: 0 0 20px; font-size: 24px; }
    .comparison { overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; text-align: center; }
    thead { border-bottom: 1px solid #aeb4bc; }
    tbody { background: #e6e8ec; }
    th, td { padding: 10px 12px; white-space: nowrap; vertical-align: middle; }
    tbody tr + tr { border-top: 1px solid #c8ccd2; }
    tbody th { font-weight: 400; font-variant-numeric: tabular-nums; }
    img { display: block; margin: 0 auto; }
  </style>
</head>
<body>
  <h1>夕星 Windows 图标对比</h1>
  <div class="comparison" role="region" aria-label="原尺寸图标对比" tabindex="0">
    <table>
      <thead><tr><th scope="col">尺寸</th><th scope="col">旧图标</th><th scope="col">Windows 新图标</th></tr></thead>
      <tbody>
${rows}
      </tbody>
    </table>
  </div>
</body>
</html>
`;
}

export function writeWindowsIconOutputs(frames) {
  const png = frames.find(({ size }) => size === 256).png;
  writeFileSync(join(root, "build", "icon-win.png"), png);
  writeFileSync(join(root, "build", "icon.ico"), encodeIco(frames));

  const docs = join(root, "..", "..", "docs", "w3");
  mkdirSync(docs, { recursive: true });
  writeFileSync(join(docs, "icon-comparison.html"), comparisonHtml(frames));
  console.log(`build/icon-win.png：256×256，build/icon.ico：${windowsIconSizes.join("、")}`);
  console.log("docs/w3/icon-comparison.html：原尺寸并排对比");
}
