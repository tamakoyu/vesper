import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { cases, replay } from "./l-study-cases.ts";
import { markdown } from "./l-study-report.ts";
import { finish, openReplayModel } from "./replay-model.ts";

async function run() {
  const { values } = parseArgs({
    options: {
      arrangement: { type: "boolean" },
      case: { type: "string" },
      "dry-run": { type: "boolean" },
      "max-turns": { type: "string" },
      repeat: { type: "string" },
    },
  });
  const selected = cases.filter((c) => !values.case || c.name === values.case);
  if (!selected.length) throw new Error(`可选用例 ${cases.map((c) => c.name).join("、")}`);
  const maxTurns = Number(values["max-turns"] ?? 16);
  if (!Number.isSafeInteger(maxTurns) || maxTurns < 1) throw new Error("--max-turns 必须为正整数");
  const repeat = Number(values.repeat ?? 1);
  if (!Number.isSafeInteger(repeat) || repeat < 1) throw new Error("--repeat 必须为正整数");
  const output = mkdtempSync(join(tmpdir(), "vesper-l-replay-"));
  console.log("回放目录", output);
  const dry = !!values["dry-run"];
  const model = await openReplayModel(dry);
  model.source.close();
  let failed = false;
  const one = async (c: (typeof cases)[number], name: string) => {
    try {
      const { stats, failures, transcript } = await replay(
        c,
        model,
        dry,
        maxTurns,
        !!values.arrangement,
      );
      const status = failures.join("、") || "通过";
      const file = join(output, name);
      writeFileSync(`${file}.md`, [transcript, status, markdown(stats)].join("\n\n"), {
        mode: 0o600,
      });
      writeFileSync(
        `${file}.json`,
        JSON.stringify({ name, model: model.ref.model, failures, ...stats }, null, 2),
        { mode: 0o600 },
      );
      console.log(name, status, `讲解兜底 ${stats.sessions[0]?.studyNudges ?? 0} 次`);
      if (failures.length) failed = true;
    } catch (error) {
      failed = true;
      console.error(name, String(error));
    }
  };
  // 用例各有自己的内存库，真模型最多三个一起跑。登录凭据快过期时逐个跑，避免同时刷新互相作废。
  const credential = dry ? null : await model.secrets.get(`credential.${model.ref.provider}`);
  const expires = credential?.startsWith("{") ? JSON.parse(credential).expires : undefined;
  const fresh = typeof expires !== "number" || expires > Date.now() + 15 * 60_000;
  const queue = Array.from({ length: repeat }, (_, i) =>
    selected.map((c) => ({ c, name: repeat > 1 ? `${c.name}-${i + 1}` : c.name })),
  )
    .flat()
    .sort((a, b) => Number(b.c.mode === "practice") - Number(a.c.mode === "practice"));
  await Promise.all(
    Array.from({ length: !dry && fresh ? 3 : 1 }, async () => {
      for (let job = queue.shift(); job; job = queue.shift()) await one(job.c, job.name);
    }),
  );
  return failed ? 1 : 0;
}
run().then(finish, (error) => {
  console.error(String(error));
  return finish(1);
});
