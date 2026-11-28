<p align="center">
  <img src="apps/desktop/build/icon.png" width="96" height="96" alt="夕星图标">
</p>

<h1 align="center">夕星 Vesper</h1>

<p align="center">
  本地优先的考研学习桌面应用：AI 学习会话、真题题库、错题重做、专项训练，<br>
  以及把每个考点的掌握程度画成星系的「拾星」。
</p>

<p align="center">
  <a href="https://github.com/tamakoyu/vesper/releases/latest">下载</a> ·
  <a href="#功能">功能</a> ·
  <a href="#安装">安装</a> ·
  <a href="#题库包">题库包</a> ·
  <a href="#开发">开发</a>
</p>

<p align="center">
  <a href="https://github.com/tamakoyu/vesper/actions/workflows/check.yml"><img src="https://github.com/tamakoyu/vesper/actions/workflows/check.yml/badge.svg?branch=main" alt="检查"></a>
  <a href="https://github.com/tamakoyu/vesper/releases"><img src="https://img.shields.io/github/v/release/tamakoyu/vesper?include_prereleases&display_name=tag&label=%E7%89%88%E6%9C%AC&cacheSeconds=600" alt="版本"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/%E5%8D%8F%E8%AE%AE-MIT-blue" alt="MIT"></a>
  <img src="https://img.shields.io/badge/%E5%B9%B3%E5%8F%B0-macOS%20%7C%20Windows%20%7C%20iPad-lightgrey" alt="平台">
</p>

## 功能

- **AI 学习会话**：只有一种会话，AI 根据你的情况在测底、讲解、出题、讲题、结算之间切换，作答直接在会话里的题目控件上完成；划词可以追问。
- **今日**：倒计时、今天该学的考点、该复习的错题，一屏看完。
- **题库与练习**：按科目、年份、题型、考点筛题，快练和整卷模考，交卷后判分并记进错题本。
- **错题本**：按 FSRS 间隔重复安排重做，记录每次作答。
- **专项**
  - 英语：完形、阅读、新题型、翻译、作文按年份排成完成情况表，生词推到墨墨背单词。
  - 数学：章节考点、母题和方法卡、限时计算、公式定理遮住自测。
  - 408：四门课按考点刷选择题和综合题，概念辨析卡带对照表和快速自测。
- **拾星**：每个考点是一颗星，亮度表示掌握程度，按真题分值估算各科得分。
- **笔记**：可以直接指向你的 Obsidian 仓库，也可以用内置笔记库。支持按段编辑、KaTeX 公式、`[[双链]]`、反向链接和全文搜索；文件在外面被改过时会先提示，不会覆盖。会话内容可以一键整理成笔记。
- **iPad**：在局域网里用 Safari 连接电脑，刷题、模考，解答题在纸面上用 Apple Pencil 手写，电脑实时同步。
- **三套主题**：夕星、夢番地、スパークル。

模型可以用 ChatGPT 订阅登录，也可以填任意 OpenAI 兼容的 API Key（DeepSeek、OpenAI、Anthropic、OpenRouter 等）。

所有数据都存在本机的 SQLite 里，不上传到任何服务器；登录凭据用系统加密保存（macOS 钥匙串、Windows DPAPI）。

## 安装

到 [Releases](https://github.com/tamakoyu/vesper/releases) 下载最新版。

| 系统                | 下载                          | 第一次打开                                                                                                                                          |
| ------------------- | ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| macOS（Apple 芯片） | `Vesper-<版本>-mac-arm64.dmg` | 拖进「应用程序」。没有 Apple 开发者签名，第一次打开会被拦下：到「系统设置 → 隐私与安全性」底部点「仍要打开」                                        |
| macOS（Intel）      | `Vesper-<版本>-mac-x64.dmg`   | 同上                                                                                                                                                |
| Windows 10 / 11     | `Vesper-<版本>-win-x64.exe`   | 浏览器提示「不常下载」时点「保留」；SmartScreen 拦下时点「更多信息 → 仍要运行」（见下方代码签名）。防火墙询问局域网访问时，只有要用 iPad 才需要允许 |

第一次打开会进入首次启动向导：选科目、登录模型、选笔记库、导入题库包、填考试日期。每一步都能跳过，之后在「设置」里补。

有新版本时，左栏底部会出现提示，点开到 Release 页手动下载安装（应用没有签名，做不了自动更新）。数据目录和安装位置是分开的，覆盖安装不会丢数据：

- macOS：`~/Library/Application Support/Vesper/`
- Windows：`%APPDATA%\Vesper\`

**代码签名**：Windows 版正在申请 SignPath Foundation 的开源项目免费签名，通过后安装包就不会再被拦。见 [Code signing policy](CODE_SIGNING.md)。

**iPad**：在电脑上打开「设置 → iPad」，用 iPad 扫码或输入配对码连接，然后在 Safari 里「分享 → 添加到主屏幕」，之后就能像应用一样全屏打开。

## 题库包

仓库和安装包里**都不包含**任何真题、习题或解析。题库通过「题库包」（`.vpack`，实际是 zip）导入：

- **导入**：首次启动向导的「题库」一步，或「题库 → 导入题库包」。导入前会先预览多少是新题、多少已有；按「来源 + 卷 / 书 + 题号」去重，已有的题不改题面，可以重复导入。
- **导出**：「题库 → 导出 → 导出题库包」。包里只有题目、材料、图片和标注，不含作答记录、错题、生词、设置这些个人数据。
- **分发**：题库内容涉及版权，题库包只在同学之间私下分发，请不要上传到公开仓库、Issue 或 Release。

## 开发

技术栈：Electron + React + TypeScript，pnpm monorepo，SQLite（Drizzle），Vitest 和 Playwright。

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

- `pnpm dev` 的数据在 `data/dev/`，里面的密钥是明文，只用于开发；带一个不联网的「假模型」，方便试界面。
- 环境变量 `VESPER_DATA_DIR` 可以给桌面版换一个数据目录。开发和测试一律用它，不要碰正式数据。
- 本机打 mac 包用钥匙串里的自签名证书「Vesper Self Signed」，签名身份固定，更新后钥匙串不再每次弹窗；没有这张证书时加 `-c.mac.identity=-` 改用 ad-hoc 签名。
- 安装包由 GitHub Actions 的「打包」工作流出：手动触发只出 Mac arm64 / x64 和 Windows 三个包（在那次运行的 Artifacts 里）；推 `v*` 标签会在打完包后直接公开发布到 Releases，应用里的新版本提示随之出现。
- 每次推送都会跑检查：代码检查、类型检查、单元测试、主题令牌和对比度检查、前端构建，以及 Ubuntu 上的界面冒烟测试。

### 目录

```
apps/
  desktop/        Electron 主进程、打包和界面冒烟测试
  web/            React 前端（桌面和 iPad 共用）
packages/
  core/           领域逻辑：计分、FSRS、考纲、难度、题库、错题……
  db/             SQLite 表结构与迁移
  agent/          学习会话引擎
  models/         模型层：ChatGPT 登录、API Key、模型槽位
  server/         本地服务：HTTP / WebSocket、后台任务、笔记索引、iPad 配对
  ui/             设计令牌、三套主题、字体
  subject-packs/  科目包：考纲、知识点、分值框架、题型、专项数据
tools/            迁移与校验脚本
docs/             计划与设计文档（总计划见 docs/plan.md）
```

## 协议

[MIT](LICENSE) · [Code signing policy](CODE_SIGNING.md)
