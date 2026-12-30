// @vitest-environment jsdom
// @vitest-environment-options {"url":"http://localhost/"}
import { QueryClientProvider } from "@tanstack/react-query";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MistakesPage } from "./pages/mistakes.tsx";
import { QuestionCard, ViewAnswerButton } from "./pages/question-card.tsx";
import { queryClient } from "./queries.ts";

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
  useSearch: () => ({}),
  Link: () => null,
}));

const item = {
  id: "m",
  questionId: "q",
  type: "解答",
  stem: "合成题干",
  figures: [],
  due: 1,
  learnerAnswer: "上次作答",
};
const ready = {
  status: "ready",
  content: {
    answer: "综合结论",
    doubt: "核实题设",
    parts: [{ steps: [{ title: "分解", body: "$$x=1$$\n检查条件", note: "符号" }] }],
  },
};
const request = vi.fn<typeof fetch>();
const get = (selector: string) => document.querySelector(selector) as HTMLElement;
let root: Root;
function render(child: React.ReactNode) {
  flushSync(() =>
    root.render(<QueryClientProvider client={queryClient}>{child}</QueryClientProvider>),
  );
}
beforeEach(() => {
  vi.stubGlobal("fetch", request.mockReset());
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  root.unmount();
  document.body.replaceChildren();
  queryClient.clear();
  vi.unstubAllGlobals();
});
it("电脑重做只在结果内显示分步和一次答案，历史与评分保留原位", async () => {
  queryClient.setQueryData(["mistakes", "open"], [item]);
  queryClient.setQueryData(["solution", "q"], ready);
  request.mockImplementation(async (url) =>
    Response.json(
      String(url).endsWith("/intervals")
        ? [86400000]
        : { answer: "原答案", analysis: "原解析", correctChoices: "" },
    ),
  );
  render(<MistakesPage />);
  await vi.waitFor(() => expect(get(".redo-f .txt")).toBeTruthy());
  expect(document.body.textContent).not.toMatch(/综合结论|分解|核实题设|正在写标准答案/);
  flushSync(() => get(".redo-f .txt").click());
  await vi.waitFor(() => expect(get(".redo-reference .sol-step-title")?.textContent).toBe("分解"));
  expect(get(".redo-result").textContent?.match(/综合结论/g)).toHaveLength(1);
  expect(get(".redo-explanation").textContent).toContain("存疑核实题设");
  expect(get(".redo-explanation .mblock")).toBeTruthy();
  expect(get(".redo").textContent).not.toMatch(/原答案|原解析/);
  await vi.waitFor(() =>
    expect(get(".redo-result > .redo-review + .redo-rating .rate button small")?.textContent).toBe(
      "明天再练",
    ),
  );
  expect(get(".redo-review .redo-history")).toBeNull();
  expect(get("dialog")).toBeNull();
  expect(request.mock.calls.some(([url]) => String(url).endsWith("/solution"))).toBe(false);
});
it("看答案仍在翻面后才读取，保留题面、答案、存疑和重写", async () => {
  queryClient.setQueryData(["question", "q"], item);
  request.mockImplementation(async () => Response.json(ready));
  render(
    <QuestionCard label="合成题目" questionId="q">
      <ViewAnswerButton />
    </QuestionCard>,
  );
  expect(request).not.toHaveBeenCalled();
  flushSync(() => get(".qc-view-answer").click());
  await vi.waitFor(() =>
    expect(get(".qcard .sol-ans")?.textContent).toBe("答案综合结论存疑核实题设"),
  );
  expect(get(".qcard .sol-q").textContent).toBe(item.stem);
  expect(get(".qcard .qc-actions button").textContent).toBe("重写");
  expect(request).toHaveBeenCalledTimes(1);
});
