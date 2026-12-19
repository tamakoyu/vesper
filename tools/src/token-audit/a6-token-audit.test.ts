import type { Context } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { measureCalls } from "./capture.ts";
import { countInput, inputParts, textTokens, total } from "./count.ts";
import { paperPng, sharedStem } from "./fixtures.ts";
import { runScenarios } from "./scenarios.ts";

it("按语言和 JSON 结构估算，并按图片内容统计跨调用重发", () => {
  expect(textTokens("exam考试")).toBe(3);
  expect(textTokens('{"a":1}', true)).toBeGreaterThan(textTokens('{"a":1}'));
  const img = {
    type: "image",
    mimeType: "image/png",
    data: paperPng(65, 33).toString("base64"),
  } as const;
  const context: Context = {
    systemPrompt: "固定规则\n当前阶段",
    messages: [{ role: "user", content: [img], timestamp: 0 }],
  };
  const seen = new Map<string, number>();
  expect(countInput(inputParts(context, false), seen).repeated.images).toBe(0);
  context.systemPrompt = "固定规则\n下个阶段";
  context.messages.push({ role: "user", content: [img], timestamp: 1 });
  const next = countInput(inputParts(context, false), seen);
  expect(next.input.images).toBe(12);
  expect(next.repeated.images).toBe(6);
  expect(next.repeated.system).toBe(textTokens("固定规则\n"));
});

it("记录实际工具结果、整页图片、A3 额外调用与各独立判分入口", async () => {
  const calls = await runScenarios();
  const stats = measureCalls(calls);
  const summary = calls.find((call) => call.purpose === "A3 摘要");
  expect(summary?.request.context.tools).toBeUndefined();
  expect(summary?.request.maxTokens).toBe(8000);
  expect(JSON.stringify(summary?.request.context.messages)).not.toContain("两段同心圆弧");
  expect(JSON.stringify(summary?.request.context.messages)).toContain("math-choice");
  const resumed = calls.find((call) => call.purpose === "沿摘要续聊");
  expect(resumed?.request.context.messages[0]?.content).toContain("【早期学习会话摘要】");

  const paper = stats.filter((call) => call.flow === "照片讲题");
  expect(paper.map((call) => call.input.images)).toEqual([1900, 1900, 1900]);
  expect(paper.map((call) => call.repeated.images)).toEqual([0, 1900, 1900]);
  expect(paper[0]?.output.toolCalls).toBeGreaterThan(0);
  expect(paper[1]?.toolResults.map((result) => result.name)).toContain("log_paper");

  const practice = calls.filter((call) => call.flow === "快练判分");
  expect(practice.map((call) => call.purpose)).toEqual([
    "gradeOne 文字解答",
    "gradeOne 照片作答",
    "选择题错因",
  ]);
  expect(
    practice
      .slice(0, 2)
      .every((call) => JSON.stringify(call.request.context.messages).includes(sharedStem)),
  ).toBe(true);
  const redo = calls.filter((call) => call.flow === "错题重做");
  expect(redo.map((call) => call.purpose)).toEqual(["gradeOne 补上旧错因"]);
  expect(JSON.stringify(redo[0]?.request.context.messages)).toContain("学生上次的错因");
  expect(calls.filter((call) => call.flow === "英语专项").map((call) => call.purpose)).toEqual([
    "选择题错因",
    "reviewSet 复盘",
    "aiDrill 阅读强化",
  ]);
  expect(stats.at(-1)?.cumulative.input).toBe(
    stats
      .filter((call) => call.flow === "英语专项")
      .reduce((sum, call) => sum + total(call.input), 0),
  );
});
