# @vesper/subject-packs

科目包保存考纲、知识点、分值框架、题型和专项数据。见 [docs/plan.md](../../docs/plan.md) 第 6.2 节。

| 文件                                                    | 内容                                                                           |
| ------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `data/syllabus.json`                                    | 考纲考点树（数学一、408）：科目 → 模块 → 章 → 考点，考点带检索关键词           |
| `data/points.json`                                      | 每个考点下的细知识点（正式名 + 别名 / 旧名）                                   |
| `data/outline.json`                                     | 考试大纲条目 → 细知识点                                                        |
| `data/frame.json`                                       | 分值框架：数学 / 408 的模块分值，英语一、政治的完整框架                        |
| `data/verified.json`                                    | 逐题核过的知识点（按 科目/年份/题号）                                          |
| `LABELING.md`                                           | 题库标注规范（按小问的主考点、方法、考法、依据），重标脚本把规则原文放进提示词 |
| `data/boundaries.json`                                  | 相邻细点的冲突组（判定定义、是非特征、决策规则）和近邻组                       |
| `data/teaching-cards.json`、`data/teaching-drills.json` | 高频考法的教学卡和练习（模型草稿，练习答案经独立重做和数值核对）               |
| `data/wordlist/`                                        | 考研词表和默认真题词频（BSD-3-Clause，见 LICENSE）                             |

最初由 `tools/src/extract-plugin-pack.ts` 从 learnharness-kaoyan 插件导出。改了以后跑 `pnpm --filter @vesper/core test`（知识点重名、大纲条目对不上会报出来）。

## M3 教学标注试行标准

可复用的考法记录在 `data/pilot-patterns.json`，配套的单步诊断与无提示复验记录在 `data/pilot-drills.json`。主考缺口的逐项核查记录在 `data/gap-review.json`，每项写明候选题、提供依据的步骤、结论（漏标、仅作方法、仅作前置、需补诊断题、证据不足）和处置。核查结论只用于教学检索和摸底取证，不改变计分归类。教学检索返回标注版本和复核状态，目前这批使用第 1 版，状态为“试标草稿”。

| 标注单位     | 填写规则                                                                                                                                                |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 考法         | `id` 跨题复用，`name` 说明在什么条件下完成什么任务。用 `papers` 绑定具体试卷和题号，按 `parts[].part` 分小问。单选、填空、解答属于作答形式。            |
| 主考目标     | `targets` 通常取一个可单独检查的目录细点，确实同时考两点时可取两个。目录正式名在加载时解析为带所属考点的 ID。已有核对表负责计分，教学草稿独立保存。     |
| 一条合理解法 | 每条 `routes` 填入识别信号 `signal`、本路线所用方法 `methods`、必要前置 `requires` 和关键步骤 `steps`。有替代解法时另起一条，保留各自成立的条件。       |
| 错因假设     | `probes[].observation` 描述学生答卷上能看见的现象，`check` 给出下一步如何区分。只有作答支持时才写入个人判断。                                           |
| 补强及复验   | 每条练习链有稳定 ID、所属考法、目标细点、单步题和无提示迁移题。两题各存题面、答案、验算过程。出题时记录关联原题与改动，复验只支持本次实际观察到的能力。 |

### 首批独立试标的判定

| 数学一真题      | 采用的主考目标与分歧处理                                                                                                                 |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| 2024 年第 1 题  | 目标为判定奇偶性。负上限换元和考察导函数各是一条可验证的路线。                                                                           |
| 2014 年第 10 题 | 周期与奇偶性用于将区间外自变量归回已知区间。保留定积分求值、求原函数再定常数两条路线，可以单测归约时是否丢符号。                         |
| 2023 年第 11 题 | 目标为抵消后的主项匹配。独立试标强调泰勒展开，教学卡将其保留为一条解法，并分别为“展开系数错”和“截断过早”设置诊断。                       |
| 2018 年第 9 题  | 目标为幂指型极限。独立试标强调取对数及等价变形，教学卡拆出取对数和使用重要极限的路线。只对作答中体现的路线作判断。                       |
| 2013 年第 9 题  | 第二批新增。目标为导数的定义与隐函数求导，导数定义和洛必达两条路线都以隐函数的概念为前置。两组练习分别区分“没先求 f(0)”和“求导漏乘 y′”。 |

当前五份草稿覆盖函数基础与极限计算，共 4 组练习。后续沿用此标准扩大样本、记录分歧，达到复核条件后再更新正式归类。

## M5 专项数据

`chapterId` 使用考纲路径 `科目/模块/章`。`pointIds` 使用 `科目/模块/章/考点#细知识点正式名`，可在 `points.json` 里查。`patternIds` 使用 M3 的考法 ID。题库引用一律写 SQLite 的 `questions.id`。各文件中的条目 ID 和自编题 ID 应各自唯一，内容须核对成立条件、解法和答案后再写进科目包。

- `data/teaching-cards.json` 的数学教学卡可加 `specialty`，含 `chapterId`、`exampleQuestionId` 和 `variantQuestionIds`。卡片 `id` 就是考法 ID。继续用 `parts[].routes` 的识别信号、方法、前置与步骤，以及 `probes` 的易错诊断。例题与变式指向同一考法下不同的题库题。原有 `papers` 继续用卷名和题号。
- `data/math-formulas.json` 每条含 `id`、`chapterId`、`name`、`latex`、`conditions`、`derivation`、`pointIds`、`questionIds`。`latex` 填公式正文，推导按步骤写。无额外条件或相关真题时，相应数组可留空。
- `data/math-calculation.json` 每组含 `id`、`chapterId`、`name`、`source`。`source.kind` 为 `bank` 时用 `patternIds` 匹配题库中有答案的数学填空题，可用 `questionIds` 指定子集。`source.kind` 为 `authored` 时填 `questions`，每题有 `id`、`pointIds`、`stem`、`answer` 和 `analysis`。答案写可直接输入的最简形式。
- `data/concept-contrast-408.json` 每组含 `id`、`chapterId`、`name`、`concepts`、`dimensions`、`pitfalls`、`selfTests`。每个概念有 `name` 和 `pointIds`。每个维度有 `name`，`cells` 按 `concepts` 的顺序逐列填写。自测用 `{ "kind": "bank", "questionId": "…" }` 引用 408 单选题，也可写 `kind: "authored"`，字段与计算自编题相同，另填 `options`（`key`、`text`），`answer` 写正确选项的字母键。

校验可一次运行四个文件，也可用 `--file` 指定其中一个。用 `--dir` 指向待审草稿目录，省略时使用科目包数据目录。

```sh
pnpm --filter @vesper/tools specialty:check --structure-only
pnpm --filter @vesper/tools specialty:check --db /绝对路径/题库副本.db
pnpm --filter @vesper/tools specialty:check --db /绝对路径/题库副本.db --dir /绝对路径/草稿 --file teaching-cards.json
```

公开测试用 `--structure-only` 对应的规则核对格式、考纲和文件内部关系。带题库副本运行时，还会核对 M3 考法、题目 ID 和选题条件。报错会带文件名与字段路径。还需另行核对公式条件、推导和解答。
