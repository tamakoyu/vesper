import { expect, it } from "vitest";
import { isSupportNote } from "./note-links.ts";

it("只把根目录下的笔记规范、计划、模板当成辅助文件夹", () => {
  for (const path of ["笔记规范/笔记格式规范.md", "计划/2026-12/周计划.md", "模板/章节笔记.md"])
    expect(isSupportNote(path)).toBe(true);
  for (const path of ["数学/线代/01-行列式.md", "数学/计划/复习.md", "计划.md", "模板题/合成.md"])
    expect(isSupportNote(path)).toBe(false);
});

it("根目录附件不列入笔记页，章节下的同名目录不受影响", () => {
  expect(isSupportNote("附件/说明.md")).toBe(true);
  expect(isSupportNote("数学/附件/例题.md")).toBe(false);
});
