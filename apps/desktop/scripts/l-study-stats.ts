import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { collectStats, markdown } from "./l-study-report.ts";

const { values } = parseArgs({
  options: {
    db: { type: "string" },
    session: { type: "string" },
    date: { type: "string" },
    mode: { type: "string" },
    format: { type: "string", default: "markdown" },
    help: { type: "boolean" },
  },
});
if (values.help || !values.db) {
  console.log(
    "pnpm --filter @vesper/desktop l:stats --db <会话库路径> [--session <完整 ID>] [--date YYYY-MM-DD] [--mode <学习情况中文名或代号>] [--format markdown|json]",
  );
  if (!values.help) process.exitCode = 1;
} else {
  if (!["json", "markdown"].includes(values.format)) throw new Error("格式应为 markdown 或 json");
  const uri = pathToFileURL(values.db);
  uri.search = "?mode=ro";
  const db = new DatabaseSync(uri.href, { readOnly: true });
  try {
    db.exec("PRAGMA query_only=ON; BEGIN");
    const stats = collectStats(db, values);
    console.log(values.format === "json" ? JSON.stringify(stats, null, 2) : markdown(stats));
  } finally {
    db.close();
  }
}
