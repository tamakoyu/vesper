# math-concept-ok

- 模型：openai-codex/gpt-6.2-sol
- 时间：2026-12-04T05:40:28.083Z
- 学科：数学
- setup：`{"kind":"topic","depth":"solid"}`
- 剧本：`[]`（用完后答对）

## 学生开场

教我变限积分求导，从零学，不用测底

## 第 1 回合 · 夕星

- 工具 `find_points` · subject=数学

- 工具 `coverage` · point=变限积分求导

- 工具 `notes_search` · query=变限积分 求导

- 工具 `set_phase` · phase=plan · reason=按你的要求跳过测底，从上限是 x 的最基本情形开始。

- 工具 `coverage` · point=一元函数积分学 · 变限积分与牛顿-莱布尼茨公式

- 工具 `bank_search` · subject=数学 · query=积分上限函数 求导 · difficulty=1

- 工具 `exam_focus` · subject=数学 · point=数学/高等数学/一元函数积分学/变限积分与牛顿-莱布尼茨公式

- 工具 `bank_search` · subject=数学 · difficulty=3

- 工具 `plan_init` · title=变限积分求导 · 从零学

跳过测底，按「扎实」来学。先弄清楚为什么上限是 $x$ 时不用先算积分，再分别处理上限变成 $x^2$、下限也跟着动的情况。

题库统计里，变限积分求导近年直接考到 2 次，也常在综合题里用作中间一步。每种情况先看一个例子，再动手写一步，最后做真题。

- 工具 `ask_confirm` · question=就按这条路线开始吗？ · options=["开始讲第一步：上限是 x","调整学习路线"]

### 学生作答 · 确认 · 第一个选项

开始讲第一步：上限是 x

## 第 2 回合 · 夕星

- 工具 `set_phase` · phase=teach · reason=先学上限是 x、下限固定时怎么直接求导。

- 工具 `plan_update` · status=doing

- 工具 `bank_search` · subject=数学 · difficulty=1

- 工具 `bank_get` · id=2c5e72a0-ff7f-4654-a3b1-405b2c018dab

- 工具 `bank_get` · id=ed8c9002-63d6-4671-aa1e-cbba50e36fbe

这一步学完，你就能直接对 $\displaystyle \int_0^x \sin t\,\mathrm{d}t$ 求导，不用先把积分算出来。

先看这两个字母：$x$ 是积分的上限，决定「积到哪里」；$t$ 是积分里面用的字母。上限 $x$ 一变，整个积分的值也跟着变，所以这个积分是 $x$ 的函数。

**下限固定、上限恰好是 $x$，且被积函数连续时：**

$$
\frac{\mathrm{d}}{\mathrm{d}x}\left(\int_a^x f(t)\,\mathrm{d}t\right)=f(x).
$$

左边表示「对整个积分式关于 $x$ 求导」，其中 $a$ 是常数。记法：**把上限 $x$ 代进被积函数，不是对被积函数再求一次导。**

回到刚才的例子：下限 $0$ 固定，上限就是 $x$，而 $\sin t$ 连续，所以直接用公式。

$$
\frac{\mathrm{d}}{\mathrm{d}x}\left(\int_0^x \sin t\,\mathrm{d}t\right)=\sin x.
$$

这一步只把 $\sin t$ 里的 $t$ 换成 $x$，结果不是 $\cos x$。

- 工具 `ask_question` · subject=数学 · type=填空 · stem=你来一步：$\dfrac{\mathrm{d}}{\mathrm{d}x}\left(\int_1^x t e^t\,\mathrm{d}t\right)=$ ____。只写求导结果，不用先算积分。 · step=true · originalId=2c5e72a0-ff7f-4654-a3b1-405b2c018dab · topic=上限是 $x$：代入被积函数 · pointIds=["数学/高等数学/一元函数积分学/变限积分与牛顿-莱布尼茨公式#变限积分求导"]

结束：达到回合上限（2 回合）

Token 总数：157272
