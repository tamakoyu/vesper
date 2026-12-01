import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseSolution, SOLUTION_PROMPT } from "./solution.ts";

const steps =
  String.raw`代入公式

$$\begin{aligned}
x &= \frac{1}{2}\\
=== 技巧 ===
\end{aligned}$$

` +
  [
    "```c",
    "int same = a === b;",
    "/*",
    "=== 技巧 ===",
    "--- 步骤：不要切开代码",
    "--- 关键",
    "*/",
    "```",
    "---",
    "=== 参考 ===",
  ].join("\n");

const output = `=== 答案 ===
$x=1$
=== 小问 (1) ===
--- 步骤：代入
${steps}
--- 关键
先检查分母非零。
--- 步骤：检验
代回原式。
=== 小问 (2) ===
--- 步骤：给结论
无解。
=== 考法 ===
名称：代数变形
怎么出：给等式求未知数。
特征：含有分式。
=== 知识点 ===
- 等式变形 | 代数 | 第一问第一步，要求 $|x| > 0$。
- 代回 | | 第一问第二步。
=== 技巧 ===
- 先找定义域。
- 代回原式验算。
=== 存疑 ===
参考答案漏写了第二问。`;

describe("H6 答案格式", () => {
  it("使用任务卡里的原文提示词", () => {
    const plan = readFileSync(new URL("../../../../docs/plan.md", import.meta.url), "utf8");
    const prompt = plan.split("**H6 提示词**")[1]?.split("\n```\n")[1]?.split("\n```")[0];
    expect(SOLUTION_PROMPT).toBe(prompt);
  });

  it("保留公式、代码和 Markdown 分隔线，解析每个小问、步骤和关键说明", () => {
    expect(parseSolution(output)).toEqual({
      answer: "$x=1$",
      parts: [
        {
          name: "(1)",
          steps: [
            { title: "代入", body: steps, note: "先检查分母非零。" },
            { title: "检验", body: "代回原式。" },
          ],
        },
        { name: "(2)", steps: [{ title: "给结论", body: "无解。" }] },
      ],
      pattern: { name: "代数变形", how: "给等式求未知数。", signal: "含有分式。" },
      points: [
        { name: "等式变形", where: "代数", use: "第一问第一步，要求 $|x| > 0$。" },
        { name: "代回", use: "第一问第二步。" },
      ],
      tips: ["先找定义域。", "代回原式验算。"],
      doubt: "参考答案漏写了第二问。",
    });
  });

  it("接受外层围栏、分隔行空格、全角等号和冒号及括号写法", () => {
    const loose = output
      .replace("=== 答案 ===", "  ＝＝＝ 答案 ＝＝＝ ")
      .replace("=== 小问 (1) ===", " === 小问（1） === ")
      .replace("--- 步骤：代入", " --- 步骤: 代入  ")
      .replace("名称：代数变形", "名称 : 代数变形");
    expect(parseSolution(["```markdown", ...loose.split("\n"), "```"].join("\r\n"))).toEqual(
      parseSolution(output),
    );
  });

  it("小问用罗马数字、一步写几条关键也收", () => {
    const text = output
      .replace("=== 小问 (1) ===", "=== 小问 (Ⅰ) ===")
      .replace("--- 关键\n先检查", "--- 关键\n先看条件。\n--- 关键\n先检查");
    const { parts } = parseSolution(text);
    expect(parts[0]?.name).toContain("(I)");
    expect(parts[0]?.steps.find((s) => s.note)?.note).toMatch(/^先看条件。\n\n/);
  });

  it("接受单个不具名小问，并省略可选的关键和存疑", () => {
    const simple = output
      .replace("小问 (1)", "小问")
      .replace(/--- 关键\n先检查分母非零。\n/, "")
      .replace(/=== 小问 \(2\) ===[\s\S]*?(?==== 考法)/, "")
      .split("\n=== 存疑 ===")[0] as string;
    const parsed = parseSolution(simple);
    expect(parsed.parts).toEqual([
      {
        steps: [
          { title: "代入", body: steps },
          { title: "检验", body: "代回原式。" },
        ],
      },
    ]);
    expect(parsed).not.toHaveProperty("doubt");
  });

  it.each([
    ["缺必需段", output.replace("=== 知识点 ===", "")],
    ["缺步骤", output.replace("=== 小问 (2) ===\n--- 步骤：给结论\n无解。", "=== 小问 (2) ===")],
    ["空步骤正文", output.replace("代回原式。\n=== 小问", "\n=== 小问")],
    ["空步骤标题", output.replace("--- 步骤：检验", "--- 步骤：")],
    ["缺考法字段", output.replace("特征：含有分式。\n", "")],
  ])("拒绝%s", (_name, raw) => {
    expect(() => parseSolution(raw)).toThrow();
  });
});
