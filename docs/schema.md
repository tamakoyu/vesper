# 表结构（M0 草案，待评审）

> 2026-11-22。代码在 [packages/db/src/schema.ts](../packages/db/src/schema.ts)，建表 SQL 是 drizzle-kit 生成的 [migrations/0000_init.sql](../packages/db/migrations/0000_init.sql)，笔记全文检索在 [0001_notes_fts.sql](../packages/db/migrations/0001_notes_fts.sql)。已经在内存 SQLite 里建过一遍，34 张表 + 1 张 FTS5 虚拟表都能建出来，中文全文检索也试过了。

## 1. 和计划第 4 节不一样的地方（要你拍板）

| # | 计划里写的 | 草案改成 | 为什么 |
|---|---|---|---|
| 1 | 作答事件存「题目 id 或题干快照」 | **会话里 AI 出的题、拍照录的错题也都进 `questions` 表**，用 `source`（AI 生成 / 会话）区分；作答事件和错题都必须指向一道题 | 现在 18 道错题里大部分没有 `bankId`，qlog 里的题也不在题库。统一以后，「这道题做过几次、错因、考点」都按题目 id 查，不用再拼快照。题库页默认只显示真题和习题 |
| 2 | 划词追问是「支线对话」 | 支线就是一个**子会话**：`sessions.parent_id` + 分叉的消息 + 选中的那段文字 | 支线里的消息、作答、计分直接复用会话那一套，不用另建表 |
| 3 | 阶段：测底、计划、讲解、练习、结算，讲题另算 | `phase` 枚举里讲题是单独一项 `review` | 讲题可以从任何阶段进入，用同一个字段记录最简单 |
| 4 | `momo_cache` | `momo_words`：一个单词一行，同步时整表替换 | 原 momo.json 有 3602 个词，按词查生词状态更方便 |
| 5 | `notes_index`（FTS5） | `notes`（文件元数据 + `[[链接]]`）+ `notes_fts`（FTS5，trigram 分词） | 反向链接要单独查；trigram 不用中文分词就能搜子串，代价是搜索词至少 3 个字 |

## 2. 计划里没有、草案新加的表

| 表 | 来源 | 作用 |
|---|---|---|
| `materials` | `bank.json` 的 `material`/`materialKey` + `engUnits.json` | 几道题共用的材料：英语文章、完形原文、408 综合题公共题干。现在每道题都复制一份，198 篇英语材料被存了 1144 次 |
| `practice_sets` / `practice_set_items` | `attempts.json` | 快练 / 模考 / 专项的一组题、限时、整套共用的手写板 |
| `question_tags` | `scoreMap.points[].methods` | 解题方法；M5 的母题题型也放这里（`kind = pattern`） |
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

## 5. 还没定、M1 再定的

- 原生模块：better-sqlite3（计划里写的）还是 Node 自带的 `node:sqlite`。后者不用 electron-rebuild，但 Electron 自带的 Node 版本里它是否稳定，要在 M1 打包时验证。
- 旧会话的完整格式要读 LearnHarness 的 `chats/` 才知道，M2 写迁移工具时再细化 `messages.parts` 的转换。
