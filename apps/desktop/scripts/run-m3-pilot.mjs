// 在临时目录构建独立验收入口，与正在运行的桌面会话隔离。
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import electron from "electron";
import { build } from "esbuild";

const mode = process.argv[2];
if (!["labels", "scope", "expansion", "order"].includes(mode))
  throw new Error("请选择试标或模拟作答场景");
const dir = mkdtempSync(join(tmpdir(), "vesper-m3-build-"));
try {
  const entry = join(dir, "pilot.mjs");
  await build({
    entryPoints: [fileURLToPath(new URL("./m3-pilot.ts", import.meta.url))],
    outfile: entry,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    external: ["electron", "node:sqlite", "bufferutil", "utf-8-validate"],
    banner: {
      js: `import {createRequire as __m3Require} from "node:module"; import {fileURLToPath as __m3Url} from "node:url"; import {dirname as __m3Dir} from "node:path"; const require=__m3Require(import.meta.url), __filename=__m3Url(import.meta.url), __dirname=__m3Dir(__filename);`,
    },
  });
  const child = spawn(electron, [entry, mode], { stdio: "inherit" });
  const code = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
  });
  process.exitCode = code ?? 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
