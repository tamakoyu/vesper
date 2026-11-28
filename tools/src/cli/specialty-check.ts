import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { type SpecialtyFile, specialtySchemas } from "../specialty/schemas.ts";
import { readSpecialtyBank, validateSpecialtyFile } from "../specialty/validate.ts";
import { parseArgs } from "./args.ts";

const args = parseArgs(process.argv.slice(2));
const files = Object.keys(specialtySchemas) as SpecialtyFile[];
const { db, dir, file, "structure-only": structureOnly } = args;

function run() {
  if (
    (typeof db === "string") === (structureOnly === true) ||
    db === true ||
    typeof structureOnly === "string"
  ) {
    throw new Error("需要 --db <题库 SQLite 副本> 或 --structure-only，两者只能选一个");
  }
  if (dir === true) throw new Error("需要为 --dir 提供草稿目录");
  const selected = file === undefined ? files : files.filter((candidate) => candidate === file);
  if (!selected.length) throw new Error(`--file 必须为 ${files.join("、")} 之一`);
  const dataDir =
    dir ?? fileURLToPath(new URL("../../../packages/subject-packs/data/", import.meta.url));
  const sqlite = typeof db === "string" ? new DatabaseSync(db, { readOnly: true }) : undefined;
  try {
    const bank = sqlite ? readSpecialtyBank(sqlite) : undefined;
    if (bank && !bank.questions.size) throw new Error("题库中没有数学或 408 题目");
    if (!bank) console.log("校验格式与考纲。题库 ID 和考法关联需用 --db 核对。");
    for (const name of selected) {
      try {
        const data: unknown = JSON.parse(readFileSync(join(dataDir, name), "utf8"));
        const { count, issues } = validateSpecialtyFile(name, data, bank);
        if (issues.length) {
          for (const issue of issues) console.error(issue);
          process.exitCode = 1;
        } else {
          console.log(`${name} 通过，专项条目 ${count} 条`);
        }
      } catch (error) {
        console.error(`${name} ${error instanceof Error ? error.message : error}`);
        process.exitCode = 1;
      }
    }
  } finally {
    sqlite?.close();
  }
}

try {
  run();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
