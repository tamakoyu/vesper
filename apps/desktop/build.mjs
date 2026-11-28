// 打包主进程、预加载脚本、本地服务，并把前端构建产物复制到 web/。
// 应用运行时的 JavaScript 依赖打进 dist/，SQLite 由 Electron 自带，图片由 Chromium 处理。
import { copyFileSync, cpSync, existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = dirname(fileURLToPath(import.meta.url));
const out = join(root, "dist");
rmSync(out, { recursive: true, force: true });

// ESM 产物里有些依赖还在用 require / __dirname，补上
const esmShim = `import { createRequire as __cr } from "node:module";
import { fileURLToPath as __fu } from "node:url";
import { dirname as __dn } from "node:path";
const require = __cr(import.meta.url);
const __filename = __fu(import.meta.url);
const __dirname = __dn(__filename);`;

const common = {
  bundle: true,
  platform: "node",
  target: "node24",
  sourcemap: "linked",
  logLevel: "warning",
  external: ["electron", "node:sqlite", "bufferutil", "utf-8-validate"],
  legalComments: "none",
};

await Promise.all([
  build({
    ...common,
    entryPoints: { main: join(root, "src/main.ts") },
    outdir: out,
    format: "esm",
    outExtension: { ".js": ".mjs" },
    banner: { js: esmShim },
  }),
  build({
    ...common,
    entryPoints: { preload: join(root, "src/preload.ts") },
    outdir: out,
    format: "cjs",
    outExtension: { ".js": ".cjs" },
  }),
  build({
    ...common,
    entryPoints: { server: join(root, "src/server-entry.ts") },
    outdir: out,
    format: "esm",
    splitting: true,
    chunkNames: "chunks/[name]-[hash]",
    outExtension: { ".js": ".mjs" },
    banner: { js: esmShim },
  }),
]);

// 安装包已包含 dist/。在 Windows 上，Electron 支持从 app.asar 加载 ICO。
copyFileSync(join(root, "build", "icon.ico"), join(out, "icon.ico"));

const web = join(root, "../web/dist");
if (!existsSync(join(web, "index.html"))) {
  console.error("找不到前端构建产物，先运行 pnpm --filter @vesper/web build");
  process.exit(1);
}
rmSync(join(root, "web"), { recursive: true, force: true });
cpSync(web, join(root, "web"), { recursive: true });
console.log("桌面版构建完成：dist/ + web/");
