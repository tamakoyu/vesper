import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkContrast, contrast, lintThemeUsage, parseThemes } from "./check.ts";

const tokens = readFileSync(
  new URL("../../../packages/ui/src/tokens.css", import.meta.url),
  "utf8",
);

describe("主题检查", () => {
  it("对比度：WCAG 公式", () => {
    expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrast("#d97757", "#faf9f5")).toBeCloseTo(2.96, 2);
  });

  it("读出三套主题，夕星的珊瑚只做填充、当字用按下色", () => {
    const t = parseThemes(tokens);
    expect(Object.keys(t).sort()).toEqual(["sparkle", "yumebanchi", "yuzutsu"]);
    expect(t.yuzutsu?.["--t-signal-fill"]).toBe("#d97757");
    expect(t.yuzutsu?.["--signal"]).toBe("#a9583e");
  });

  it("现行令牌的文字对比度全部达标", () => {
    const rows = checkContrast(tokens);
    expect(rows.length).toBeGreaterThan(60);
    expect(rows.filter((r) => r.ratio < r.min)).toEqual([]);
  });

  it("前端样式不写颜色字面量，例外要写 theme-ok", () => {
    expect(lintThemeUsage("a.css", ".x { color: #fff; }")).toHaveLength(1);
    expect(lintThemeUsage("a.css", ".x { box-shadow: 0 1px 0 rgb(0 0 0 / 0.2); }")).toEqual([]);
    expect(lintThemeUsage("a.css", ".x { color: rgba(1, 1, 3, 0.5); }")).toHaveLength(1);
    expect(lintThemeUsage("a.css", ".x { border-radius: 8px; }")).toHaveLength(1);
    expect(lintThemeUsage("a.css", ".x { border-radius: 2px; }")).toEqual([]);
    expect(lintThemeUsage("a.ts", '// theme-ok: 判分图\ng.fillStyle = "#fff";')).toEqual([]);
    expect(
      lintThemeUsage("a.css", ".x { mask-image: linear-gradient(#000, transparent); }"),
    ).toEqual([]);
  });
});
