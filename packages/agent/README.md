# @vesper/agent

学习会话引擎：一种会话、多个阶段，AI 用工具切阶段、出题、记录。见 [docs/plan.md](../../docs/plan.md) 第 5 节。

| 文件             | 内容                                                                                                                                                                                                                                                                                                                           |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `prompts/*.md`   | 系统提示词，按段写：`base`（人设、阶段、控件、记录、考点和笔记）、`phases/*`（每个阶段一段）、`branch`（划词追问的支线）、`rules/*`（公式与定义、解题过程、出题、答错之后）。改完跑 `pnpm --filter @vesper/agent gen:prompts`；设置里可以按段覆盖（`prompts.overrides`）                                                       |
| `src/engine.ts`  | `SessionEngine`：发消息（可带图片、可开支线）、控件作答、纠正判分、读会话、按钮命令（结算、整理到笔记）、支线并入主线。一回合里模型调工具就并行执行、把结果交回模型，直到不再调工具，或出了控件要等作答                                                                                                                        |
| `src/tools.ts`   | 工具：`set_phase`、`bank_search`、`bank_get`、`open_question`、`ask_question`、`ask_confirm`、`grade_answer`、`record_question`、`log_mistake`、`log_paper`（讲题判卷出批改表）、`plan_init`、`plan_update`、`exam_focus`、`coverage`、`mark_taught`、`notes_search`、`notes_read`、`settle`。支线里不给切阶段、改计划图、结算 |
| `src/widgets.ts` | 控件和作答自动记录：选择题服务端直接判，填空和标准答案一致的直接判对，其余等模型 `grade_answer`；答错自动进错题本；纠正改作答记录和错题本；批改表逐行记分、逐行纠正；从 LearnHarness 导入的控件读出来时转成现在的格式                                                                                                          |
| `src/settle.ts`  | 结算：计分考点目录、按考点评估、改评估时按真实数据重算拾星、确认后写进 settlements（一个会话一份）                                                                                                                                                                                                                             |
| `src/notes.ts`   | 笔记库（Obsidian 仓库）：列 / 搜 / 读笔记；「整理到笔记」按仓库里的《笔记格式规范》起草（规划 → 写），写入前检查 Obsidian 里改没改过、覆盖前备份原文                                                                                                                                                                           |
| `src/files.ts`   | 会话里的图片：存在数据目录 files/uploads，交给模型时读成 base64（主模型直接看图）                                                                                                                                                                                                                                              |

测试用 pi-ai 的假模型按剧本回复（`ModelService.scriptFaux`），不联网、不花钱。`engine.test.ts` 里有 M3 完成标准要的两条端到端流程：「测底 → 计划 → 讲解 → 练习 → 结算」和「讲题」。
