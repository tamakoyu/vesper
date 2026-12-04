# math-concept-stuck

- 模型：openai-codex/gpt-6.2-sol
- 时间：2026-12-04T05:42:24.547Z
- 学科：数学
- setup：`{"kind":"topic","depth":"solid"}`
- 剧本：`["unknown","correct",{"text":"2x"}]`（用完后答对）

## 学生开场

教我变限积分求导，从零学，不用测底

## 第 1 回合 · 夕星

- 工具 `exam_focus` · subject=数学 · point=变限积分求导

- 工具 `coverage` · point=变限积分求导

- 工具 `notes_search` · query=变限积分 求导

- 工具 `set_phase` · phase=plan · reason=按从零学安排，跳过测底，先列出常见题型的学习顺序。

- 工具 `find_points` · subject=数学

- 工具 `bank_search` · subject=数学 · query=变限积分求导

- 工具 `exam_focus` · point=变限积分与牛顿-莱布尼茨公式

- 工具 `coverage` · point=变限积分与牛顿-莱布尼茨公式

- 工具 `bank_get` · id=fce8d47a-a3e9-41fa-8cc1-935fa1f052f5

- 工具 `plan_init` · title=变限积分求导｜从零学

不测底，按「扎实」程度排，一次会话学完这组常见题型。先学上限就是 $x$ 时怎么直接求导，再看上限换成 $x^2$ 为什么要多乘一项，最后处理下限也变时的负号。

变限积分求导在题库的近年真题统计里考到过 2 次。收尾用 2025 数学一第 1 题的求导部分练习，先不考极值和拐点。

- 工具 `ask_confirm` · question=就按这条路线，从上限是 $x$ 开始吗？ · options=["直接开始讲"]

### 学生作答 · 确认 · 第一个选项

直接开始讲

## 第 2 回合 · 夕星

- 工具 `set_phase` · phase=teach · reason=从上限是 x 的情形讲起，先学会直接求导。

- 工具 `plan_update` · status=doing

- 工具 `bank_search` · subject=数学 · difficulty=1

2025 数学一第 1 题里有这样一个函数：$f(x)=\int_0^x e^{t^2}\sin t\,dt$。这节先学会它的第一步：**不算出积分，直接求导。**

看 $\int_0^x(t^2+1)\,dt$。下面的 $0$ 是固定的起点，上面的 $x$ 是会动的终点，所以整个积分的值会随 $x$ 变化。$dt$ 告诉你，积分号里用 $t$ 表示从起点到终点之间的位置；对整个积分求导时，看的是终点 $x$ 变动带来的变化。

当下限是常数、上限就是 $x$，且积分号里的函数在所涉及的区间上连续时，求导只做一件事：**把上限 $x$ 代到积分号里的函数中。**

比如，求 $\int_0^x(t^2+1)\,dt$ 对 $x$ 的导数。先认出下限 $0$ 固定、上限是 $x$，再把 $t^2+1$ 里的 $t$ 换成 $x$：

$$
\frac{d}{dx}\left[\int_0^x(t^2+1)\,dt\right]=x^2+1.
$$

右边已经是导数，不用再对 $x^2+1$ 求一次导。现在只练这一步。

- 工具 `ask_question` · subject=数学 · type=填空 · stem=写出 $\frac{d}{dx}\left[\int_0^x(t^2+3)\,dt\right]$ 的结果。 · step=true · originalId=fce8d47a-a3e9-41fa-8cc1-935fa1f052f5 · topic=上限是 x 的变限积分求导 · pointIds=["数学/高等数学/一元函数积分学/变限积分与牛顿-莱布尼茨公式#变限积分求导"]

### 学生作答 · unknown · 你来一步

不会

## 第 3 回合 · 夕星

答案是 $x^2+3$。我们把「代上限」拆开看：**上限给你一个值，积分号里的式子告诉你拿这个值算什么。**

比如只求 $x=2$ 时的导数。此时上限是 $2$，就把 $t^2+3$ 里的 $t$ 换成 $2$：

$$
2^2+3=7.
$$

所以 $x=2$ 时的导数是 $7$。原题没把 $x$ 固定成某个数，留着 $x$ 来填同一个位置：

$$
\underbrace{t^2+3}_{\text{积分号里的式子}}
\quad\xrightarrow{t\,\text{换成}\,x}\quad
\underbrace{x^2+3}_{\text{整个积分的导数}}.
$$

下一步只练这次替换，不算积分。

- 工具 `ask_question` · subject=数学 · type=填空 · stem=对 $\int_0^x(t^2+4)\,dt$ 求导。上限是 $x$：把被积函数 $t^2+4$ 里的 $t$ 换成 $x$，写出结果。 · step=true · originalId=fce8d47a-a3e9-41fa-8cc1-935fa1f052f5 · topic=把积分上限代入被积函数 · pointIds=["数学/高等数学/一元函数积分学/变限积分与牛顿-莱布尼茨公式#变限积分求导"]

### 学生作答 · correct · 你来一步

$x^2+4$

下限为常数，上限是 $x$，被积函数连续。对整个积分求导，只需把 $t^2+4$ 中的 $t$ 换为 $x$，得到 $x^2+4$。

## 第 4 回合 · 夕星

- 工具 `grade_answer` · widgetId=01a23f94-72b8-7897-92c0-2491f34401fb · result=correct · feedback=条件判断正确，把被积函数里的 $t$ 换成上限 $x$，得到 $x^2+4$。

- 工具 `draw_figure` · caption=上限往右挪一点，只多出高亮的那一小条。

- 图 · 上限往右挪一点，只多出高亮的那一小条。

对，$x^2+4$ 就是导数。

看图里高亮的细条：上限往右挪一点，积分只增加这一条。用增加的面积除以挪动的距离，得到这条的平均高度；挪动的距离越来越小，这个高度就趋近于上限处的函数值。想看为什么成立，划词问我。

记住：**下限固定、上限是 $x$、被积函数连续，就读上限处的函数值。** 下面回到真题的第一步，这次不带提示。

- 工具 `ask_question` · subject=数学 · type=填空 · stem=设 $f(x)=\int_0^x e^{t^2}\sin t\,dt$，则 $f'(x)=$ ______。 · step=false · originalId=fce8d47a-a3e9-41fa-8cc1-935fa1f052f5 · topic=上限是 x 的变限积分求导 · pointIds=["数学/高等数学/一元函数积分学/变限积分与牛顿-莱布尼茨公式#变限积分求导"] · difficulty=1

### 学生作答 · 指定错答

2x

## 第 5 回合 · 夕星

- 工具 `grade_answer` · widgetId=01a23f94-c812-7c93-931f-d86ba1125998 · result=wrong · feedback=$2x$ 不是整个积分的导数；把被积函数里所有的 $t$ 换成 $x$，得到 $e^{x^2}\sin x$。

- 工具 `log_mistake` · topic=变限积分求导：上限代入整个被积函数 · widgetId=01a23f94-c812-7c93-931f-d86ba1125998

不对。正确答案是 $e^{x^2}\sin x$。你只写了 $2x$，它是 $x^2$ 的导数，但这题求的是**整个积分**的导数，不是对指数里的平方求导。

跟刚才的 $t^2+4$ 是同一个动作，只是这次 $t$ 出现了两次。先保留整个被积函数 $e^{t^2}\sin t$，再把两处 $t$ 都换成上限 $x$：

$$
e^{t^2}\ \longrightarrow\ e^{x^2}.
$$

这一处只换指数里的字母，平方和指数都保留。

$$
\sin t\ \longrightarrow\ \sin x.
$$

这一处只换正弦里的字母。把两部分照原样相乘，$e^{x^2}\sin x$ 就是导数，到这里停笔。

- 工具 `ask_question` · subject=数学 · type=填空 · stem=对 $\int_0^x e^{t^2}\cos t\,dt$ 求导。只做「把上限 $x$ 代进整个被积函数」这一步，写出结果。 · step=true · originalId=fce8d47a-a3e9-41fa-8cc1-935fa1f052f5 · topic=变限积分求导：替换被积函数中每一处积分变量 · pointIds=["数学/高等数学/一元函数积分学/变限积分与牛顿-莱布尼茨公式#变限积分求导"]

### 学生作答 · correct · 你来一步

$e^{x^2}\cos x$

下限固定、上限是 $x$，且被积函数连续。保留乘积结构，把指数里的 $t$ 和余弦里的 $t$ 都替换为 $x$，得到 $e^{x^2}\cos x$。结果已经是导数。

## 第 6 回合 · 夕星

- 工具 `grade_answer` · widgetId=01a23f95-12b4-76a9-946a-b9092b9a47c1 · result=correct · feedback=指数和余弦里的 $t$ 都换成了 $x$，乘积结构保留正确。

对。两处 $t$ 都换成了 $x$，原来的乘积也保留了。现在换成分式，不带提示，再独立做一次。

- 工具 `ask_question` · subject=数学 · type=填空 · stem=设 $f(x)=\int_1^x\frac{\sin t}{1+t^2}\,dt$，求 $f'(x)$。 · step=false · originalId=fce8d47a-a3e9-41fa-8cc1-935fa1f052f5 · topic=上限是 x：独立完成变限积分求导 · pointIds=["数学/高等数学/一元函数积分学/变限积分与牛顿-莱布尼茨公式#变限积分求导"] · difficulty=1

### 学生作答 · correct

$\frac{\sin x}{1+x^2}$

目标是求整个积分的导数。下限 $1$ 固定，上限就是 $x$，被积函数连续，所以保留分式结构，把分子与分母中的 $t$ 都换成 $x$，得到 $f'(x)=\frac{\sin x}{1+x^2}$。不用对分式再求导。

## 第 7 回合 · 夕星

- 工具 `grade_answer` · widgetId=01a23f95-47f0-7f90-9f9f-cc0e7446e1d6 · result=correct · feedback=独立做对。分子和分母都正确代入了上限 $x$，也没有对结果再求导。

- 工具 `plan_update` · status=done

- 工具 `mark_taught` · point=数学/高等数学/一元函数积分学/变限积分与牛顿-莱布尼茨公式 · status=practiced

- 工具 `plan_update` · status=doing

- 工具 `bank_get` · id=2c5e72a0-ff7f-4654-a3b1-405b2c018dab

- 工具 `bank_get` · id=ed8c9002-63d6-4671-aa1e-cbba50e36fbe

- 工具 `bank_search` · subject=数学 · query=变上限积分 复合函数求导

- 工具 `bank_get` · id=2cd94dbe-7068-4228-b6fe-c0f78a1c0b52

对。分子和分母里的 $t$ 都换成了 $x$，分式保留不动。

现在只改一处：**把上限从 $x$ 换成 $x^2$。** 1994 数学一第三题第（1）问里就有一个上限是平方的积分。先学会这一步，不用管真题里的参数方程。

下限固定、被积函数连续时，遇到这种题，**先代整个上限，再乘上限的导数**。原来上限就是 $x$，它的导数是 $1$，所以乘这一步可以不写。

比如，求 $\int_0^{x^2}(t+1)\,dt$ 对 $x$ 的导数。先用上限 $x^2$ 替换被积函数里的 $t$：

$$
t+1\ \longrightarrow\ x^2+1.
$$

再单独对上限 $x^2$ 求导：

$$
(x^2)'=2x.
$$

最后把两步的结果相乘：

$$
\frac{d}{dx}\left[\int_0^{x^2}(t+1)\,dt\right]=(x^2+1)\cdot 2x.
$$

注意，$2x$ 来自**上限**，不是对代入后得到的 $x^2+1$ 再求导。下面只练「乘哪一项」。

- 工具 `ask_question` · subject=数学 · type=填空 · stem=对 $\int_0^{3x^2}(t+1)\,dt$ 求导。把上限代入被积函数后，得到 $3x^2+1$。这个结果还要乘哪一项？ · step=true · originalId=2cd94dbe-7068-4228-b6fe-c0f78a1c0b52 · topic=上限是 x 的函数：乘上限的导数 · pointIds=["数学/高等数学/一元函数积分学/变限积分与牛顿-莱布尼茨公式#变限积分求导","数学/高等数学/一元函数微分学/求导法则#复合函数求导"]

### 学生作答 · correct · 你来一步

$6x$

上限不是 $x$ 本身，而是 $3x^2$。把上限代入被积函数后，要乘上限对 $x$ 的导数。保留系数 $3$，对 $x^2$ 求导得到 $2x$，所以要乘 $3\cdot 2x=6x$。

## 第 8 回合 · 夕星

- 工具 `grade_answer` · widgetId=01a23f95-d6dd-71b4-9c3b-a7cb034c9e99 · result=correct · feedback=对，乘的是上限 $3x^2$ 的导数，系数 $3$ 保留，得到 $6x$。

对，要乘的是 $6x$。刚才题目已经替你做了「代上限」；接下来两步都由你自己做。

为什么要多乘一项？上限不再和 $x$ 一起等速变化，所以要乘上限相对于 $x$ 的变化率。想看为什么成立，划词问我。

记住顺序：**先把原样的上限代进去，再单独对上限求导。** 两步的结果相乘，不用展开。

- 工具 `ask_question` · subject=数学 · type=填空 · stem=设 $F(x)=\int_1^{1+x^2}\frac{\cos t}{2\sqrt t}\,dt$，求 $F'(x)$。 · step=false · originalId=2cd94dbe-7068-4228-b6fe-c0f78a1c0b52 · topic=上限是 x 的函数：代上限，再乘上限的导数 · pointIds=["数学/高等数学/一元函数积分学/变限积分与牛顿-莱布尼茨公式#变限积分求导","数学/高等数学/一元函数微分学/求导法则#复合函数求导"] · difficulty=2

结束：达到回合上限（8 回合）

Token 总数：560637
