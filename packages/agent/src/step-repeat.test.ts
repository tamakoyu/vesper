import { fauxToolCall } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { repeatStepNotice, sameNumericStep } from "./step-repeat.ts";
import { teachingBeforeCard } from "./teaching.ts";
import { ToolTurn } from "./tool-turn.ts";

it.each([
  ["请计算 $2 × 3$。", "计算 14×5"],
  ["按第 $2$ 列展开，填入 $5A_{32}$ 的系数。", "按第2列展开，填入 $9A_{32}$ 的系数"],
  [
    String.raw`求 $\begin{vmatrix}3&-4\\6&7\end{vmatrix}$ 的值`,
    String.raw`求 $\begin{vmatrix}8&-2\\5&9\end{vmatrix}$ 的值。`,
  ],
])("普通数据换值仍是同一小步 %s", (a, b) => {
  expect(sameNumericStep(a, b)).toBe(true);
});

it.each([
  ["按第 $2$ 列展开，乘数是 $3$。", "按第 $3$ 列展开，乘数是 $4$。"],
  ["求 $2A_{21}$", "求 $3A_{31}$"],
  ["行列式的两行是 (2,3) 和 (2,3)", "行列式的两行是 (5,6) 和 (7,8)"],
  ["矩阵第一列是 1,2,3", "矩阵第一列是 4,2,3"],
  ["求 $x^2$ 的导数", "求 $x^3$ 的导数"],
  ["求 $3x^{12}$ 的导数", "求 $2x^{13}$ 的导数"],
  ["计算 $2-3$", "计算 $2+4$"],
  ["写出 0 与 2 的积", "写出 3 与 2 的积"],
  ["数排列 231 的逆序", "数排列 213 的逆序"],
  ["当 x>2 时选哪种方法", "当 x>4 时选哪种方法"],
  ["求 $2+3$ 的值", "求 $2+3$ 的相反数"],
  ["数出第 3 行有几个零", "数出第 4 行有几个零"],
  ["写出 8 位补码", "写出 16 位补码"],
  ["解释主旨", "解释主旨"],
])("编号、条件、关键值或判断改变时放行 %s", (a, b) => {
  expect(sameNumericStep(a, b)).toBe(false);
});

it("方法标题和单纯判对不能代替正文讲解", () => {
  const title = "## 二阶行列式：两条对角线相乘，再相减。";
  const visible = (text: string) => teachingBeforeCard([{ type: "text", text }]).visible;
  expect(visible(title)).toBe(false);
  expect(visible(`${title}\n\n你做得对，答案是 $8-(-15)=23$。`)).toBe(false);
  expect(visible(`${title}\n\n先分别算出两条对角线的乘积，再用前一个减去后一个。`)).toBe(true);
});

it("断线重连后仍记得本轮已经提醒过，原参数可直接重试", () => {
  const input = { step: true, stem: "计算 5+3" };
  const turn = new ToolTurn(
    [
      {
        id: "a",
        role: "assistant",
        parts: [{ type: "tool_call", id: "q", name: "ask_question", input }],
      },
      {
        id: "b",
        role: "tool",
        parts: [{ type: "tool_result", id: "q", output: repeatStepNotice, isError: true }],
      },
    ],
    new Set(),
  );
  turn.beginReply([]);
  expect(turn.stepGuard.warned).toBe(true);
  expect(turn.before(fauxToolCall("ask_question", input))).toBeUndefined();
  expect(turn.stalled).toBe(false);
});
