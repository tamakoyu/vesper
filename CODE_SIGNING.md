# Code signing policy · 代码签名政策

Free code signing provided by [SignPath.io](https://about.signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).

> 状态：正在申请 SignPath Foundation 的开源项目免费签名。通过之前，Windows 安装包仍未签名；不会把未签名的文件说成已签名。

## 签什么

只签本仓库源码经 GitHub Actions「打包」工作流（`.github/workflows/package.yml`）构建出来的 Windows 文件：

| 文件                        | 说明                                             |
| --------------------------- | ------------------------------------------------ |
| `夕星.exe`                  | 应用主程序（安装后在安装目录里）                 |
| `Vesper-<版本>-win-x64.exe` | NSIS 安装包，里面装的是上一行已签名的 `夕星.exe` |

Electron 自带的运行库（`*.dll` 等）和其他第三方文件不由本项目签名。macOS 安装包不走这个流程。

签名配置的副本在 [`.signpath/artifact-configurations/`](.signpath/artifact-configurations/)，以 SignPath 后台为准。

## 流程

1. 推送 `v*` 标签后，GitHub Actions 从公开仓库的这次提交构建应用目录，上传给 SignPath 签 `夕星.exe`。
2. 用签好的目录打 NSIS 安装包，再上传给 SignPath 签安装包。
3. 每一次签名请求都要由下面的 Approver 在 SignPath 上人工批准。
4. 工作流核对 Authenticode 签名有效后才发布到 [Releases](https://github.com/tamakoyu/vesper/releases)。签名失败时不发布未签名的 Windows 安装包。

## 团队和角色

本项目由一人维护，所有成员的 GitHub 和 SignPath 账号都开启了两步验证（MFA）。

| 角色                                   | 成员                                     |
| -------------------------------------- | ---------------------------------------- |
| Committers and reviewers（提交和审查） | [@tamakoyu](https://github.com/tamakoyu) |
| Approvers（批准签名）                  | [@tamakoyu](https://github.com/tamakoyu) |

## Privacy policy · 隐私

This program will not transfer any information to other networked systems unless specifically requested by the user or the person installing or operating it.

具体来说，夕星的数据都保存在本机（`%APPDATA%\Vesper\`、macOS 的 `~/Library/Application Support/Vesper/`），没有账号体系，不收集使用数据。它只在下面这些情况联网：

- 你在设置里接入的模型服务（ChatGPT 登录或你填的 API Key 对应的服务），学习会话时把对话内容发给它。
- 你填了墨墨背单词的 token 时，和墨墨同步单词进度。
- 每天最多一次向 GitHub Releases 查询有没有新版本（只读取公开的发布列表，不发送你的数据）。
- 你在设置里打开「允许 iPad 连接」后，只在局域网内和你配对的 iPad 通信。
