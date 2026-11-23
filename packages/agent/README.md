# @vesper/agent

学习会话引擎：一种会话、多个阶段，AI 用工具切阶段、出题、记录。见 [docs/plan.md](../../docs/plan.md) 第 5 节。

| 文件             | 内容                                                                                                                                                                                                                             |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prompts/*.md`   | 系统提示词，按段写：`base`（人设、阶段、控件、记录）、`phases/*`（每个阶段一段）、`rules/*`（公式与定义、解题过程、出题、答错之后）。改完跑 `pnpm --filter @vesper/agent gen:prompts`；设置里可以按段覆盖（`prompts.overrides`） |
| `src/engine.ts`  | `SessionEngine`：发消息、控件作答、纠正判分、读会话。一回合里模型调工具就并行执行、把结果交回模型，直到不再调工具，或出了控件要等作答                                                                                            |
| `src/tools.ts`   | 工具：`set_phase`、`bank_search`、`bank_get`、`open_question`、`ask_question`、`ask_confirm`、`grade_answer`、`record_question`、`log_mistake`、`plan_init`、`plan_update`                                                       |
| `src/widgets.ts` | 控件和作答自动记录：选择题服务端直接判，填空和标准答案一致的直接判对，其余等模型 `grade_answer`；答错自动进错题本；纠正改作答记录和错题本                                                                                        |

测试用 pi-ai 的假模型按剧本回复（`ModelService.scriptFaux`），不联网、不花钱。
