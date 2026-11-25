# @vesper/ui

设计令牌、主题（夕星、夢番地、スパークル，都是浅色）、字体、基础组件。

- `src/tokens.css`：令牌和基础控件。规格（色值出处、字体、各部位怎么随主题变、对比度）见 [docs/plan.md](../../docs/plan.md) 6.3 节，定稿样板是 [docs/theme-sample.html](../../docs/theme-sample.html)。
- `src/fonts.css`：主题用到的字体，授权见 [fonts/LICENSES.md](fonts/LICENSES.md)。
- 改色值后跑 `pnpm --filter @vesper/tools theme:contrast`；前端样式里不写颜色字面量，`pnpm --filter @vesper/tools theme:lint` 会查。
