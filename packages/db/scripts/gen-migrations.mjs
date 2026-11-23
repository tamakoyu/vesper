// 把 migrations/ 下的 SQL 打包成 src/migrations.gen.ts，运行时不用再读文件（打包进 Electron 后也能用）。
// drizzle-kit generate 之后自动执行，见 package.json 的 generate 脚本。
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const journal = JSON.parse(readFileSync(join(root, "migrations/meta/_journal.json"), "utf8"));

const entries = journal.entries.map((e) => {
  const sql = readFileSync(join(root, "migrations", `${e.tag}.sql`), "utf8");
  const statements = sql
    .split("--> statement-breakpoint")
    .map((s) => s.trim())
    .filter(Boolean);
  return { tag: e.tag, statements };
});

const out = `// 由 scripts/gen-migrations.mjs 生成，不要手改。改表结构：改 schema.ts → pnpm --filter @vesper/db generate
export const MIGRATIONS: readonly { tag: string; statements: readonly string[] }[] = ${JSON.stringify(entries, null, 2)};
`;
writeFileSync(join(root, "src/migrations.gen.ts"), out);
console.log(`migrations.gen.ts：${entries.length} 个迁移`);
