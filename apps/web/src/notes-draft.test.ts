import type { NoteDocument } from "@vesper/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "./api.ts";
import { NoteDraft } from "./notes-draft.ts";

const { request } = vi.hoisted(() => {
  vi.stubGlobal("window", { addEventListener: vi.fn() });
  return { request: vi.fn() };
});
vi.mock("./api.ts", () => ({
  api: request,
  ApiError: class extends Error {
    constructor(
      message: string,
      readonly status: number,
    ) {
      super(message);
    }
  },
  socket: { on: vi.fn() },
}));
vi.mock("./queries.ts", () => ({
  queryClient: { invalidateQueries: vi.fn() },
}));

const path = "数学/极限.md";
function file(body: string, mtime: number): NoteDocument {
  return {
    path,
    version: { mtime, hash: String(mtime) },
    body,
    prefix: "---\r\ntags: [高数]\r\n---\r\n",
  };
}

beforeEach(() => request.mockReset());

describe("按段编辑的保存状态", () => {
  it("没有待保存内容时直接显示外部文件", async () => {
    const draft = new NoteDraft("test", path);
    const first = file("原文", 1);
    const outside = file("外部修改", 2);
    draft.replace(first);
    request.mockResolvedValueOnce(outside);
    await draft.load();
    expect(draft.getSnapshot()).toMatchObject({ base: outside, body: "外部修改", conflict: false });
    expect(draft.dirty).toBe(false);
  });

  it("有待保存内容时暂停写入，保留原属性并可换用外面的版本", async () => {
    const draft = new NoteDraft("test", path);
    const first = file("原文", 1);
    const outside = file("外部修改", 2);
    draft.replace(first);
    draft.edit("我的修改\n下一行");
    request.mockResolvedValueOnce(outside);
    await draft.load();
    expect(await draft.flush()).toBe(false);
    expect(request).toHaveBeenCalledTimes(1);
    expect(draft.getSnapshot()).toMatchObject({
      outside,
      body: "我的修改\n下一行",
      conflict: true,
    });
    expect(draft.sourceForCopy()).toBe(`${first.prefix}我的修改\r\n下一行`);
    request.mockResolvedValueOnce(outside);
    await draft.takeOutside();
    expect(draft.getSnapshot()).toMatchObject({ base: outside, body: "外部修改", conflict: false });
  });

  it("读写之间出现外部变更时保留本地草稿并读取外部版本", async () => {
    const draft = new NoteDraft("test", path);
    const outside = file("外部修改", 2);
    draft.replace(file("原文", 1));
    draft.edit("本地修改");
    request.mockRejectedValueOnce(new ApiError("冲突", 409)).mockResolvedValueOnce(outside);
    expect(await draft.flush()).toBe(false);
    expect(draft.getSnapshot()).toMatchObject({ outside, body: "本地修改", conflict: true });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("前一次保存还在进行时继续输入，用新的版本接着保存", async () => {
    const draft = new NoteDraft("test", path);
    let finish!: (note: NoteDocument) => void;
    const firstWrite = new Promise<NoteDocument>((resolve) => {
      finish = resolve;
    });
    const first = file("原文", 1);
    const second = file("第一处修改", 2);
    const third = file("第一处和第二处修改", 3);
    request.mockReturnValueOnce(firstWrite).mockResolvedValueOnce(third);
    draft.replace(first);
    draft.edit(second.body);
    const pending = draft.flush();
    draft.edit(third.body);
    finish(second);
    expect(await pending).toBe(true);
    expect(request).toHaveBeenNthCalledWith(2, "/api/notes/document", {
      method: "PUT",
      body: { vault: "test", path, version: second.version, body: third.body },
    });
    expect(draft.dirty).toBe(false);
  });
});
