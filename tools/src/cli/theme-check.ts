/**
 * 主题检查（docs/plan.md 6.3）。
 * pnpm --filter @vesper/tools theme:lint      前端样式里有没有写死的颜色、字体、圆角
 * pnpm --filter @vesper/tools theme:contrast  每套主题的文字对比度（≥ 4.5:1）
 * 有问题时退出码 1。
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { checkContrast, lintThemeUsage } from "../theme/check.ts";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const mode = process.argv[2];

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return n === "vendor" ? [] : walk(p);
    return /\.(css|tsx?)$/.test(n) && !/\.test\.tsx?$/.test(n) ? [p] : [];
  });
}

if (mode === "lint") {
  const files = walk(join(repo, "apps/web/src"));
  const found = files.flatMap((f) => lintThemeUsage(relative(repo, f), readFileSync(f, "utf8")));
  for (const x of found) console.log(`${x.file}:${x.line}  ${x.why}  ${x.text}`);
  console.log(
    found.length
      ? `\n${found.length} 处要改成令牌（或写 theme-ok: 理由）`
      : `${files.length} 个文件，没有写死的颜色、字体、圆角`,
  );
  process.exit(found.length ? 1 : 0);
} else if (mode === "contrast") {
  const rows = checkContrast(readFileSync(join(repo, "packages/ui/src/tokens.css"), "utf8"));
  let bad = 0;
  let theme = "";
  for (const r of rows) {
    if (r.theme !== theme) {
      theme = r.theme;
      console.log(`\n${theme}`);
    }
    const fail = r.ratio < r.min;
    if (fail) bad++;
    console.log(
      `  ${fail ? "✗" : " "} ${r.fg.padEnd(14)} / ${r.bg.padEnd(14)} ${r.ratio.toFixed(2)}`,
    );
  }
  console.log(bad ? `\n${bad} 项低于 4.5:1` : "\n全部 ≥ 4.5:1");
  process.exit(bad ? 1 : 0);
} else {
  console.error("用法：theme-check lint | contrast");
  process.exit(2);
}
