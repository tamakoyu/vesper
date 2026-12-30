// 真模型用 Electron 读取系统密钥，假模型可直接用 Node 跑。
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const args = process.argv.slice(2);
const script =
  args[0] === "--lesson"
    ? "lesson-replay"
    : args[0] === "--l-study"
      ? "l-study-replay"
      : "h10-replay";
if (script !== "h10-replay") args.shift();
const electron = args.includes("--dry-run") ? null : (await import("electron")).default;
const dir = mkdtempSync(join(tmpdir(), `vesper-${script}-`));
try {
  const entry = join(dir, `${script}.mjs`);
  await build({
    entryPoints: [fileURLToPath(new URL(`./${script}.ts`, import.meta.url))],
    outfile: entry,
    bundle: true,
    platform: "node",
    format: "esm",
    target: electron ? "node24" : "node22",
    external: ["electron", "node:sqlite", "bufferutil", "utf-8-validate"],
    banner: {
      js: `import { createRequire as replayRequire } from "node:module"; import { fileURLToPath as replayPath } from "node:url"; import { dirname as replayDir } from "node:path"; const require = replayRequire(import.meta.url), __filename = replayPath(import.meta.url), __dirname = replayDir(__filename);`,
    },
  });
  const env = { ...process.env, VESPER_REPO: fileURLToPath(new URL("../../../", import.meta.url)) };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electron ?? process.execPath, [entry, ...args], { stdio: "inherit", env });
  const signals = ["SIGINT", "SIGTERM"];
  const stop = () => child.kill();
  for (const signal of signals) process.on(signal, stop);
  try {
    const code = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", resolve);
    });
    process.exitCode = code ?? 1;
  } finally {
    for (const signal of signals) process.off(signal, stop);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
