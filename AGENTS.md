# 给 Codex 的说明

这个仓库是「夕星 Vesper」考研学习应用。开工前先读：

- `docs/plan.md` 第 14 节（开发约定：命令、分支、数据安全、界面规则、不要做的、交回格式）和 14.1 节（和 Claude 的分工、派任务流程）。
- `docs/plan.md` 10.3 节里本次任务对应的任务卡。

要点：

- 一律用简体中文写交回说明、提交信息和文档。
- 只在派给你的 worktree 和分支里工作；不推送、不合并、不装机。
- 正式数据目录 `~/Library/Application Support/Vesper/` 和用户的 Obsidian 笔记库只能读，测试一律用拷贝。
- 浏览器点验用 `pnpm demo`，前端另开 `pnpm --filter @vesper/web dev`。
- 提交前跑过 `pnpm lint`、`pnpm typecheck`、`pnpm test`；改到计分或标注读取再跑 `pnpm --filter @vesper/tools lh:verify`。
- 遇到需要用户拍板的地方，停下来写进交回说明，不要自己定。
