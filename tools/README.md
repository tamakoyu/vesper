# @vesper/tools

LearnHarness 数据迁移、校验脚本。见 [docs/plan.md](../docs/plan.md) 第 8 节、[docs/schema.md](../docs/schema.md) 第 4–5 节。

| 命令                                                                                                          | 作用                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm --filter @vesper/tools lh:import [--data <夕星数据目录>] [--from <LearnHarness 数据目录>] [--no-files]` | 从 LearnHarness 导入。只读原数据，可以重复执行（按原 id 更新）。`--data` 默认是仓库里的 `data/dev`；导入正式数据目录前先关掉夕星                                 |
| `pnpm --filter @vesper/tools lh:verify [--from …] [--plugin <插件目录>]`                                      | M2 验收：导进临时库，用夕星的引擎算拾星分，和插件原引擎在同一时刻的结果逐个考点对比，再对错题数和完成情况。要本机装着插件（默认 `~/claude/learnharness-kaoyan`） |
| `pnpm --filter @vesper/tools fixture`                                                                         | 重新生成计分回放测试用的合成数据（`src/learnharness/__fixtures__/`）和插件算出的标准答案。改了生成脚本或科目包后跑                                               |
| `pnpm --filter @vesper/tools extract-pack -- [插件目录]`                                                      | 一次性：把插件代码里的考纲、知识点、分值框架、词表导出成 `packages/subject-packs/data/` 的 JSON（已经导过，以后直接改 JSON）                                     |
