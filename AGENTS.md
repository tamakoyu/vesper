# 给 Codex 的说明

这个仓库是「夕星 Vesper」考研学习应用。开工前先读 `docs/rules.md`（现行规定，全文），再读任务书点名的文件和小节。`docs/plan.md` 是设计和历史记录，只读点名的部分，和 `docs/rules.md` 不一致时以后者为准。

要点：

- 一律用简体中文写交回说明、提交信息和文档。
- 只在派给你的 worktree 和分支里工作；不推送、不合并、不装机。
- 正式数据目录 `~/Library/Application Support/Vesper/` 和用户的 Obsidian 笔记库只能读，测试一律用拷贝。
- 按任务书里的预期结果写代码和测试。预期有漏洞或互相冲突时写进交回说明，不要自己改预期。
- 交回前跑过 `pnpm check`；改到计分或标注读取再跑 `pnpm --filter @vesper/tools lh:verify`。
- 遇到需要用户拍板的地方，停下来写进交回说明，不要自己定。
