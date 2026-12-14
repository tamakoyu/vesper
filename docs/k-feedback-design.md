# K 段：每周反馈、有效时间和可编辑的计划页（2026-12-14 用户定）

用户原话：「每周都必须有一次机会，让你发现自己到底学得怎么样」「我想避免那种假努力以及学不进去」「计划页做好一点，不要只能看当天的，并且我要能够编辑」「直接全部做完」。最后一句是对本方案的整体同意，界面不再单独等样板确认，但**不得改动既有控件的形状、文字和位置**（第 14 节）。

每天目标：数学 90、408 60、英语 30 分钟（周一到周六），周日小测和复盘。

## 0. 不变的

- 计分算法和参数不改，`lh:verify` 必须一致。小测、出口题、起步题的作答事件沿用 `context: "quick"`，只用 `source_label` 区分（「周测」「出口题」「起步」），这样计分引擎不用认新来源。
- 笔记库文件只改用户动到的那几行；写之前核对原行，文件被改过就拒绝并提示刷新；保留 BOM 和换行符；临时文件改名写入。
- 测试只用合成数据和临时笔记库。

## 1. 计划页（任务 k7）

周计划仍是笔记库 `计划/YYYY-MM/*周计划.md`，格式见 `today.ts` 的 `dayPlan` 和 `today.test.ts`。页面是这些文件的另一种看法和改法。

### 1.1 文件读写 `packages/agent/src/study/plan-file.ts`

```ts
export interface WeekTask { line: number; raw: string; text: string; done: boolean; date: string | null /* YYYY-MM-DD */; daily: boolean; group: string; subject: string /* 数学 408 英语 政治 其他 */ }
export interface WeekPlan { path: string; title: string; start: string; end: string; groups: { name: string; subject: string }[]; tasks: WeekTask[]; rest: { date: string; subject: string }[]; reflection: { done: string; stuck: string; next: string } | null }
export function listWeeks(root: string, from: string, to: string): WeekPlan[]   // 和区间有交集的周，按开始日期排
export type PlanEdit =
  | { op: "update"; line: number; raw: string; text?: string; date?: string | null; subject?: string; done?: boolean }
  | { op: "add"; text: string; date: string | null; subject: string; daily?: boolean }
  | { op: "remove"; line: number; raw: string }
  | { op: "reflect"; field: "done" | "stuck" | "next"; text: string }
export function editWeek(root: string, path: string, edits: PlanEdit[], now?: Date): { before: string; after: string; week: WeekPlan }  // 一次多项，全成或全不成
export function createWeek(root: string, start: string /* 周一 */): WeekPlan
export function restoreWeek(root: string, path: string, expected: string, content: string): WeekPlan  // 现在的内容等于 expected 才写回
```

- 一周从周一到周日；跨月、跨年的周也要对（现有文件有 12/28–12/31 这种到月底截断的周，照文件标题里的区间）。
- 日期写在任务开头（`12/15 内容`）；「## 今日任务（11/30 周一）」这种旧格式也能读，改日期时补上日期前缀。
- 改科目 = 把行移到对应 `###` 小节（没有就新建一节，放在「本周任务」末尾）。
- 「每日安排」表跟着走：只重写受影响的（日期，科目）那一格，内容是那天该科任务文字用「 ＋ 」连起来，前面带上该科「每日…」任务的简短写法（去掉括号和「每日」）；没有任务写「—」。没有这张表、没有那一列或那一行就不动。表格里出现的 `|` 换成 `｜`。
- 任务文字里的换行压成空格，去掉首尾空白，空文字拒绝。保留 `✅ 日期` 的写法，勾选逻辑和 `toggleTask` 一致。
- 反思三项对应「✅ 本周完成：」「⚠️ 卡住 / 待改进：」「📌 下周调整：」三行，没有这一节就在文件末尾补；多行内容写成下级列表（两个空格缩进），读回时还原。旧格式是 `### ✅ 本周完成` 小标题加下面的列表，也要能读能改。
- `createWeek`：已有覆盖这一周的文件就报错；从最近一份周计划抄小节标题和「每日」任务，不抄带日期的任务；文件名和月目录照现有命名（`2027-01/2027-01-第1周-周计划.md`，周次按该月已有文件顺延），frontmatter、标题行格式照现有文件。跨月的周截到月底还是写整周：写整周，放在周一所在的月。和已有的截断周重叠时，开始日期从没覆盖的那天算起。
- `dayPlan` 顺带改一处：表格写了「休息」的科目，当天**写明日期**的任务仍然要显示（原来整科跳过）。没有带日期任务时仍然是休息。

### 1.2 接口 `packages/server/src/routes/plan.ts`

- `GET /api/plan?from=&to=` → `{ weeks, examDate, stages }`；没设笔记库返回 400「还没设笔记库」。
- `POST /api/plan/edit` `{ path, edits }` → `{ week, undo }`；`undo` 是服务端内存里记的编号（最多留 50 份）。
- `POST /api/plan/undo` `{ undo }`；`POST /api/plan/week` `{ start }`。
- 每个文件每天第一次改之前，把原文存到数据目录 `plan-backups/<日期>/<原路径>`。
- 改完 `ctx.changed("today")`。iPad 配对设备一律拒绝（和今日页周计划的规则一致）。

### 1.3 页面 `apps/web/src/pages/plan.tsx`，样式 `apps/web/src/styles/pages/plan.css`

导航在「今日」后面加「计划」，只在电脑上有；路由 `/plan?view=week|month&date=YYYY-MM-DD`。

- **标题区**：左边大字写「12 月 14 日 – 20 日」和一行小字的本周标题；右边「周 / 月」两段切换、上一段、今天、下一段。上一段、下一段是图标按钮，有 aria-label。
- **周视图**：一张表。行是周一到周日，列是日期、数学、408、英语；有「其他 / 政治」任务时才多一列「其他」。今天那一行用粗一点的左侧细线和「今天」两个字标出。每格里是任务：勾选框 + 文字。过去没做完的正常显示，不变红。
  - 表上面一行「每天」：每日任务（如「150 词」），同样可改。
  - 表下面「没定日期」：没写日期的任务。
  - 周日小测这类「其他」科目的任务，当天数学、408 都休息时横跨这几列显示。
- **月视图**：七列日历，覆盖整月所在的完整周。每天列出各科任务（每科一行、超长省略），右上角写「完成数/总数」；点一天进入那一周并定位到那天。没有计划的日子留空。
- **编辑**：
  - 点任务文字 → 原地变成输入框，下面一行是日期、科目两个下拉和「删除」。回车保存，Esc 取消，点别处保存。
  - 每格悬停或键盘聚焦时出现「＋」，点了在格子底部出现输入框；回车保存后留着接着加，Esc 收起。触屏一直显示。
  - 任务能拖到别的日期或科目的格子（HTML5 拖放）；拖动时目标格子用细边标出。键盘用户用日期下拉完成同样的事。
  - 删除、移动、修改不弹确认，用现有 `toast` 给「撤销」。先看 `motion.tsx` 的 toast 支不支持操作按钮。
  - 文件被 Obsidian 改过导致保存失败时：toast 写明原因，重新拉数据，**保留用户正在输入的文字**。
- **本周复盘**：周视图最下面三个可编辑的多行框「完成了什么」「卡在哪里」「下周怎么调」，失焦保存。留一个 `weekFooter` 插槽，后面的任务在这里放小测成绩。
- **没有计划文件的一周**：显示「这一周还没有计划」和「新建这一周」。
- 加载、空、出错三种状态都要有；720px 宽不横向滚动（窄屏时表格改成按天分组的列表）。
- 今日页「今日任务」标题右侧加文字链接「本周计划 →」。今日页其余不动。

## 2. 周测、复盘、有效时间（任务 k1，只做数据和接口）

### 2.1 表（迁移 0015，照 `packages/db` 现有做法改 schema、写 SQL、重新生成 `migrations.gen.ts`）

- `study_logs`：`id`、`subject`、`label`、`point`（可空）、`started_at`、`ended_at`（可空）、`seconds`、`status`（`running | unverified | verified`）、`set_id`（可空，出口题那一套）。
- `weekly_reviews`：`week_start`（主键，YYYY-MM-DD 周一）、`set_id`、`words`（JSON）、`applied`（JSON，用户确认了哪些调整）、`applied_at`、`created_at`。
- `momo_days`：`date` 主键、`finished`、`total`、`seconds`。`syncMomo` 每次拿到今日进度就更新当天一行（接口的 `study_time` 是毫秒）。

### 2.2 选题 `packages/agent/src/study/weekly.ts`

`practice_sets.mode` 新增 `weekly`（周测）、`check`（出口题）、`kickoff`（起步题）。三者不出现在练习页的「最近」列表里（`recentSets` 已按 mode 过滤），但今日页要能拿到没做完的。

**范围** `scopeOf(text, subject?)`：从文字里找出提到的所有章和考点（复用 `today.ts` 的 `practiceOf` 思路，但返回全部而不是第一个；「高数」「线代」这类前缀要能忽略）。

**周测组卷** `createWeekly(sqlite, { planTexts, now })`：

- 这周学过的考点 = 本周计划里数学和 408 任务文字的范围 ∪ 本周 `coverage`、`settlements`、`answer_events` 涉及的考点。计划里「周日小测：…」那一行若写了范围，数学和 408 就以它为准（用户可以改这行来定范围）。
- 数学 8 题，只出单选和填空，难度档 1–3（不够再放宽到 4）：4 题出自本周考点；2 题出自前 7–28 天学过的考点；2 题和本周错题同考法（`pattern_id`，没有就同考点）但不是同一题。某一类不够就由前一类补足。同一考点最多 3 题。优先没做过的；三天内做过的不出。
- 408 5 道单选，范围同上；本周没学 408 就不出。
- 英语阅读一篇（按材料整组），优先没做过的、2018 年以前的。
- 有答案且能自动识别正确选项（`correctChoiceOf`）的选择题才能入选；插图题照常。
- `minutes` = 数学每题 5 + 408 每题 1.5 + 阅读 18，取整。`subject` 写「综合」。同一周只有一套：已经有没做完的返回原来那套，已交卷的报错。周一做的算上一周（`weekStartFor(now)`：周一且上一周没交过小测时返回上一周的周一）。

**把握**：`Answer` 加可选 `confident?: boolean`，随草稿保存、随 `result.answers` 留下。

**单词抽查**：`weeklyWords(sqlite, weekStart)` 从 `momo_words` 里近 7 天学过的随机取 20 个，存进 `weekly_reviews.words`，重复请求返回同一批。提交 `[{ word, meaning }]`，用 cheap 槽一次问模型判对错并给简短中文释义（空着的直接判错，不问模型）；模型不可用时返回 `graded: false`，由用户自己逐个判。没用墨墨就没有这一步。

**出口题** `createCheck({ text, subject, logId })`：按文字范围出 2 题（英语出不了就不出，英语的离线时间直接算未验证），难度 1–2 档优先。两题都对 → 对应 `study_logs` 变 `verified`。`correctItem` 纠正判分后要跟着变。
**起步题** `createKickoff({ text? })`：1 题，难度最低的可用档，优先今天计划里的范围，其次最近答错的考点。

### 2.3 有效时间 `packages/agent/src/study/effort.ts`

`effortBetween(sqlite, from, to)` 按天、按科返回 `{ verified, unverified }` 秒数：

- 会话计时 `study_time`：科目取会话的 `subject`（支线跟主线）；那天在这个会话里有计分作答（「你来一步」不算）就是 verified，否则 unverified。没有科目的归「其他」。
- 已交卷的 `practice_sets`：`elapsedSec` 按各科题数分，verified。放弃的不算。**上限**：单套不超过 `minutes` 的 2 倍，没有时限的不超过每题 15 分钟，防止开着不做。
- 错题重做 `activity` 里 `kind = 'redo'`：verified。先确认和 `practice_sets` 不重复计。
- 墨墨 `momo_days.seconds`：英语 verified。
- `study_logs`：按 `status`；`running` 的不计。单段最多 120 分钟，超过按 120 分钟。
- 跨天的段按天切。

目标存设置 `study.targets`，默认 `{ 数学: 90, 408: 60, 英语: 30 }`；周日目标为空，只有小测。

`quietDays(sqlite, now)`：最近一次有学习（除墨墨外的任何作答或计时）到今天隔了几个整天。

### 2.4 复盘 `weeklyReview(sqlite, weekStart)`

纯计算，不问模型：

- `quiz`：每科做对几题 / 几题、得分、用时；`overconfident`（有把握却没全对）、`lucky`（没把握却做对）的题目列表，带考点名和题号。
- `points`：本周考点逐个的状态。`solid` = 在**两个不同的日子**各独立做对至少一次，且最近一次是对的；`shaky` = 对过但不够两天，或最近一次错；`weak` = 本周测过且没对过；`untested` = 讲过或计划里学过、之后没有作答。提示后做对（`hinted`）不算独立做对。
- `effort`：本周每科 verified / unverified 分钟、目标分钟、独立做对题数。
- `words`：对几个 / 几个。`mistakes`：到期几道、最早拖了几天。
- `previous`：上一周同样的数字，没有就是 null。
- `adjustments`：最多 3 条 `{ id, text, reason, shift?: { subject, days }, tasks: { date, subject, text }[] }`，日期都在下一周。规则按优先级：
  1. 数学正确率 < 60%：`shift: { subject: "数学", days: 2 }`，周一、周二各一条「补弱：<考点>（同考法 5 题）」。60%–80%：周一到周四各一条「补弱 20 分钟：<考点>」。考点取小测里错的，`overconfident` 的排前面。
  2. 408 正确率 < 60%：同样 shift 1 天；60%–80%：两条补弱。
  3. 有 `weak` / `overconfident` 且前面没覆盖到的考点：周三「复测：<考点> 换题 2 道」。
  4. 到期错题 ≥ 10：周一到周五每天「重做到期错题 5 道」。
  5. 未验证时间超过一半：「看完书先做 2 道出口题再停表」（没有任务）。
  6. 有 `untested`：周二「先测再学：<考点> 2 题」。
- 每科题数少于 3 时不按正确率下结论，只列错题。

### 2.5 接口 `packages/server/src/routes/weekly.ts`

- `GET /api/weekly` → 这周的状态：`{ weekStart, set: { id, status } | null, wordsDone, reviewReady, isDue }`（`isDue`：周日，或周一且上周没做）。
- `POST /api/weekly/start` → `{ id }`；`GET /api/weekly/:weekStart/words`、`POST /api/weekly/:weekStart/words`（提交或自己判）；`GET /api/weekly/:weekStart/review`。
- `POST /api/weekly/:weekStart/apply` `{ ids }`：这一轮先只存进 `weekly_reviews.applied`，写进计划文件由 Claude 在合并后接上；留一个清楚的函数入口。
- `GET /api/effort?from=&to=`、`PUT /api/effort/targets`、`GET /api/effort/today`（今天各科已验证 / 未验证 / 目标、进行中的 `study_logs`、`quietDays`、没做完的出口题）。
- `POST /api/study-logs` `{ subject, label }` 开始（同时只能有一个进行中）；`POST /api/study-logs/:id/finish` `{ check: boolean }` → `check` 为真时返回出口题 `{ setId }`；`DELETE /api/study-logs/:id`。
- `POST /api/kickoff` `{ text? }` → `{ id }`。
- iPad 能做小测、出口题、起步题；读计划文件的部分在 iPad 上不返回文件内容。

## 3. 今日页、小测、复盘界面（任务 k3，等 k1、k7 合并后做）

- **今日页**在「继续 / 到期 / 拾星」下面加一节「今天的时间」：三科各一行，科目名、`已验证 / 目标` 分钟、细进度条（未验证的部分用虚线），右侧「开始计时」。进行中时那一行显示走表和「学完了」；点「学完了」出「做 2 道出口题」和「先不测」两个按钮。标题右侧文字按钮「10 分钟起步」。
- **周日**这一节上面多一行「周日小测」：约几分钟、一个主按钮「开始小测」；做完后变成「看复盘」。周一补做时写「补上周的小测」。
- **保底日**：今日任务标题旁文字按钮「今天只做保底」。打开后今日任务只剩三行：单词、3 道到期错题、今天第一项数学任务，合计约 45 分钟；旁边「恢复完整计划」。`quietDays ≥ 2` 时自动打开，并且不显示「之前没完成的 N 项」。状态记在 `daily_done`（键 `@保底日` / `@完整计划`）。
- **练习页**：`weekly` 每题下面「有把握 / 没把握」两个选择，交卷前没标的当作没标，不拦交卷；小测中不显示正确答案、解析和任何求助入口。交卷后有单词就进单词抽查，再进复盘。`kickoff` 交卷后给「再来一道」和「回到今日」。`check` 交卷后写明这段时间算没算验证。
- **复盘页** `/review/$week`：一屏读完。顶上大字是三科做对数；然后「有把握却做错」的题；考点状态按 没测过 / 不会 / 不稳 / 会了 分四行列名字；时间一行；最后是最多 3 条调整，每条一个勾选框，一个主按钮「写进下周计划」。计划页周视图底部有「看这周的复盘」。
- 文案用短句，不放说明性文字。状态用文字和形状区分，不靠颜色。

## 4. 桌面小组件（任务 k8，2026-12-14 用户加：「显示每日计划，可以勾选这些，然后和应用同步」）

做成夕星自己的无边框小窗口，不做系统 WidgetKit 扩展（那需要开发者签名，也没有 Windows 版）。

- **窗口**（`apps/desktop/src/widget-window.ts`）：默认 320×440，可拖动、可缩放（最小 260×200，最大 520×900），出现在所有桌面空间，不进任务栏 / Dock 窗口列表。默认停在普通层级；标题行有「置顶」切换。位置、大小、是否打开、是否置顶存进数据目录 `widget-window.json`，下次启动恢复；显示器变了、存的位置已经看不见时放回主屏右上角。
- **打开**：菜单「显示 → 桌面小组件」（可勾选）、计划页标题区的图标按钮（只在桌面版出现，经 preload 的 `window.vesper.widget.toggle()`）。小组件标题行有关闭按钮。
- 关掉主窗口时小组件留着；点小组件上的日期打开主窗口的今日页。mac 上照旧，Windows 上关掉最后一个窗口才退出。
- **内容**（路由 `/widget`，不套 `Shell`，不弹更新介绍和设置）：第一行日期、星期和「完成数 / 总数」；下面按科目列今天的任务，每条一个勾选框加文字；最底下一行墨墨进度（有才显示）。休息的科目不显示；今天没有任务时写「今天没有安排」。过了零点自动换到新一天。
- **同步**：用现有 `useToday`、`toggleDaily`、`toggleTask` 和 WebSocket 数据变化通知，小组件、今日页、计划页谁改了都马上一致；直接改 Obsidian 文件的变化最迟在窗口重新获得焦点或 1 分钟内看到。
- **安全**：和主窗口同样的 `webPreferences`；外部链接照旧交给系统浏览器；`update:install`、`setup:choose-folder` 仍只允许主窗口调用；小组件的 IPC 校验来源。
- 用主题令牌，三套主题都要能看；标题行是拖动区，按钮和勾选框是非拖动区（A5 踩过拖动区吃掉点击的坑）。
