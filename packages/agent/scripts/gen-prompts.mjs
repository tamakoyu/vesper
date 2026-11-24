// 把 prompts/ 下的 Markdown 打包成 src/prompts.gen.ts，运行时不用读文件（打包进 Electron 后也能用）。
// 改了提示词之后跑：pnpm --filter @vesper/agent gen:prompts（测试会检查有没有忘了跑）
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = join(root, "prompts");
const out = {};
const walk = (d) => {
  for (const f of readdirSync(d).sort()) {
    const p = join(d, f);
    if (statSync(p).isDirectory()) walk(p);
    else if (f.endsWith(".md"))
      out[relative(dir, p).replace(/\.md$/, "")] = readFileSync(p, "utf8").trim();
  }
};
walk(dir);
writeFileSync(
  join(root, "src/prompts.gen.ts"),
  `// 由 scripts/gen-prompts.mjs 从 prompts/*.md 生成，不要手改。\nexport const PROMPTS: Readonly<Record<string, string>> = ${JSON.stringify(out, null, 2)};\n`,
);
console.log(`prompts.gen.ts：${Object.keys(out).length} 段`);
