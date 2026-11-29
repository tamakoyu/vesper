import { describe, expect, it } from "vitest";
import { reviewTxtName, stripContext, vocabToReviewTxt } from "./vocab-export.ts";

/** 照「单词复习助手」的 parseLine 抄一份，确认导出的每一行都能原样读回来 */
function parseLine(input: string) {
  const line = input.trim();
  if (!line) return null;
  let word = "";
  let meaning = "";
  const cIdx = line.search(/[一-鿿]/);
  if (cIdx === 0) return null;
  if (cIdx > 0) {
    word = line.slice(0, cIdx);
    meaning = line.slice(cIdx);
  } else {
    const m = line.match(/^([A-Za-z][^=,，:：;；|\t]*?)[=,，:：;；|\t]\s*(.+)$/);
    if (m) {
      word = m[1] ?? "";
      meaning = m[2] ?? "";
    } else word = line;
  }
  word = word.replace(/[=,，:：;；|\t\s]+$/, "").trim();
  meaning = meaning.replace(/^[=,，:：;；|\t\s]+/, "").trim();
  if (!word || !/^[A-Za-z]/.test(word)) return null;
  const pm = word.match(
    /^(.+?)\s+\(?(n|v|vt|vi|adj|adv|prep|conj|pron|art|num|int|interj)\.?\)?$/i,
  );
  if (pm) {
    const pos = `${pm[2]?.toLowerCase()}.`;
    word = (pm[1] ?? "").trim();
    if (meaning && !meaning.toLowerCase().startsWith(pos)) meaning = pos + meaning;
  }
  return { word, meaning };
}

const readBack = (text: string) =>
  text
    .split(/\r?\n/)
    .map(parseLine)
    .filter((x) => x);

describe("生词本导出给单词复习助手", () => {
  it("每行一个词，单词和释义都能被那边读对", () => {
    const { text, count } = vocabToReviewTxt([
      { word: "curb", pos: "v.", meaning: "遏制、限制（疾病传播）" },
      { word: "blaze", pos: "n.", meaning: "大火，此处指野火" },
      { word: "peter out", pos: "phr. v.", meaning: "逐渐减弱直至熄灭" },
      { word: "prescribed burn", pos: "n. phr.", meaning: "计划烧除" },
      { word: "resilient", pos: "adj.", meaning: "能恢复的\n有韧性的" },
      { word: "testament", pos: "n.", meaning: "a testament to 表示「是……的证明」" },
      { word: "gist", meaning: "main idea" },
      { word: "abandon" },
    ]);
    expect(count).toBe(8);
    expect(text.endsWith("\r\n")).toBe(true);
    expect(readBack(text)).toEqual([
      { word: "curb", meaning: "v.遏制、限制" },
      { word: "blaze", meaning: "n.大火" },
      { word: "peter out", meaning: "逐渐减弱直至熄灭" },
      { word: "prescribed burn", meaning: "计划烧除" },
      { word: "resilient", meaning: "adj.能恢复的 有韧性的" },
      { word: "testament", meaning: "n.释义：a testament to 表示「是……的证明」" },
      { word: "gist", meaning: "main idea" },
      { word: "abandon", meaning: "" },
    ]);
  });

  it("跳过那边读不了的词，同一个词只写一次", () => {
    const r = vocabToReviewTxt([
      { word: "Curb", meaning: "遏制" },
      { word: "curb ", meaning: "限制" },
      { word: "中文词", meaning: "无效" },
      { word: "'tis", meaning: "是" },
    ]);
    expect(r.count).toBe(1);
    expect(r.skipped).toEqual(["中文词", "'tis"]);
    expect(readBack(r.text)).toEqual([{ word: "Curb", meaning: "遏制" }]);
    expect(vocabToReviewTxt([]).text).toBe("");
  });

  it("去掉语境说明，只留词义", () => {
    expect(stripContext("大火，此处指野火")).toBe("大火");
    expect(stripContext("发生的节律，此处指历史上的火灾发生频率")).toBe("发生的节律");
    expect(stripContext("压制；此处指人为扑灭野火的措施")).toBe("压制");
    expect(stripContext("遏制、限制（疾病传播）")).toBe("遏制、限制");
    expect(stripContext("逐渐削弱（扑灭火灾的能力）")).toBe("逐渐削弱");
    expect(stripContext("看见；文中指意识到")).toBe("看见");
    expect(stripContext("证明、明证；a testament to 表示「是……的证明」")).toBe(
      "证明、明证；a testament to 表示「是……的证明」",
    );
    expect(stripContext("计划烧除，即有计划、受控制的燃烧")).toBe(
      "计划烧除，即有计划、受控制的燃烧",
    );
    expect(stripContext("上级下达的任务或指令")).toBe("上级下达的任务或指令");
    // 全是说明时保留原文，不导出空释义
    expect(stripContext("此处指野火")).toBe("此处指野火");
    expect(stripContext("（美）")).toBe("（美）");
    expect(stripContext("这里；在这里")).toBe("这里；在这里");
    expect(stripContext("同时；在此期间")).toBe("同时；在此期间");
    expect(stripContext("文本，这里指合同条文")).toBe("文本");
  });

  it("文件名带日期", () => {
    expect(reviewTxtName(new Date(2026, 10, 9))).toBe("夕星生词-20261109.txt");
  });
});
