# @vesper/subject-packs

科目包数据：考纲、知识点、分值框架、题型；以后还有母题、公式定理、概念辨析。见 [docs/plan.md](../../docs/plan.md) 第 6.2 节。

| 文件                 | 内容                                                                 |
| -------------------- | -------------------------------------------------------------------- |
| `data/syllabus.json` | 考纲考点树（数学一、408）：科目 → 模块 → 章 → 考点，考点带检索关键词 |
| `data/points.json`   | 每个考点下的细知识点（正式名 + 别名 / 旧名）                         |
| `data/outline.json`  | 考试大纲条目 → 细知识点                                              |
| `data/frame.json`    | 分值框架：数学 / 408 的模块分值，英语一、政治的完整框架              |
| `data/verified.json` | 逐题核过的知识点（按 科目/年份/题号）                                |
| `data/wordlist/`     | 考研词表和默认真题词频（BSD-3-Clause，见 LICENSE）                   |

最初由 `tools/src/extract-plugin-pack.ts` 从 learnharness-kaoyan 插件导出。改了以后跑 `pnpm --filter @vesper/core test`（知识点重名、大纲条目对不上会报出来）。
