import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { names, script } from "./lesson-cases.ts";
import { replayLesson } from "./lesson-engine.ts";
import { checkLesson, reportLesson } from "./lesson-report.ts";
import { finish, openReplayModel, replayQueue } from "./replay-model.ts";

async function run() {
  const { values } = parseArgs({
    options: {
      case: { type: "string" },
      mode: { type: "string" },
      repeat: { type: "string" },
      data: { type: "string" },
      "dry-run": { type: "boolean" },
    },
  });
  const repeat = Number(values.repeat ?? 1);
  if (!Number.isSafeInteger(repeat) || repeat < 1) throw new Error("--repeat 必须是正整数");
  const ids = values.case?.split(",").map((x) => x.trim());
  if (ids?.some((k) => !names.some((n) => n === k)))
    throw new Error(`用例可选 ${names.join("、")}`);
  const selected = names.filter(
    (n) => (!ids || ids.includes(n)) && (!values.mode || values.mode === script(n).mode),
  );
  if (!selected.length) throw new Error("筛选后没有用例");
  const queue = Array.from({ length: repeat }, (_, i) =>
    selected.map((name) => ({ name, file: repeat === 1 ? name : `${name}-${i + 1}` })),
  ).flat();
  const dry = !!values["dry-run"];
  const dir = mkdtempSync(join(tmpdir(), "vesper-lesson-"));
  console.log("回放目录", dir);
  const model = await openReplayModel(dry);
  const rows: { 用例: string; 状态: string; 回合: number; 原因: string }[] = [];
  try {
    await replayQueue(model, dry, queue, async ({ name, file }) => {
      const save = (json: unknown, md: string) => {
        writeFileSync(join(dir, `${file}.json`), JSON.stringify(json, null, 2), { mode: 0o600 });
        writeFileSync(join(dir, `${file}.md`), md, { mode: 0o600 });
      };
      try {
        const record = await replayLesson(name, model, dry, values.data);
        const result = checkLesson(record);
        save({ model: model.ref.model, ...result, ...record }, reportLesson(record, result));
        rows.push({
          用例: file,
          状态: result.status,
          回合: record.turns,
          原因: result.failures.join("、"),
        });
      } catch (error) {
        const reason = String(error);
        save({ name, status: "未完成", failures: [reason] }, `# ${file} · 未完成\n\n${reason}`);
        rows.push({ 用例: file, 状态: "未完成", 回合: 0, 原因: reason });
      }
      console.log(file, rows.at(-1)?.状态);
    });
  } finally {
    model.source.close();
  }
  console.table(rows.sort((a, b) => a.用例.localeCompare(b.用例, "zh", { numeric: true })));
  return rows.every((r) => r.状态 === "通过") ? 0 : 1;
}
run().then(finish, (error) => {
  console.error(String(error));
  return finish(1);
});
