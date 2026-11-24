# @vesper/tools

LearnHarness 数据迁移、校验脚本。见 [docs/plan.md](../docs/plan.md) 第 8 节、[docs/schema.md](../docs/schema.md) 第 4–5 节。

| 命令                                                                                                          | 作用                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm --filter @vesper/tools lh:import [--data <夕星数据目录>] [--from <LearnHarness 数据目录>] [--no-files]` | 从 LearnHarness 导入。只读原数据，可以重复执行（按原 id 更新）。`--data` 默认是仓库里的 `data/dev`；导入正式数据目录前先关掉夕星                                 |
| `pnpm --filter @vesper/tools lh:verify [--from …] [--plugin <插件目录>]`                                      | M2 验收：导进临时库，用夕星的引擎算拾星分，和插件原引擎在同一时刻的结果逐个考点对比，再对错题数和完成情况。要本机装着插件（默认 `~/claude/learnharness-kaoyan`） |
| `pnpm --filter @vesper/tools fixture`                                                                         | 重新生成计分回放测试用的合成数据（`src/learnharness/__fixtures__/`）和插件算出的标准答案。改了生成脚本或科目包后跑                                               |
| `pnpm --filter @vesper/tools extract-pack -- [插件目录]`                                                      | 一次性：把插件代码里的考纲、知识点、分值框架、词表导出成 `packages/subject-packs/data/` 的 JSON（已经导过，以后直接改 JSON）                                     |

## M3 题库核查与试课

用 `pnpm --filter @vesper/tools bank:audit --db <vesper.db>` 只读统计每科题数、主考与方法覆盖、仅作方法的细点、标注来源、冲突和教学标注缺口。加 `--details` 输出逐点计数、待核题号及未覆盖的细点 ID，`缺口核查` 逐项给出方法题数、教学草稿中的角色、可用的单步诊断和核查结论。加 `--topic <专题>`（如 `函数基础`、`极限计算`、`函数、极限、连续`）只统计该专题枚举的细点，题数和标注来源仍按全科。`教学草稿涉及细点`、`有单步诊断细点` 和 `缺主考且无教学或诊断` 衡量缺主考题的点在摸底时还有没有取证办法。这里的“已核对”表示已有科目包归类，“有按小问教学标注”表示还有解法与诊断卡，两项独立统计。

桌面真模型试课入口为 `node apps/desktop/scripts/run-m3-pilot.mjs <场景>`。场景可选 `labels`（独立试标）、`scope`（函数基础提前收尾）、`expansion`（展开系数）或 `order`（抵消后截断）。运行需要桌面配置的 DeepSeek 和网络，会产生模型用量。脚本只取四道预选数学题，在内存库新建模拟作答与会话。常规回归用 `pnpm --filter @vesper/agent test`。

## 整库重标

规范在 `packages/subject-packs/LABELING.md`，重标脚本把其中“标注规则”一节原样放进提示词。结果先写进数据目录下的 `relabel/relabel.db`，不碰正在用的 `vesper.db`；中断后重跑同一条命令会从没做完的题接着做。

| 命令                                                                                                   | 作用                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `node apps/desktop/scripts/run-relabel.mjs --subject 数学 --chapter <章前缀> --pass 1 --vision`        | 用设置里的便宜模型按小问重标。`--rest --except <章前缀>` 跑其余各章；`--pass 2` 换题序独立再标一遍；`--batch`、`--concurrency`、`--limit` 控制批量。退回的题每题最多重试 3 次 |
| `node apps/desktop/scripts/run-relabel.mjs --subject 数学 --cluster`                                   | 按考点把逐题写的考法归并成考法词表，已有考法的 id 不变                                                                                                                        |
| `node apps/desktop/scripts/run-relabel.mjs --subject 数学 --cards 30`                                  | 给出现次数最多的考法写教学卡和练习，练习答案经独立重做和数值核对后导出到 `teaching-cards.json`、`teaching-drills.json`                                                        |
| `pnpm --filter @vesper/tools relabel:report --db <vesper.db> --work <relabel.db> [--chapter <章前缀>]` | 两遍一致率、分歧类型、与旧归类的差异，并在数据目录生成复核页                                                                                                                  |
| `pnpm --filter @vesper/tools relabel:import --db <vesper.db> --work <relabel.db>`                      | 先备份，再把结果导入 `question_labels`。已复核的不覆盖；两遍不一致、低把握、要看图的记为需复核。导入前先关掉夕星                                                              |
| `node apps/desktop/scripts/run-relabel.mjs --subject 数学 --more-drills` / `--rewrite-similar`         | 给不足 2 组练习的教学卡补写；重写和单步题太像（相似度 ≥ 0.6）的迁移题。都要重做核对通过才收，结果重新导出                                                                     |
| `pnpm --filter @vesper/tools score:diff --db <vesper.db>`                                              | 计分切换评估：同一时刻分别用旧归类和重标结果算拾星，列出变化最大的考点、主考它的真题数变化和归类变了的已做题。只读                                                            |
| `node apps/desktop/scripts/run-trial.mjs`                                                              | 真模型试课：同一题的不同错误能否选中对应练习，以及提示后做对、替代解法、跨会话续测的记录。题库复制进内存库，不碰正式库                                                        |

教学检索（题目详情、按点找题、范围图、核查）优先读重标结果，逐题核对表仍然最优先。计分继续用旧归类，看过差异、确认后再切换。
