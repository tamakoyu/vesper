/**
 * 在本机装着的 learnharness-kaoyan 插件上跑它自己的计分引擎（只读，任何写入都会报错），
 * 作为移植校验的对照。插件不进仓库，所以这只在本机能跑，CI 里不跑。
 */
import { createRequire } from "node:module";
import { join } from "node:path";

export interface OriginalLeaf {
  id: string;
  score: number;
  points: number;
}
export interface OriginalResult {
  total: number;
  sigma: number;
  vocabScore: number;
  subjects: Record<string, number>;
  leaves: OriginalLeaf[];
  obs: number;
}

/** pluginDir：插件根目录（含 dist/server）；dataDir：插件数据目录。 */
export function originalEngine(pluginDir: string, dataDir: string) {
  const require = createRequire(join(pluginDir, "dist/server/x.cjs"));
  const { Store } = require("./util.cjs") as {
    Store: new (
      dir: string,
    ) => {
      cache: Map<string, unknown>;
      list(name: string): unknown[];
      value(name: string, d: object): unknown;
    };
  };
  const { createScore } = require("./score.cjs");
  const { createProgress } = require("./progress.cjs");
  const { createCoverage } = require("./knowledge.cjs");
  const { createMomo } = require("./momo.cjs");
  const { createStats } = require("./stats.cjs");

  // 写入只进内存缓存，不落盘（overview 会顺手存当天的词汇快照）
  class ReadOnlyStore extends Store {
    write(name: string, data: { version?: number }) {
      data.version = 1;
      this.cache.set(name, data);
    }
  }
  const store = new ReadOnlyStore(dataDir);
  const bank = { all: () => store.list("bank") };
  const progress = createProgress({ store, bank });
  const coverage = createCoverage(store);
  const momo = createMomo({ store, getToken: () => "" });
  const stats = createStats({ ctx: null, store, vault: null, bank });
  const score = createScore({
    ctx: null,
    store,
    bank,
    llm: null,
    progress,
    coverage,
    momo,
    getSettings: () => store.value("settings", {}),
    transcriptText: () => "",
    classify: (t: string) => stats.classify(t),
  });
  return score;
}

export function originalEvaluate(pluginDir: string, dataDir: string, at: number): OriginalResult {
  const score = originalEngine(pluginDir, dataDir);
  const obs = score.collect();
  const e = score.evaluate(at, { obs, detail: false });
  const leaves: OriginalLeaf[] = [];
  const subjects: Record<string, number> = {};
  for (const s of e.subjects) {
    subjects[s.key] = s.score;
    for (const m of s.modules)
      for (const c of m.chapters)
        for (const l of c.leaves) leaves.push({ id: l.id, score: l.score, points: l.points });
  }
  return {
    total: e.total,
    sigma: e.sigma,
    vocabScore: e.vocabScore,
    subjects,
    leaves,
    obs: obs.length,
  };
}
