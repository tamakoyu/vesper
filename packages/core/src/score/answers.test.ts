import { describe, expect, it } from "vitest";
import { RESULT_Q, resultCorrect, resultFromLabel, resultOf } from "./answers.ts";

describe("作答结果换算", () => {
  it("按得分判过的以得分为准", () => {
    expect(resultOf({ correct: true, score: 5, max: 5 })).toBe("correct");
    expect(resultOf({ correct: true, score: 5, max: 5, hinted: true })).toBe("hinted");
    expect(resultOf({ correct: null, score: 4, max: 12 })).toBe("partial");
    expect(resultOf({ correct: true, score: 0, max: 5 })).toBe("wrong");
    expect(resultOf({ correct: false, score: null, max: null, careless: true })).toBe("careless");
    expect(resultOf({ correct: null, score: null, max: null })).toBeNull();
  });

  it("会话记录的中文结果；认不出的不猜", () => {
    expect(resultFromLabel("独立做对")).toBe("correct");
    expect(resultFromLabel("提示后做对")).toBe("hinted");
    expect(resultFromLabel("部分对")).toBe("partial");
    expect(resultFromLabel("做错")).toBe("wrong");
    expect(resultFromLabel("差不多吧")).toBeNull();
  });

  it("得分率和对错", () => {
    expect(RESULT_Q.hinted).toBe(0.6);
    expect(resultCorrect("careless")).toBe(false);
    expect(resultCorrect("partial")).toBeNull();
  });
});
