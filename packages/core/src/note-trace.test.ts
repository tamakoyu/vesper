import { expect, it } from "vitest";
import { noteTrace } from "./note-trace.ts";

it("兼容新旧笔记回执，只交付路径和节名", () => {
  const path = "数学/笔记.md",
    section = "节";
  for (const output of [
    [{ path, 命中: [[1, section]], snippet: "正文" }],
    { status: "hit", blocks: [{ path, section, body: "正文" }] },
    { 正文: "正文", version: "v" },
  ]) {
    expect(
      noteTrace("notes_read", { path, heading: section, query: "词" }, JSON.stringify(output)),
    ).toEqual({ status: "hit", sources: [{ path, section }], query: "词" });
  }
  expect(noteTrace("notes_search", {}, "【没有结果】未命中")?.status).toBe("miss");
  expect(noteTrace("notes_read", {}, "已读过，沿用上面的结果")?.status).toBe("repeat");
  expect(noteTrace("notes_read", {}, "【版本过期】已改")?.status).toBe("error");
  expect(noteTrace("notes_read", {}, {})).toBeUndefined();
  expect(noteTrace("notes_search", {}, [{}])).toBeUndefined();
  expect(noteTrace("bank_get", {}, [])).toBeUndefined();
});
