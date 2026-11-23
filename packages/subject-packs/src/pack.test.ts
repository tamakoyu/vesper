import { describe, expect, it } from "vitest";
import { FRAME, PACK_SUBJECTS, SYLLABUS, WORDLIST } from "./index.ts";

describe("内置科目包", () => {
  it("考纲树覆盖数学和 408，模块分值都有", () => {
    expect(SYLLABUS.map((s) => s.subject)).toEqual(["数学", "408"]);
    for (const s of SYLLABUS) {
      const max = FRAME.moduleMax[s.subject] ?? {};
      for (const m of s.children) expect(max[m.name], `${s.subject}/${m.name}`).toBeGreaterThan(0);
      expect(Object.values(max).reduce((a, b) => a + b, 0)).toBe(150);
    }
  });

  it("英语、政治框架各 100 分", () => {
    for (const f of [FRAME.english, FRAME.politics]) {
      expect(PACK_SUBJECTS).toContain(f.key);
      expect(f.modules.reduce((a, m) => a + m.max, 0)).toBe(100);
    }
  });

  it("词表不重复、初中词都在词表里", () => {
    const set = new Set(WORDLIST.words);
    expect(set.size).toBe(WORDLIST.words.length);
    for (const w of WORDLIST.basic) expect(set.has(w), w).toBe(true);
  });
});
