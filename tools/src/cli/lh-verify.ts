/**
 * M2 验收：把 LearnHarness 的数据导进一个临时库，用夕星的计分引擎从库里算拾星分，
 * 和插件原引擎在同一时刻算的分逐个考点对比；再对错题数、题库完成情况。
 *
 *   pnpm --filter @vesper/tools lh:verify [--from <LearnHarness 数据目录>] [--plugin <插件目录>]
 *
 * --plugin 默认 ~/claude/learnharness-kaoyan（要有 dist/server）。只读，不改任何原数据。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createScoreEngine } from "@vesper/core";
import { loadScoreInputs, migrate, openDatabase } from "@vesper/db";
import { compareScores } from "../learnharness/compare.ts";
import { importLearnHarness } from "../learnharness/import.ts";
import { originalEvaluate } from "../learnharness/original.ts";
import { legacyBankEvents } from "../learnharness/progress.ts";
import { DEFAULT_LH_ROOT, pluginDataDir, readLhData } from "../learnharness/read.ts";
import { parseArgs } from "./args.ts";

const args = parseArgs(process.argv.slice(2));
const root = typeof args.from === "string" ? resolve(args.from) : DEFAULT_LH_ROOT;
const plugin =
  typeof args.plugin === "string"
    ? resolve(args.plugin)
    : join(homedir(), "claude/learnharness-kaoyan");
const dataDir = pluginDataDir(root);

const tmp = mkdtempSync(join(tmpdir(), "vesper-verify-"));
const database = openDatabase(join(tmp, "vesper.db"));
let failed = 0;
const check = (name: string, ok: boolean, detail: string) => {
  if (!ok) failed++;
  console.log(`${ok ? "✓" : "✗"} ${name}：${detail}`);
};
try {
  migrate(database.sqlite);
  await importLearnHarness(database, { root, filesDir: null });
  // 导两次：第二次应该全是更新，不多出行
  const before = database.sqlite.prepare("SELECT count(*) AS n FROM answer_events").get() as {
    n: number;
  };
  await importLearnHarness(database, { root, filesDir: null });
  const after = database.sqlite.prepare("SELECT count(*) AS n FROM answer_events").get() as {
    n: number;
  };
  check("重复导入", before.n === after.n, `作答事件 ${before.n} → ${after.n}`);

  const at = Date.now();
  const original = originalEvaluate(plugin, dataDir, at);
  const engine = createScoreEngine(loadScoreInputs(database.sqlite, { legacy: true }), {
    now: () => at,
  });
  const mine = engine.evaluate(at, { detail: false });
  const diff = compareScores(original, mine);
  check(
    "拾星总分",
    diff.totalDelta <= 0.1,
    `插件 ${diff.totalA} · 夕星 ${diff.totalB}（差 ${diff.totalDelta.toFixed(2)}，允许 0.1）`,
  );
  check(
    "各考点分值和得分",
    !diff.leaves.length && !diff.missing.length,
    diff.leaves.length || diff.missing.length
      ? `${diff.leaves.length} 个对不上、${diff.missing.length} 个缺失：${JSON.stringify(diff.leaves.slice(0, 5))}`
      : `${original.leaves.length} 个考点全部一致`,
  );
  check(
    "证据条数",
    original.obs === engine.collect().length,
    `插件 ${original.obs} · 夕星 ${engine.collect().length}`,
  );
  // 再往后看几个时间点（遗忘曲线）
  for (const days of [7, 30, 180]) {
    const t = at + days * 86400000;
    const o = originalEvaluate(plugin, dataDir, t).total;
    const m = engine.evaluate(t, { detail: false }).total;
    check(`${days} 天后的总分`, Math.abs(o - m) <= 0.1, `插件 ${o} · 夕星 ${m}`);
  }

  const data = readLhData(dataDir);
  const mistakeN = (
    database.sqlite.prepare("SELECT count(*) AS n FROM mistakes WHERE archived = 0").get() as {
      n: number;
    }
  ).n;
  const lhOpen = data.mistakes.filter((m) => !m.archived).length;
  check("错题数（未归档）", mistakeN === lhOpen, `LearnHarness ${lhOpen} · 夕星 ${mistakeN}`);

  // 完成情况格子：每道题库题做过几次、最近一次对错
  const { map } = legacyBankEvents(data);
  const bankIds = new Set(data.bank.map((q) => q.id));
  const lh = new Map<string, string>();
  for (const [qid, evs] of map) {
    if (!bankIds.has(qid)) continue;
    const graded = evs.filter((e) => e.correct != null || (e.score != null && e.max));
    const last = graded[graded.length - 1];
    lh.set(
      qid,
      `${graded.length}|${last ? (last.correct ?? (last.score ?? 0) >= (last.max ?? 1)) : "-"}`,
    );
  }
  const ve = new Map<string, string>();
  for (const [qid, evs] of engine.collect().length
    ? loadScoreInputs(database.sqlite, { legacy: true }).bankEvents
    : []) {
    const last = evs[evs.length - 1];
    ve.set(
      qid,
      `${evs.length}|${last ? (last.correct ?? (last.score ?? 0) >= (last.max ?? 1)) : "-"}`,
    );
  }
  let gridDiff = 0;
  for (const [qid, v] of lh) if (ve.get(qid) !== v) gridDiff++;
  for (const qid of ve.keys()) if (!lh.has(qid)) gridDiff++;
  check("题库完成情况", gridDiff === 0, `${lh.size} 道做过的题，${gridDiff} 道对不上`);
} finally {
  database.close();
  rmSync(tmp, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} 项没通过` : "\n全部通过");
process.exit(failed ? 1 : 0);
