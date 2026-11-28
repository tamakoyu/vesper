# 夕星 Vesper

一个考研学习应用：今日任务、AI 学习会话、真题题库、错题本、数学 / 408 / 英语专项，以及把每个考点的掌握情况画成星系的「拾星」。

> 夕星是傍晚最先亮起的那颗星。

**v0.3 准备公开。** macOS 和 Windows 桌面版都接通了今日、题库、快练与模考、错题重做、拾星 3D、英语 / 数学 / 408 专项、笔记（可以直接编辑 Obsidian 仓库）和墨墨；iPad 在局域网里用 Safari 连接刷题、手写。 [阶段清单与验收标准](docs/plan.md#10-里程碑)

## 安装

到 [Releases](https://github.com/tamakoyu/vesper/releases) 下载最新版：

- **macOS**：Apple 芯片下载 `Vesper-<版本>-mac-arm64.dmg`，Intel 下载 `-mac-x64.dmg`。拖进「应用程序」后第一次打开会被拦下（没有 Apple 开发者签名），到「系统设置 → 隐私与安全性」底部点「仍要打开」。第一次保存登录时钥匙串会弹窗，输入开机密码并点「始终允许」。
- **Windows**：下载 `Vesper-<版本>-win-x64.exe` 安装。SmartScreen 提示「未知发布者」时点「更多信息 → 仍要运行」；第一次运行时防火墙询问是否允许局域网访问，只在要用 iPad 时才需要允许。

第一次打开会进入首次启动向导：选科目、登录模型、选笔记库、导入题库包、填考试日期，每一步都能跳过，以后在「设置」里补。有新版本时左栏底部会提示，点开到 Release 页手动下载（没有签名，做不了自动更新）。

## 题库包

仓库和安装包里**都不包含**任何真题、习题或解析，题库通过「题库包」（`.vpack`，实为 zip）导入：

- **导入**：首次启动向导的「题库」一步，或「题库 → 导入题库包」。导入前会先预览有多少新题、多少已有；按「来源 + 卷 / 书 + 题号」去重，已有的题不改题面，可以重复导入。
- **导出**：「题库 → 导出 → 导出题库包」。包里只有题目、材料、图片和标注，不含作答记录、错题、生词、设置这些个人数据。
- **分发**：题库包涉及版权，**只私下分发**给同学，不要上传到公开仓库、Issue 或 Release。

## 计划要点

- Mac + Windows 桌面版（Electron + React + TypeScript），iPad 在局域网里用 Safari 连接刷题、手写
- 只有一种 AI 学习会话，AI 自己在测底、讲解、出题、讲题、结算之间切换
- 模型：ChatGPT 订阅登录，或任意 OpenAI 兼容 API Key
- 数据全部存在本地 SQLite；笔记库可以是内置文件夹，也可以直接指向 Obsidian 仓库

完整计划见 [docs/plan.md](docs/plan.md)。

## 开发

需要 Node 22 以上和 pnpm（版本见 `package.json` 的 `packageManager`）。

```bash
pnpm install
pnpm dev          # 浏览器里开发：本地服务（4321）+ Vite（5173），打开 http://localhost:5173
pnpm test         # 单元测试
pnpm lint && pnpm typecheck
pnpm --filter @vesper/desktop start      # 构建并启动桌面版
pnpm --filter @vesper/desktop e2e        # 界面冒烟测试（先 build；Playwright 驱动 Electron，临时数据目录）
pnpm --filter @vesper/desktop dist:mac   # 打 macOS 安装包
pnpm --filter @vesper/desktop dist:win   # 打 Windows 安装包
```

- `pnpm dev` 的数据在 `data/dev/`，里面的密钥是明文，只用于开发；带一个不联网的「假模型」方便试界面。
- 桌面版的数据在 `~/Library/Application Support/Vesper/`（Windows 是 `%APPDATA%\Vesper\`），密钥用系统加密保存（macOS 钥匙串、Windows DPAPI）。`VESPER_DATA_DIR` 可以换一个数据目录，开发和测试用它，别碰正式数据。
- 本机打 mac 包用钥匙串里的自签名证书「Vesper Self Signed」，签名身份固定，更新后钥匙串不再每次弹窗；没有这张证书时加 `-c.mac.identity=-` 改用 ad-hoc 签名。
- 安装包由 GitHub Actions 的「打包」工作流手动触发（或推 `v*` 标签），出 Mac arm64 / x64 和 Windows 三个包，在那次运行的 Artifacts 里下载；每次推送只跑检查和 Ubuntu 上的界面冒烟测试。
- 发布：推 `v*` 标签；仓库变量 `VESPER_RELEASE_DRAFT=true` 时自动建 Release 草稿，检查后手动发布。应用里的新版本提示只看已发布、非预发布的 Release。

## 目录

```
apps/
  desktop/        Electron 主进程与打包
  web/            React 前端（桌面和 iPad 共用）
packages/
  core/           领域逻辑：计分、FSRS、考纲、难度、题库、错题……
  db/             SQLite 表结构与迁移
  agent/          学习会话引擎
  models/         模型层：ChatGPT 登录、API Key、模型槽位
  server/         本地服务：HTTP / WebSocket、后台任务、iPad 配对
  ui/             设计令牌、配色模板、基础组件
  subject-packs/  科目包：考纲、知识点、分值框架、题型
tools/            迁移与校验脚本
docs/             计划与设计文档
```

## 协议

[MIT](LICENSE)
