// 提交前检查：lint、主题、类型检查和各包测试分开跑，一项失败不影响其他项。
// 用法：pnpm check [名称片段…]，例如 pnpm check agent core。完整输出在末尾打印的目录里。
import { spawn } from "node:child_process";
import { createWriteStream, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

const root = fileURLToPath(new URL("..", import.meta.url));
const manifest = (dir) => JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8"));
const packages = ["packages", "apps"]
  .flatMap((group) => readdirSync(join(root, group)).map((name) => `${group}/${name}`))
  .concat("tools")
  .filter((dir) => {
    try {
      return !!manifest(dir).scripts?.test;
    } catch {
      return false;
    }
  });
const wanted = process.argv.slice(2);
// 耗时长的先跑，总时间更短。
const first = ["packages/agent", "apps/web", "packages/server"];
const jobs = [
  ["typecheck", ["typecheck"]],
  ...packages
    .sort((a, b) => Number(first.includes(b)) - Number(first.includes(a)))
    .map((dir) => [dir, ["-C", dir, "test"]]),
  ["lint", ["lint"]],
  ["theme", ["--filter", "@vesper/tools", "theme:lint"]],
].filter(([name]) => !wanted.length || wanted.some((w) => name.includes(w)));
if (!jobs.length) {
  console.error(`没有匹配的检查：${wanted.join("、")}`);
  process.exit(1);
}

const logs = mkdtempSync(join(tmpdir(), "vesper-check-"));
const failed = [];

function run([name, args]) {
  const file = join(logs, `${name.replaceAll("/", "-")}.log`);
  const started = Date.now();
  return new Promise((done) => {
    const out = createWriteStream(file);
    const child = spawn("pnpm", args, { cwd: root, shell: process.platform === "win32" });
    child.stdout.pipe(out, { end: false });
    child.stderr.pipe(out, { end: false });
    child.once("error", (error) => out.write(String(error)));
    child.once("close", (code) => {
      out.end(() => {
        const text = stripVTControlCharacters(readFileSync(file, "utf8"));
        const tests = text.match(/^\s*Tests\s+(.+)$/m)?.[1] ?? "";
        const seconds = Math.round((Date.now() - started) / 1000);
        console.log(`${code === 0 ? "通过" : "失败"}  ${name}  ${seconds}s  ${tests}`);
        if (code !== 0) failed.push([name, text]);
        done();
      });
    });
  });
}

// 最多 4 个同时跑，避免机器过载让计时类测试偶发失败。
const queue = [...jobs];
await Promise.all(
  Array.from({ length: 4 }, async () => {
    for (let job = queue.shift(); job; job = queue.shift()) await run(job);
  }),
);
for (const [name, text] of failed)
  console.log(`\n── ${name} 最后 60 行 ──\n${text.trimEnd().split("\n").slice(-60).join("\n")}`);
console.log(`\n${jobs.length - failed.length} / ${jobs.length} 项通过，完整输出在 ${logs}`);
process.exit(failed.length ? 1 : 0);
