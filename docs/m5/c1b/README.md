# C1b 数学与 408 专项内容

本批已复核并入科目包。数一 22 章有 26 张母题方法卡、22 条公式定理和 28 组计算题源，含 44 道自编题、12 道题库填空。408 四科 24 章各有一张辨析卡，含 24 道自编单选和 15 道题库单选。

## 分章读本

各读本先列本机真题覆盖最多的一章。统计依据为有效主考细点，排除需复核题，同题在同章计一次。

| 读本 | 命中最多的章 | 真题数 | 章节数 |
| --- | --- | ---: | ---: |
| [高等数学](calculus.md) | 一元函数微分学 | 107 | 8 |
| [线性代数](algebra.md) | 矩阵 | 47 | 6 |
| [概率论与数理统计](probability.md) | 数字特征 | 57 | 8 |
| [数据结构](structures.md) | 查找 | 46 | 7 |
| [计算机组成原理](architecture.md) | 存储器层次结构 | 52 | 6 |
| [操作系统](os.md) | 进程管理 | 75 | 5 |
| [计算机网络](networks.md) | 网络层 | 49 | 6 |

## 本轮复核

- 逐条核对母题的路线、例题和变式，复算计算题并检验公式的成立条件。替换了一道题干与答案不符的隐函数题，将含参答案的限时题换成现有判分器能识别等值写法的题。母题读本仍可练习含参行列式。
- 补清极值分布的独立条件、单侧检验的原假设边界，以及同时对角化的结论。换用能直接练习乘积求逆次序的例题。
- 核对 408 自测答案和辨析口径，并将 TCP 迁移题换成直接用两个窗口和在途量计算可发送字节数的题。最长前缀、递归与迭代查询、非阻塞管道读取分别对照了协议与接口定义。[RFC 5681 §2](https://www.rfc-editor.org/rfc/rfc5681.html#section-2) · [RFC 1812 §5.2.4.3](https://www.rfc-editor.org/rfc/rfc1812.html#section-5.2.4.3) · [RFC 1034 §4.3.1](https://www.rfc-editor.org/rfc/rfc1034.html#section-4.3.1) · [POSIX read](https://www.man7.org/linux/man-pages/man3/read.3p.html)

## 科目包与复验

- [母题与方法路线](../../../packages/subject-packs/data/teaching-cards.json)
- [公式定理](../../../packages/subject-packs/data/math-formulas.json)
- [计算题源](../../../packages/subject-packs/data/math-calculation.json)
- [408 概念辨析与自测](../../../packages/subject-packs/data/concept-contrast-408.json)

科目包按 [M5 数据约定](../../../packages/subject-packs/README.md#m5-专项数据)引用题目 ID，原有 M3 教学卡的 `papers` 沿用卷名和题号。题面、选项和参考答案仍由本机题库提供。

从仓库根目录可核对格式、考纲和题库关联。

```sh
pnpm --filter @vesper/tools specialty:check --structure-only
pnpm --filter @vesper/tools specialty:check --db /绝对路径/题库副本.db
```
