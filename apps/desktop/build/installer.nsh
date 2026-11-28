; Windows 安装程序的界面定制。electron-builder 会把 build/installer.nsh 插在 MUI2 之前，
; 所以这里的 MUI_* 定义对所有页面都生效。配色取夕星主题（packages/ui/src/tokens.css 的 --bg / --ink），
; 侧边图和页头图由 scripts/render-installer.mjs 画好放在 build/。

; 字体：系统界面字体微软雅黑 UI（Windows 8 起自带），代替 NSIS 默认的宋体 / MS Shell Dlg
SetFont "Microsoft YaHei UI" 9

; 欢迎页、完成页和各页页头的底色与文字色（不带 #）
!define MUI_BGCOLOR "FAF9F5"
!define MUI_TEXTCOLOR "141413"
!define MUI_HEADER_TRANSPARENT_TEXT
; 进度条用系统样式（Windows 10/11 下是细长的绿色条），不用 NSIS 老式的方块条
!define MUI_INSTFILESPAGE_PROGRESSBAR "smooth"
; 不显示安装 / 卸载时的逐个文件日志
ShowInstDetails nevershow
ShowUninstDetails nevershow

; 默认没有欢迎页，直接跳到选目录，看起来像老式安装程序；加一页带侧边图的欢迎页
!macro customWelcomePage
  !define MUI_WELCOMEPAGE_TITLE "安装夕星 ${VERSION}"
  !define MUI_WELCOMEPAGE_TEXT "接下来选择安装位置。安装前请先退出正在运行的夕星。$\r$\n$\r$\n学习数据保存在你的用户目录里，重新安装或卸载都不会删除。"
  !insertmacro MUI_PAGE_WELCOME
!macroend
