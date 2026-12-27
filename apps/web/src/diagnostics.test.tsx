// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { createReporter, watchErrors } from "./diagnostics.ts";
import { DataPanel } from "./pages/settings.tsx";

const device = vi.hoisted(() => ({ lan: false }));
vi.mock("./api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./api.ts")>()),
  get isLanClient() {
    return device.lan;
  },
  authHeaders: () => ({ "x-vesper-token": "do-not-record" }),
  token: "local",
}));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  Link: () => null,
}));
afterEach(() => {
  device.lan = false;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  history.replaceState(null, "", "/");
});
it("一分钟去重，每次打开最多 50 条，上报失败也不重试", async () => {
  vi.useFakeTimers();
  history.replaceState(null, "", "/session/exampleId?token=abc");
  const post = vi.fn().mockRejectedValue(new Error("offline"));
  vi.stubGlobal("fetch", post);
  const report = createReporter();
  const e = new TypeError("Broken 'private' in /Users/Alice/work/test.ts");
  report(e);
  vi.advanceTimersByTime(59999);
  report(e);
  expect(post).toHaveBeenCalledTimes(1);
  const body = post.mock.calls[0]?.[1].body;
  expect(body).not.toMatch(/do-not-record|exampleId|abc|private|Alice/);
  expect(JSON.parse(body)).toMatchObject({
    route: "/session/{-$id}",
    version: expect.any(String),
    name: "TypeError",
  });
  vi.advanceTimersByTime(1);
  report(e);
  expect(post).toHaveBeenCalledTimes(2);
  for (let i = 0; i < 55; i++) report(new Error(`Failure ${i}`));
  await vi.advanceTimersByTimeAsync(120000);
  expect(post).toHaveBeenCalledTimes(50);
});
it("设置数据页在版本后面提供诊断下载，局域网页不显示", () => {
  const client = new QueryClient();
  client.setQueryData(["release-current"], { current: "0.1.20" });
  const panel = () =>
    renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <DataPanel />
      </QueryClientProvider>,
    );
  const html = panel();
  const mount = document.createElement("div");
  mount.innerHTML = html;
  const rows = [...mount.querySelectorAll(".row .a")].map((el) => el.textContent);
  expect(rows).toContain("版本");
  expect(rows[rows.indexOf("版本") + 1]).toBe("诊断记录");
  expect(mount.textContent).toContain("最近 7 天的手写和报错记录，不含题目和笔迹");
  expect(
    mount.querySelector('a.btn.sec.sm[download][href^="/api/diagnostics/export?token="]')
      ?.textContent,
  ).toBe("导出");
  device.lan = true;
  expect(panel()).not.toContain("诊断记录");
  client.clear();
});

it("全局监听不取消默认报错，模型异常只留状态和类别", () => {
  const post = vi.fn().mockResolvedValue({});
  vi.stubGlobal("fetch", post);
  const target = new EventTarget();
  vi.spyOn(window, "addEventListener").mockImplementation(target.addEventListener.bind(target));
  watchErrors();
  const error = new ErrorEvent("error", {
    cancelable: true,
    error: new TypeError("Cannot read property"),
  });
  const rejection = Object.assign(new Event("unhandledrejection", { cancelable: true }), {
    reason: Object.assign(new Error("private model reply"), { model: true, status: 502 }),
  });
  expect(target.dispatchEvent(error)).toBe(true);
  expect(target.dispatchEvent(rejection)).toBe(true);
  expect(post).toHaveBeenCalledTimes(2);
  expect(JSON.parse(post.mock.calls[1]?.[1].body)).toMatchObject({
    name: "ModelError",
    message: "HTTP 502",
    status: 502,
    stack: [],
  });
});
