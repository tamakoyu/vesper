# 夕星 Vesper

一个考研学习应用：今日任务、AI 学习会话、真题题库、错题本、数学 / 408 / 英语专项，以及把每个考点的掌握情况画成星系的「拾星」。

> 夕星是傍晚最先亮起的那颗星。

**当前在 M3 学习会话阶段。** M1 基座、M2 领域核心和 M3 基础会话流程已完成。已清点全部 4,838 道题，接入按考点、方法和考法检索，以及基于考纲的专题摸底。目前有四道数学试标样题，同一道极限题的两种错因已有对应补强题和无提示复验。后续重点是补齐教学标注和缺少主考题的细点。今日、题库、错题本页面排在 M4。[阶段清单与验收标准](docs/plan.md#101-m3-剩余工作从题库标注到摸底补强)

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
pnpm --filter @vesper/desktop dist:mac   # 打 macOS 安装包（不签名）
```

- `pnpm dev` 的数据在 `data/dev/`，里面的密钥是明文，只用于开发；带一个不联网的「假模型」方便试界面。
- 桌面版的数据在 `~/Library/Application Support/Vesper/`（Windows 是 `%APPDATA%\Vesper\`），密钥用系统钥匙串加密。
- 安装包由 GitHub Actions 的「打包」工作流手动触发；每次推送只跑检查。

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

## 题库

仓库里不包含任何真题、习题或解析内容。题库通过「题库包」导入。

## 协议

[MIT](LICENSE)
