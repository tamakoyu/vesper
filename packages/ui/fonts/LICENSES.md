# 字体授权

夕星打包了下面这些字体，都通过 npm 安装（版本锁定在 `packages/ui/package.json`），随应用一起分发。字体本身都是 [SIL Open Font License 1.1](https://openfontlicense.org)，授权全文随各 npm 包附带（`node_modules/<包名>/LICENSE` 或 `OFL.txt`）。

| 字体                              | npm 包                                  | 字体授权                  | 用在哪                                      |
| --------------------------------- | --------------------------------------- | ------------------------- | ------------------------------------------- |
| Inter                             | `@fontsource-variable/inter@5.3.0`      | OFL 1.1                   | 夕星、スパークル的界面文字和数字            |
| Newsreader                        | `@fontsource-variable/newsreader@5.3.0` | OFL 1.1                   | 夕星的标题、AI 回复正文、大数字（拉丁字母） |
| 思源宋体 Noto Serif SC            | `@fontsource/noto-serif-sc@5.3.1`       | OFL 1.1                   | 夕星的标题和 AI 回复正文（中文）            |
| 霞鹜文楷 LXGW WenKai              | `lxgw-wenkai-webfont@1.7.0`             | OFL 1.1（npm 包本身 MIT） | 夢番地的标题                                |
| 霞鹜文楷屏幕版 LXGW WenKai Screen | `lxgw-wenkai-screen-webfont@1.7.0`      | OFL 1.1（npm 包本身 MIT） | 夢番地的 AI 回复正文                        |

夕星主题的配色、字体搭配和圆角取自 [aklnaaw/dsh-claude-theme](https://github.com/aklnaaw/dsh-claude-theme)（MIT），只用了它的色值和参数，没有复制它的样式表和字体文件。
