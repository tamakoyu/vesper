/**
 * 从 LearnHarness 导入到夕星的数据目录（只读原数据，可以重复执行）。
 *
 *   pnpm --filter @vesper/tools lh:import [--data <夕星数据目录>] [--from <LearnHarness 数据目录>] [--no-files | --repair-mistakes-only]
 *
 * --data 默认是仓库里的 data/dev（开发用的库）。导入到正式数据目录前先关掉夕星。
 * --no-files 不复制题目图片（只写路径）。墨墨 token 不在命令行里迁移，到设置里重新填。
 */
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate, openDatabase } from "@vesper/db";
import { importLearnHarness } from "../learnharness/import.ts";
import { restoreMistakeVariants } from "../learnharness/mistake-variants.ts";
import { DEFAULT_LH_ROOT, pluginDataDir, readLhMistakes } from "../learnharness/read.ts";
import { parseArgs } from "./args.ts";

const args = parseArgs(process.argv.slice(2));
const repo = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const dataDir = resolve(typeof args.data === "string" ? args.data : join(repo, "data/dev"));
const root = typeof args.from === "string" ? resolve(args.from) : DEFAULT_LH_ROOT;
const dbPath = join(dataDir, "vesper.db");

if (args["repair-mistakes-only"]) {
  const source = pluginDataDir(root);
  if (!existsSync(dbPath)) throw new Error(`找不到已迁移的数据库：${dbPath}`);
  if (!existsSync(join(source, "mistakes.json"))) throw new Error(`找不到旧错题数据：${source}`);
  const items = readLhMistakes(source);
  const database = openDatabase(dbPath);
  try {
    migrate(database.sqlite);
    database.sqlite.exec("BEGIN IMMEDIATE");
    const count = restoreMistakeVariants(database.sqlite, items);
    database.sqlite.exec("COMMIT");
    console.log(`已补回 ${count} 道错题的选择版。`);
  } finally {
    database.close();
  }
  process.exit(0);
}

mkdirSync(join(dataDir, "files"), { recursive: true });
const database = openDatabase(dbPath);
migrate(database.sqlite);
const t0 = performance.now();
const res = await importLearnHarness(database, {
  root,
  filesDir: args["no-files"] ? null : join(dataDir, "files"),
  log: (m) => console.log(`· ${m}`),
});
database.close();
console.log(`\n导入完成（${Math.round(performance.now() - t0)} ms）：${root} → ${dataDir}`);
console.table(res.counts);
if (res.notes.length) console.log(`说明：\n  ${res.notes.join("\n  ")}`);
