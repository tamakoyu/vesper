// 在临时目录构建A6 真模型用量测试入口，用 Electron 读出已保存的密钥。
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import electron from "electron";
import { build } from "esbuild";

const args = process.argv.slice(2);
const dir = mkdtempSync(join(tmpdir(), "vesper-a6-build-"));
try {
  const entry = join(dir, "a6.mjs");
  await build({
    entryPoints: [fileURLToPath(new URL("./a6-real.ts", import.meta.url))],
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
  const child = spawn(electron, [entry, ...args], {
    stdio: "inherit",
    env: { ...process.env, VESPER_REPO: fileURLToPath(new URL("../../../", import.meta.url)) },
  });
  const code = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
  });
  process.exitCode = code ?? 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
