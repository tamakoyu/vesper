# 表结构（M0 定稿）

> 2026-11-22。代码在 [packages/db/src/schema.ts](../packages/db/src/schema.ts)，建表 SQL 是 drizzle-kit 生成的 [migrations/0000_init.sql](../packages/db/migrations/0000_init.sql)，笔记全文检索在 [0001_notes_fts.sql](../packages/db/migrations/0001_notes_fts.sql)。已经在内存 SQLite 里建过一遍，34 张表 + 1 张 FTS5 虚拟表都能建出来，中文全文检索也试过了。

## 1. 和计划第 4 节不一样的地方（要你拍板）

| # | 计划里写的 | 草案改成 | 为什么 |
|---|---|---|---|
| 1 | 作答事件存「题目 id 或题干快照」 | **会话里 AI 出的题、拍照录的错题也都进 `questions` 表**，用 `source`（AI 生成 / 会话）区分；作答事件和错题都必须指向一道题 | 现在 18 道错题里大部分没有 `bankId`，qlog 里的题也不在题库。统一以后，「这道题做过几次、错因、考点」都按题目 id 查，不用再拼快照。题库页默认只显示真题和习题 |
| 2 | 划词追问是「支线对话」 | 支线就是一个**子会话**：`sessions.parent_id` + 分叉的消息 + 选中的那段文字 | 支线里的消息、作答、计分直接复用会话那一套，不用另建表 |
| 3 | 阶段：测底、计划、讲解、练习、结算，讲题另算 | `phase` 枚举里讲题是单独一项 `review` | 讲题可以从任何阶段进入，用同一个字段记录最简单 |
| 4 | `momo_cache` | `momo_words`：一个单词一行，同步时整表替换 | 原 momo.json 有 3602 个词，按词查生词状态更方便 |
| 5 | `notes_index`（FTS5） | `notes`（文件元数据 + `[[链接]]`）+ `notes_fts`（FTS5，trigram 分词） | 反向链接要单独查；trigram 不用中文分词就能搜子串，短于 3 个字符时用 LIKE 补足 |

## 2. 计划里没有、草案新加的表

| 表 | 来源 | 作用 |
|---|---|---|
| `materials` | `bank.json` 的 `material`/`materialKey` + `engUnits.json` | 几道题共用的材料：英语文章、完形原文、408 综合题公共题干。现在每道题都复制一份，198 篇英语材料被存了 1144 次 |
| `practice_sets` / `practice_set_items` | `attempts.json` | 快练 / 模考 / 专项的一组题、限时、整套共用的手写板 |
| `question_tags` | `scoreMap.points[].methods` | 解题方法；M5 的母题题型也放这里（`kind = pattern`） |
| `imported_grading_reports` | `reviews.json` | 旧讲题批改按原 ID 更新，保存会话、科目和逐题得分，可在错题本查看 |
| `mistake_reviews` | `mistakes.json` 的 `history` | 每次复习的 FSRS 评分。作答内容和判分说明在对应的作答事件里 |
| `widgets` | 新 | 会话里的控件和它当前的作答状态，方便查「还有哪些题没答」 |
| `activity` | `activity.json` | 手动补记的学习时长。会话和刷题的时长从各自的表算 |
| `model_usage` | `usage.jsonl` | 每个模型槽位的用量 |
| `note_exports` | `exportDrafts.json` | 「整理到笔记」的草稿，确认后才写进笔记库 |
| `import_runs` | 新 | 每次「从 LearnHarness 导入」读了哪个目录、各表加了多少、跳过多少 |

## 3. 约定

- **主键**：TEXT。迁移来的行沿用原 id，新行用 UUIDv7（按时间有序）。
- **时间**：Unix 毫秒整数。按天记的东西（分数快照、每日任务）存 `YYYY-MM-DD`。
- **考点 id**：直接用科目包里的路径，比如 `数学/高等数学/函数、极限、连续/无穷小与无穷大#等价无穷小替换`。现在 qlog 和 scoreMap 用的就是这种形式。知识点定义在科目包 JSON 里，库里不建外键。**代价**：科目包里给考点改名时，要附带一张「旧 id → 新 id」对照表，迁移时一起改。
- **迁移可以重复执行**：迁移来的行带 `origin`（来源文件）和 `origin_id`（原 id），有唯一索引，重复导入时按原 id 更新，不会重复插入。
- **能力模型 `ability` 是缓存**：随时可以从作答事件整表重算。

## 4. LearnHarness 数据怎么迁

数据目录：`~/Library/Application Support/LearnHarness/data/plugins/kaoyan/data/`，只读，不改原文件。

| 原文件 | 现有规模 | 去向 |
|---|---|---|
| `bank.json` | 4838 题（真题 2887 / 习题 1951） | `questions`；`material` 拆进 `materials`；`images`/`figures` 进 `question_assets`；`topics` 原样保留 |
| `engUnits.json` | 198 篇 | `materials`（directions、translation、bookVocab） |
| `scoreMap.json` | 2052 题有考点，3684 题有细知识点 | `question_points`（`map` → `scored`，`points[].tested` → `tested`）；`methods` → `question_tags` |
| `difficulty.json` | 4838 | `question_difficulty`（标准版本记作 1） |
| `attempts.json` | 2 套 | `practice_sets` + `practice_set_items`；套内作答 → `answer_events`（`context = quick/exam`） |
| `bankLog.json` | 8 条 | `answer_events`（按 `source` 映射 `context`） |
| `qlog.json` | 5 条 | 先建 `questions`（`source = 会话`）+ `question_points`（来自 `pointIds`），再写 `answer_events` |
| `mistakes.json` | 18 道 | 没有 `bankId` 的先建 `questions`；错题本身 → `mistakes`（`card` 展开成 FSRS 各列）；`history` → `answer_events`（`context = redo`）+ `mistake_reviews` |
| `settlements.json` | 3 条 | `settlements` |
| `coverage.json` | 14 条 | `coverage` |
| `scoreHistory.json` | 3 天 | `score_snapshots` |
| `vocab.json` | 11 词 | `vocab` |
| `momo.json` | 3602 词 | `momo_words`；进度存 `settings` |
| `dailyDone.json` | — | `daily_done` |
| `activity.json` | 25 条 | `activity` |
| `exportDrafts.json` | — | `note_exports` |
| `usage.jsonl` | — | `model_usage` |
| `settings.json` | 14 项 | `settings`。**`momoToken` 现在是明文存的，迁移时搬进系统钥匙串**；模型配置不迁，需要重新登录 |
| LearnHarness `chats/` | — | `sessions`（`archived_from = learnharness`，只读）+ `messages`；宿主的题目控件转成静态的 `widgets`（`status = expired`） |
| 不迁 | | `hostPrompts.json`（功能删掉）、`bank.before-reimport.json`、`removed-english-mistakes.json`、`*-progress.json`、`backup-*`、`noteBackups/` |

**作答结果怎么映射**（qlog 的中文结果 → `result`）：独立做对 → `correct`，提示后做对 → `hinted`，部分对 → `partial`，粗心错 → `careless`，其他错 → `wrong`。迁移时遇到没见过的写法，记进 `import_runs` 的跳过数，不猜。

## 5. M2 加的列（迁移 0002）

| 表.列 | 为什么 |
|---|---|
| `questions.points_empty` | AI 看过、判断没有可归的细知识点（原 scoreMap.points 的 `empty`），不再排进待归类 |
| `answer_events.point_ids` | 这次作答实际考到的细知识点（会话里 AI 判的，原 bankLog / qlog 的 `pointIds`），计分优先用它 |
| `answer_events.source_label` | 来源说明（快练 / 模考 / 教学会话 / 错题重做 …），只用于显示 |
| `mistakes.topic`、`mistakes.source` | 错题本里显示的考点名、在哪里记下的 |
| `mistakes.redo_variant` | LearnHarness 错题保存了选择版、所关联的题库原题没有选项时，保留重做用的题干、选项和答案。复习进度与作答仍关联原题 |
| `practice_sets.result` | 交卷结果：总分、得分、用时、英语复盘（错因、讲解、生词、下一篇） |
| `settlements.version` | 1 = 旧版结算：练习评估里已经包含那次会话的错题，计分时那些错题不再单算 |

**迁移时的对应**（实现在 `tools/src/learnharness/import.ts`，验收 `pnpm --filter @vesper/tools lh:verify`）：

- 作答事件按插件 `progress.events()` 的顺序写：先题库题（快练 / 模考 → bankLog → 错题本身 → 重做），再会话题。同一时刻的几条证据先后会影响能力模型的起点，所以计分读库时按 rowid。
- 错题指向一次作答（`first_event_id`）：同一会话已有 bankLog、或快练交卷时顺带进错题本的，指向那一条；否则新建一条「做错」（错因是计算失误 / 审题错误的记作 `careless`）。
- 快练 / 模考里没作答的题不算做过；会话文件已经删掉的会话建一个空壳（`archived_from = learnharness`），作答和结算仍然归在它下面。
- 墨墨 token 交给钥匙串（命令行导入时跳过，到设置里重新填）；模型配置不迁。
- **暂不迁**：`pages.json` 的整卷页图（题目自己的图已迁，M4 看原卷时补表）、`exportDrafts`。

## 6. 还没定、M1 再定的

- 原生模块：better-sqlite3（计划里写的）还是 Node 自带的 `node:sqlite`。后者不用 electron-rebuild，但 Electron 自带的 Node 版本里它是否稳定，要在 M1 打包时验证。
- 旧会话的完整格式要读 LearnHarness 的 `chats/` 才知道，M2 写迁移工具时再细化 `messages.parts` 的转换。

## 7. A6-R 模型用量（迁移 0007、0008）

`model_usage` 对每次模型流式调用记录一行。`input_tokens` 是 pi-ai 拆分后的未缓存输入，`cached_tokens` 是缓存读，`cache_write_tokens` 是缓存写。Completions 取原始 `prompt_tokens`、Responses 取原始 `input_tokens` 存为 `context_tokens`，两者都包含缓存读写，正常情况下等于拆分后的三项之和。`context_window` 取请求模型的目录值。

Completions 的 `completion_tokens_details.reasoning_tokens` 与 Responses 的 `output_tokens_details.reasoning_tokens` 经 pi-ai 映射为 `usage.reasoning`，写入 `reasoning_tokens`。推理已含在 `output_tokens` 中。缓存、推理分项或总输入未报告时留空，明确报告的零原样保留。ChatGPT 订阅沿用 `openai` 提供商的 OAuth 和 `openai-responses` 适配器。OAuth 刷新、模型列表及连接测试均跳过用量记录。

主线和支线的 Responses 请求各用自己的会话 ID 作为前缀缓存键。独立调用、摘要、整理笔记和 Completions 沿用自动缓存。

`breakdown` 是适配前输入的估算，字段为 `system`、`tools`、`history`、`toolResults`、`images`、`current`。A3 摘要请求把待整理内容计入历史，嵌入主线请求的早期摘要也属于历史。`ok` 表示模型流是否正常结束，`stop_reason` 保留结束原因，`ms` 记录耗时。旧行的 `purpose` 使用 `unknown`，原先缺少的明细留空。

调试留档由 `VESPER_TRACE_MODEL=1` 启用，文件写到数据目录的 `traces/YYYY-MM-DD.jsonl`。每行保存适配前的完整请求和适配器返回的用量，图片块记录格式、字节数、SHA-256 和能识别的尺寸。

## 8. M6 D1 局域网配对（迁移 0009）

| 表.列 | 作用 |
|---|---|
| `ipad_devices.id` | 设备主键，UUIDv7 |
| `ipad_devices.name` | 默认设备名带配对时间，可在设置里改名 |
| `ipad_devices.token_hash` | 设备令牌的 SHA-256 十六进制摘要，唯一索引，用于鉴权 |
| `ipad_devices.paired_at`、`ipad_devices.last_seen_at` | 配对时间和最后一次通过鉴权的访问时间，Unix 毫秒 |

`settings` 的 `ipad.lan` 保存开关和已选端口。作废设备时删除对应行。10 分钟一次性配对口令只在服务进程的内存中保留。


## 9. M5 C4 笔记库索引（迁移 0010）

`notes.path` 是当前库内的 Markdown 相对路径，分隔符统一用 `/`。已存的 `mtime`、`size`、`hash`、`links` 分别记录修改时间、字节数、原文 SHA-256、正文中的双链目标。迁移新增 `ctime`（文件状态变更时间，毫秒）和 `vault`（所选目录真实路径、设备号和 inode 的摘要）。迁移清理旧的可重建索引。新索引以相同的 `rowid` 在同一事务里更新 `notes` 与 `notes_fts`，换库时清理上一库的记录。Markdown 文件仍是正文的来源。

启动时按时间和大小检查，元数据有变化时核对哈希，只给正文有变化的文件重建索引。macOS 和 Windows 使用 Node 的递归文件监听，Linux 或监听异常时用轮询。忽略隐藏目录及符号链接。应用写入后立即更新索引。附件只在预览请求时读文件，反向链接按双链目标解析到的文件路径查找。

`notes_fts` 沿用迁移 0001 的 FTS5 trigram，三个字符起可直接查中文子串。更短的词用参数化 LIKE。若 SQLite 有 FTS5 但缺少 trigram，迁移使用 unicode61 建表，查询全部走 LIKE。已在 Node 22（SQLite 3.51.2）和 Electron 45.4.1 的 Node 模式（SQLite 3.54.1）验证 trigram，另用合成库覆盖了 unicode61 下的中文查询。

`note_exports` 沿用原草稿、确认、备份和写入状态。确认导出与笔记编辑共用相对路径校验和原子文件写入。

## 10. H5 划词标注（迁移 0012）

| 表.列 | 作用 |
|---|---|
| `session_marks.id`、`created_at` | UUIDv7 和建立时间（Unix 毫秒） |
| `session_marks.session_id`、`message_id` | 主线会话及助手消息的 ID，都是级联删除的外键。按 `session_id` 建索引 |
| `session_marks.kind` | `weak` 薄弱点或 `key` 重点 |
| `session_marks.quote`、`occurrence` | 划出的原话最多 4000 字，公式写作 `$…$`。忽略空白后，按同一条消息里原话第几次出现定位，从 0 开始 |

`GET /api/sessions/:id` 的 `SessionView.marks` 带回标注。用 `POST /api/sessions/:id/marks` 新增，每会话最多 200 条，同一位置的相同原话改类型。用 `PATCH /api/marks/:id` 改类型、`DELETE /api/marks/:id` 取消。写入后广播 `session.changed`。存档和支线的标注为空。消息重试时由外键清理标注，清空会话内容时显式清理该会话的标注。

## 11. H6a 标准答案解析（迁移 0013）

| `question_solutions` 列 | 作用 |
|---|---|
| `question_id` | 题目 ID，主键，删除题目时级联清理 |
| `content` | JSON，含答案、各小问步骤及关键说明、考法、知识点、技巧和可选的存疑说明。各段的文字为 Markdown |
| `basis` | 题干、选项、材料、标准答案和题库解析的 SHA-256。读取时若与当前题面不符，返回 `stale: true` |
| `prompt_version`、`model`、`created_at` | 提示词版本、生成时的「提供商/模型」和写入时间（Unix 毫秒） |

`GET /api/questions/:id/solution` 读取状态和已存内容。`POST /api/questions/:id/solution` 按需启动生成，`again: true` 强制重写。生成中和重写失败时仍可读取上一份解析，成功写入时一次替换整行。运行和失败状态保存在服务进程内存中。生成结束会广播 `data.changed` 的 `solution` 主题，桌面和配对 iPad 据此刷新。模型用量使用 `purpose = solution`、`slot = main`。

## 12. H8 学习计时（迁移 0014）

| 表.列 | 作用 |
|---|---|
| `study_time.id`、`session_id` | 计时段的 UUIDv7 和主线会话 ID。主线和支线共用计时，物理删除主线时级联删除 |
| `study_time.started_at`、`ended_at`、`seconds` | 段的起止为 Unix 毫秒，`seconds` 为四舍五入的有效整秒。按会话和起点各建一个索引 |
| `study_time.phase`、`node_id` | 可空的学习阶段与计划节点。暂停、换阶段、换节点和本地午夜切段。补记离开用时按实际区间分天，节点留空。节点 ID 直接保存为文本，便于保留删会话前的时长 |
| `sessions.timer` | 可空 JSON。`extra` 为基准时间之上的加时分钟数，`askedTargets` 为已提醒的目标分钟数组，兼容旧 `asked` 单值。`askedEarly` 记录是否已提醒提前学完 |
| `session_marks.point_ids` | 可空 JSON 字符串数组。新建薄弱标注或改为薄弱时，从当前计划的进行中节点取点。改为重点时清空。重新关联薄弱点时，`created_at` 更新为标薄弱的时间 |
| `messages.parts` | 用户消息可追加 `{ "type": "time", "text": "〔已学 …〕" }`。随消息固定保存，主线模型上下文按原样重放。会话视图、纯文字读取、笔记整理、摘要和支线引用省去该部分 |
| `answer_events.duration_ms` | 沿用已有字段。选择、填空、解答记录题目首次出现在服务端消息流至提交之间的有效计时，延迟判分沿用提交时记录的用时 |

逻辑删除会话会清空标题及对话。保留学习记录时，用时仍可按会话 ID、保留的科目和日期汇总。勾选回退时，删除该会话及支线关联的学习记录和用时。计时段靠约 30 秒一次的检查点和切段时落库，服务重启从已存的整秒累计重新开始。

## 13. H10b-2「你来一步」

`widgets.payload.step = true` 表示讲解中的引导练习。题干、选项、参考答案和解析沿用 `questions` 里的会话题格式。学生的答案、草稿引用、评判结果和反馈沿用 `widgets.state`，模型照常收到会话消息中的「【作答】」。手写笔迹仍使用 `ink`，由控件状态引用。

`widgets.event_id` 留空，出题时不写 `question_difficulty` 或 `question_points`，答题、模型评判及学生纠正均不写 `answer_events` 或 `mistakes`。因此以作答事件汇总的覆盖、掌握度、能力和拾星沿用原有查询。测底进度还会直接数控件，这条查询明确排除 `step = true`；旧控件没有该字段时照常处理。

已有的控件 JSON 足以保存引导练习及评判，因此无需新增表、字段或迁移。

## 14. H9d 题面 AI 纠错

无需迁移。原题仍在 `questions`，最近一次勘误的撤销快照仍在 `settings["bank.typos"]`。

- `POST /api/questions/:id/ai-fix` 接收 `{ field, start, end, selected, baseline }`。字段为 `stem`、`answer`、`analysis` 或 `options.<原选项编号>`。选项基线是该项的完整正文。偏移按原始 Markdown/LaTeX 的 UTF-16 代码单元计，左闭右开，`selected` 必须等于 `baseline.slice(start, end)`。划选碰到公式时，客户端带上整式及定界符。
- 主模型用量记为 `slot = main`、`purpose = typo-fix`。无修改返回 `{ changed: false }`。成功返回 `{ changed: true, fixed, reason, fixId }`，`fixed` 是完整字段正文。找不到题返回 404，基线冲突返回 409，非法选区、模型失败和校验失败返回错误信息。
- 调模型前和落库事务内都核对基线。选区外必要的相邻文字最多各带两个字，碰到公式时严格按选区边界校验；前后缀逐字保留，公式定界符配对。普通文字的实际差异限于同一个段落、最多 128 个 UTF-16 代码单元。只替换命中选项的正文。写入原题和单步快照后广播 `bank`、`practice`、`mistakes`。
- `relabel/typo-fixes.jsonl` 每行原有 `at`、`questionId`、`before`、`after`。AI 修改额外记录 `source: "ai"`、`reason`（模型的一句话说明）、`fixId`（本次修改的唯一标识）。对应的 `bank.typos[id]` 带同一 `fixId`；旧记录和手工勘误沿用原格式。
- `DELETE /api/questions/:id/typo?fixId=…` 恢复最近一次快照。提供的标识已失效时返回 409。配对 iPad 可调用 AI 纠错并撤销最近一次 AI 修改，手工编辑和略过仍限桌面。

### 14.1 I2 AI 勘误清单

`GET /api/questions/ai-fixes` 返回全科目的 AI 勘误记录数组，按 `at` 从新到旧排列，同一毫秒内后写入的先显示。读取 `relabel/typo-fixes.jsonl` 中 `source` 为 `ai` 的有效记录。文件不存在时返回 `[]`，格式错误或无法识别单个改动字段的行跳过。配对 iPad 可读取此 GET。

每条记录包含 `fixId`、`questionId`、`title`（题目的显示名）、`at`（Unix 毫秒时间戳）、`field`、`reason`、`before`、`after`、`status`。`field` 沿用 AI 纠错的字段名，`before` 和 `after` 是该字段的完整文本或 `null`。选项按编号取正文。题目已删除时用 `questionId` 作为 `title`。

| `status` | 以查询时的题面为准 |
|---|---|
| `active` · 生效中 | 当前字段与 `after` 相等 |
| `undone` · 已撤销 | 当前字段与 `before` 相等 |
| `changed` · 之后又被改过 | 与两份快照的字段值都不同，或对应选项已不存在 |
| `deleted` · 题目已删除 | 当前题库找不到该题 |

## 周测和有效时间（0015，2026-12-14）

- `study_logs`：看书、看视频的离线计时。`status` 是 `running / unverified / verified`，同时只能有一个 `running`；`set_id` 指向那一套出口题，两题都对才是 `verified`。
- `weekly_reviews`：一周一行，`week_start` 是周一。`set_id` 是那套周测，`words` 是单词抽查（题目、作答、对错、释义），`applied` 是用户写进下周计划的调整编号。
- `momo_days`：墨墨每天的进度和学习秒数，同步时更新当天一行。
- `practice_sets.mode` 多了 `weekly`（周测）、`check`（出口题）、`kickoff`（起步题）；作答事件的 `context` 仍是 `quick`，用 `source_label` 区分，计分不变。每题的把握记在 `result.answers[题].confident`。
- 设置键：`study.targets`（每科每天目标分钟）、`weekly.since`（哪天开始有周测）。
