import { describe, expect, it } from "vitest";
import { findMarkSpan, indexMarkText, markOccurrence } from "./marks.ts";

describe("会话标注定位", () => {
  it("忽略空白，按消息中出现的次数定位，重叠的出现也分开计数", () => {
    const index = indexMarkText([{ text: " 甲\n甲　甲  " }]);
    expect(findMarkSpan(index, "甲\t甲", 0)).toEqual({ start: 0, end: 2 });
    expect(findMarkSpan(index, "甲甲", 1)).toEqual({ start: 1, end: 3 });
    expect(findMarkSpan(index, "甲甲", 2)).toBeUndefined();
    expect(markOccurrence(index, "甲 甲", 1)).toBe(1);
    expect(markOccurrence(index, "乙", 1)).toBe(-1);
    expect(findMarkSpan(index, "  ", 0)).toBeUndefined();
  });

  it("行内与独立公式都按 tex 匹配，不能匹配公式内部的一截字", () => {
    const index = indexMarkText([
      { tex: "a + b", display: true },
      { text: "a + b" },
      { tex: "a+b" },
    ]);
    expect(findMarkSpan(index, "$ a + b $", 0)).toEqual({ start: 0, end: 5 });
    expect(findMarkSpan(index, "$a+b$", 1)).toEqual({ start: 8, end: 13 });
    expect(findMarkSpan(index, "a+b", 0)).toEqual({ start: 5, end: 8 });
    expect(findMarkSpan(index, "$a+", 0)).toBeUndefined();
  });

  it("同一消息的不同 rich 块连续计数，可以定位到跨块的原话", () => {
    const index = indexMarkText([
      { text: "第一块：相同内容\n" },
      { text: " 相同内容" },
      { text: "。下一块" },
    ]);
    expect(markOccurrence(index, "相同内容", 8)).toBe(1);
    expect(findMarkSpan(index, "内容 相同", 0)).toEqual({ start: 6, end: 10 });
    expect(findMarkSpan(index, "相同内容。下一块", 0)).toEqual({ start: 8, end: 16 });
  });
});
