// @vitest-environment jsdom
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ApiError, api } from "./api.ts";
import { Transfer } from "./transfer.tsx";

vi.mock("./api.ts", () => ({
  api: vi.fn(),
  authHeaders: () => ({}),
  ApiError: class extends Error {},
  readApiResponse: async (response: Response) => response.json(),
}));
vi.mock("./notes-draft.ts", () => ({ hasUnsavedNotes: () => false }));
vi.mock("./use-practice-draft.ts", () => ({ flushPracticeDrafts: async () => {} }));
vi.mock("./motion.tsx", () => ({ toast: vi.fn() }));
const teardown: (() => void)[] = [];
afterEach(() => {
  for (const fn of teardown.splice(0)) fn();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
function mount() {
  const div = document.createElement("div");
  document.body.append(div);
  const root = createRoot(div);
  flushSync(() =>
    root.render(
      <Transfer
        renderRow={(actions, details) => (
          <>
            {actions}
            {details}
          </>
        )}
      />,
    ),
  );
  teardown.push(() => {
    root.unmount();
    div.remove();
  });
  const get = <T extends HTMLElement>(selector: string) => {
    const element = div.querySelector<T>(selector);
    if (!element) throw Error(selector);
    return element;
  };
  const click = (selector: string) => flushSync(() => get(selector).click());
  return { div, get, click };
}
it("导出默认带已设置的笔记，不带密钥，勾上才检查两次密码", async () => {
  vi.mocked(api).mockResolvedValue({ vault: true, folder: "/下载" });
  const { div, get, click } = mount();
  click("button[aria-expanded]");
  await vi.waitFor(() => expect(div.textContent).toContain("API Key"));
  expect(get<HTMLInputElement>(".chk").checked).toBe(true);
  expect(div.querySelectorAll('[type="password"]')).toHaveLength(0);
  click("label:nth-of-type(2) input");
  const inputs = div.querySelectorAll<HTMLInputElement>('[type="password"]');
  expect(inputs).toHaveLength(2);
  for (const input of inputs) {
    expect(input.labels?.length).toBe(1);
    input.value = "123";
  }
  click("button[type=submit]");
  expect(div.textContent).toContain("密码至少 8 位");
  get<HTMLInputElement>("[name=password]").value = "12345678";
  click("button[type=submit]");
  expect(div.textContent).toContain("两次密码不一致");
});
it("直接上传 File，预览后密码错能重试，也能跳过密钥手动重启", async () => {
  const counts = { sessions: 4, questions: 12, answers: 11, mistakes: 3 };
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({
        counts,
        current: { ...counts, sessions: 2 },
        secrets: true,
        appVersion: "1.2.3",
        exportedAt: "2026-12-23T11:00:00Z",
        target: "/test/夕星笔记 2",
      }),
    )
    .mockRejectedValueOnce(new ApiError("密码不对"))
    .mockResolvedValueOnce(Response.json({ manual: true }));
  vi.stubGlobal("fetch", fetch);
  const { div, get, click } = mount();
  const file = new File(["测试数据"], "测试.vesper");
  const input = get("input[type=file]");
  Object.defineProperty(input, "files", { value: [file] });
  flushSync(() => input.dispatchEvent(new Event("change", { bubbles: true })));
  await vi.waitFor(() => expect(div.textContent).toContain("这台设备现有的内容会被替换"));
  expect(fetch.mock.calls[0]?.[1].body).toBe(file);
  expect(div.textContent).toContain("4 个会话");
  expect(div.textContent).toContain("2 个会话");
  expect(get(".btn.pri").textContent).toBe("替换并重新打开");
  get<HTMLInputElement>("input[name=password]").value = "错误密码";
  click(".btn.pri");
  await vi.waitFor(() => expect(div.textContent).toContain("密码不对"));
  click(".chk");
  expect(div.querySelector("input[name=password]")).toBeNull();
  click(".btn.pri");
  await vi.waitFor(() => expect(div.textContent).toContain("请手动重启夕星"));
  expect(JSON.parse(fetch.mock.calls[2]?.[1].body)).toEqual({ skipSecrets: true });
});
it("未配置时隐藏笔记，导出只取作答草稿，能换文件夹，完成后写明存到哪", async () => {
  vi.mocked(api).mockResolvedValue({ vault: false, folder: "/下载" });
  const fetch = vi
    .fn()
    .mockResolvedValue(Response.json({ path: "/移动硬盘/夕星迁移-2026-12-23.vesper" }));
  vi.stubGlobal("fetch", fetch);
  const draft = JSON.stringify({ text: "未交" });
  localStorage.setItem("vesper-essay-42", draft);
  localStorage.setItem("vesper-ipad-token", "仅在本机");
  teardown.push(() => localStorage.clear());
  const chooseFolder = vi.fn().mockResolvedValueOnce(null).mockResolvedValue("/移动硬盘");
  vi.stubGlobal("vesper", { chooseFolder });
  const { div, click } = mount();
  click("button[aria-expanded]");
  await vi.waitFor(() => expect(div.textContent).toContain("API Key"));
  expect(div.textContent).not.toContain("笔记库");
  // 取消选择时保留原来的位置。
  click("dd button");
  await vi.waitFor(() => expect(chooseFolder).toHaveBeenCalledTimes(1));
  expect(div.textContent).toContain("/下载");
  click("dd button");
  await vi.waitFor(() => expect(div.textContent).toContain("/移动硬盘"));
  click("button[type=submit]");
  await vi.waitFor(() =>
    expect(div.textContent).toContain("已导出到 /移动硬盘/夕星迁移-2026-12-23.vesper"),
  );
  expect(JSON.parse(fetch.mock.calls[0]?.[1].body)).toEqual({
    folder: "/移动硬盘",
    notes: false,
    drafts: { "vesper-essay-42": draft },
  });
});
