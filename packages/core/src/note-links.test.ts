import { expect, it } from "vitest";
import { isSupportNote } from "./note-links.ts";

it("只把根目录下的笔记规范、计划、模板当成辅助文件夹", () => {
  for (const path of ["笔记规范/笔记格式规范.md", "计划/2026-12/周计划.md", "模板/章节笔记.md"])
    expect(isSupportNote(path)).toBe(true);
  for (const path of ["数学/线代/01-行列式.md", "数学/计划/复习.md", "计划.md", "模板题/合成.md"])
    expect(isSupportNote(path)).toBe(false);
});
