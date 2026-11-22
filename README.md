# 夕星 Vesper

一个考研学习应用：今日任务、AI 学习会话、真题题库、错题本、数学 / 408 / 英语专项，以及把每个考点的掌握情况画成星系的「拾星」。

> 夕星是傍晚最先亮起的那颗星。

**状态：** M0 完成（脚手架、界面样板、表结构），M1 开发中，还不能用。界面样板见 [docs/ui-sample.html](docs/ui-sample.html)。

## 计划要点

- Mac + Windows 桌面版（Electron + React + TypeScript），iPad 在局域网里用 Safari 连接刷题、手写
- 只有一种 AI 学习会话，AI 自己在测底、讲解、出题、讲题、结算之间切换
- 模型：ChatGPT 订阅登录，或任意 OpenAI 兼容 API Key
- 数据全部存在本地 SQLite；笔记库可以是内置文件夹，也可以直接指向 Obsidian 仓库

完整计划见 [docs/plan.md](docs/plan.md)。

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
