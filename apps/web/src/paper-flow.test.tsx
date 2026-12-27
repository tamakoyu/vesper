// @vitest-environment jsdom
// @vitest-environment-options {"url":"http://paper.test/"}
import { QueryClientProvider } from "@tanstack/react-query";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MistakesPage } from "./pages/mistakes.tsx";
import { PracticePage } from "./pages/practice.tsx";
import { IpadSessionPaper } from "./pages/session-paper.tsx";
import { queryClient } from "./queries.ts";
import { QuestionFix } from "./question-fix.tsx";

import { RichText } from "./rich-text.tsx";

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
  useSearch: () => ({}),
  Link: () => null,
  Navigate: () => null,
}));
const q = { id: "q", questionId: "q", stem: "合成题目", figures: [], type: "解答" };
const get = (s: string) => document.querySelector(s) as HTMLButtonElement;
const click = (s: string) => flushSync(() => get(s).click());
const json = (obj: unknown) => new Response(JSON.stringify(obj));
const request = vi.fn<typeof fetch>();
let root: Root;
function mount(children: React.ReactNode) {
  flushSync(() =>
    root.render(
      <QueryClientProvider client={queryClient}>
        {children}
        <QuestionFix />
      </QueryClientProvider>,
    ),
  );
}
function select() {
  const range = document.createRange();
  range.selectNodeContents(get("[data-from]"));
  getSelection()?.removeAllRanges();
  getSelection()?.addRange(range);
  flushSync(() => document.dispatchEvent(new Event("selectionchange")));
}
function pendingResponse() {
  let resolve!: (value: Response) => void;
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}
const btn = ".question-fix button";
const fixed = { changed: true, fixId: "f", fixed: "新题面" };
beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("fetch", request.mockReset());
  HTMLDialogElement.prototype.showModal = vi.fn();
  HTMLDialogElement.prototype.close = vi.fn();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(1133);
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(744);
  vi.spyOn(Element.prototype, "getClientRects").mockReturnValue([
    new DOMRect(10, 10, 100, 20),
  ] as unknown as DOMRectList);
  Range.prototype.getBoundingClientRect = () => new DOMRect(10, 30, 100, 20);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    () => new Proxy({}, { get: () => vi.fn() }) as CanvasRenderingContext2D,
  );
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  root.unmount();
  document.body.replaceChildren();
  queryClient.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
it("按下纠错后选区先折叠仍可提交，收起不取消，成功时恢复撤销", async () => {
  const task = pendingResponse();
  request.mockReturnValue(task.promise);
  mount(<RichText questionId="q" field="stem" text={q.stem} />);
  select();
  const b = get(btn);
  flushSync(() => b.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
  getSelection()?.removeAllRanges();
  flushSync(() => document.dispatchEvent(new Event("selectionchange")));
  flushSync(() => b.click());
  expect(request).toHaveBeenCalledTimes(1);
  flushSync(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
  expect(get(".question-fix")).toBeNull();
  mount(<RichText key="replacement" questionId="q" field="stem" text={fixed.fixed} />);
  task.resolve(json(fixed));
  await vi.waitFor(() => expect(get(btn)?.textContent).toBe("撤销"));
});
it("同题不重复提交，换题可纠错，旧结果不串题", async () => {
  const task = pendingResponse();
  request.mockReturnValueOnce(task.promise).mockResolvedValueOnce(json({ changed: false }));
  const show = (id: string) => mount(<RichText questionId={id} field="stem" text={id} />);
  show("q");
  select();
  click(btn);
  flushSync(() => document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
  expect(get(".question-fix")).toBeNull();
  select();
  expect(get(btn)).toBeNull();
  show("next");
  select();
  click(btn);
  await vi.waitFor(() => expect(get(".question-fix")?.textContent).toContain("没找到"));
  task.resolve(json(fixed));
  await new Promise((resolve) => setTimeout(resolve, 25));
  expect(get(".question-fix").textContent).toContain("没找到");
});
it.each(["错题", "练习"])("%s纠错直接显示新正文和撤销，不为本地结果重取整套草稿", async (mode) => {
  const redo = mode === "错题";
  request
    .mockResolvedValueOnce(
      json(
        redo
          ? [{ ...q, id: "m", due: 1 }]
          : { id: "p", title: "合成", status: "doing", mode: "quick", questions: [q], draft: null },
      ),
    )
    .mockResolvedValueOnce(json(fixed))
    .mockReturnValue(new Promise(() => {}));
  mount(redo ? <MistakesPage /> : <PracticePage id="p" />);
  if (redo) {
    await vi.waitFor(() => expect(get(".redo-list button")).toBeTruthy());
    click(".redo-list button");
  }
  await vi.waitFor(() => expect(get(".paper-surface")).toBeTruthy());
  const surface = get(".paper-surface");
  select();
  click(btn);
  await vi.waitFor(() => expect(get(".paper-print .stem")?.textContent).toContain(fixed.fixed));
  expect(get(btn).textContent).toBe("撤销");
  expect(get(".paper-surface")).toBe(surface);
  request.mockResolvedValueOnce(json({ ok: true }));
  click(btn);
  await vi.waitFor(() => expect(get(".paper-print .stem")?.textContent).toContain(q.stem));
  expect(get(".question-fix").textContent).toBe("已撤销");
  expect(
    request.mock.calls.map(([url]) => url).filter((url) => url === "/api/practice/p"),
  ).toHaveLength(redo ? 0 : 1);
});
it("提交未收到 202 也有时限，恢复退出", async () => {
  const job = {
    ...q,
    id: "post",
    questionId: null,
    widgetId: "post",
    sessionId: "s",
    kind: "choice",
    choice: ["A"],
    options: [{ key: "A", text: "甲" }],
    revision: 0,
    ink: { width: 1400, height: 2400, strokes: [], redStrokes: [] },
  };
  request.mockResolvedValueOnce(json(job)).mockReturnValue(new Promise(() => {}));
  mount(<IpadSessionPaper>{null}</IpadSessionPaper>);
  await vi.waitFor(() => expect(get(".paper-surface")).toBeTruthy());
  vi.useFakeTimers();
  click(".paper-actions button:last-child");
  await vi.advanceTimersByTimeAsync(16_000);
  vi.useRealTimers();
  await vi.waitFor(() => expect(get('[aria-label="退出"]').disabled).toBe(false));
  expect(request.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
  request.mockResolvedValueOnce(json({ job: null, drafts: [] }));
  click(".paper-actions button:last-child");
  await vi.waitFor(() => expect(get(".paper-surface")).toBeNull());
  expect(
    request.mock.calls.filter(([, init]) => init?.method === "POST").map(([url]) => url),
  ).toEqual(["/api/paper/post/submit", "/api/paper/trace"]);
});
function write() {
  const surface = get(".paper-surface");
  flushSync(() => {
    for (const type of ["pointerdown", "pointerup"])
      surface.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          pointerId: 3,
          pointerType: "pen",
          button: 0,
          buttons: type === "pointerdown" ? 1 : 0,
          clientX: 350,
          clientY: 400,
        }),
      );
  });
}
it("练习退出遇上挂起的自动保存，超时解锁后能重试最新草稿", async () => {
  request
    .mockResolvedValueOnce(
      json({ id: "p", title: "合成", status: "doing", mode: "quick", questions: [q], draft: null }),
    )
    .mockReturnValueOnce(new Promise(() => {}))
    .mockResolvedValue(json({ revision: 1 }));
  mount(<PracticePage id="p" />);
  await vi.waitFor(() => expect(get(".paper-surface")).toBeTruthy());
  vi.useFakeTimers();
  write();
  await vi.advanceTimersByTimeAsync(1550);
  write();
  const exit = '[aria-label="退出"]';
  click(exit);
  expect(get(exit).disabled).toBe(true);
  await vi.advanceTimersByTimeAsync(15001);
  vi.useRealTimers();
  await vi.waitFor(() => expect(get(exit).disabled).toBe(false));
  expect(request.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
  expect(document.body.textContent).toContain("超时");
  click(exit);
  await vi.waitFor(() => expect(request.mock.calls.length).toBe(3));
  expect(JSON.parse(String(request.mock.calls[2]?.[1]?.body)).draft.ink.q).toHaveLength(2);
});
it("错题连续落笔合并写入，隐藏和离开前保存最新墨迹", async () => {
  request.mockResolvedValueOnce(json([{ ...q, id: "m", due: 1 }]));
  mount(<MistakesPage />);
  await vi.waitFor(() => expect(get(".redo-list button")).toBeTruthy());
  click(".redo-list button");
  const key = "vesper-redo-m";
  const read = () => JSON.parse(localStorage.getItem(key) ?? "null")?.ink;
  write();
  write();
  expect(read()).toBeUndefined();
  window.dispatchEvent(new Event("pagehide"));
  expect(read()).toHaveLength(2);
  write();
  click('[aria-label="退出"]');
  expect(read()).toHaveLength(3);
});
it("纠错接口一直挂起也能在 130 秒后再选", async () => {
  request.mockReturnValue(new Promise(() => {}));
  mount(<RichText questionId="q" field="stem" text={q.stem} />);
  vi.useFakeTimers();
  select();
  click(btn);
  await vi.advanceTimersByTimeAsync(130001);
  vi.useRealTimers();
  await vi.waitFor(() => expect(get(".question-fix")?.textContent).toContain("超时"));
  expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  select();
  expect(get(btn).textContent).toBe("纠错");
});

it("会话保存卡住后下一笔能带上旧墨迹，上传和退出超时也释放按钮", async () => {
  const job = {
    ...q,
    id: "ink",
    widgetId: "ink",
    sessionId: "s",
    questionId: null,
    kind: "write",
    choice: [],
    revision: 0,
    ink: { width: 1400, height: 2400, strokes: [], redStrokes: [] },
  };
  request
    .mockResolvedValueOnce(json(job))
    .mockReturnValueOnce(new Promise(() => {}))
    .mockResolvedValueOnce(json({ revision: 1 }))
    .mockReturnValue(new Promise(() => {}));
  mount(<IpadSessionPaper>{null}</IpadSessionPaper>);
  await vi.waitFor(() => expect(get(".paper-surface")).toBeTruthy());
  const exit = '[aria-label="退出"]';
  vi.useFakeTimers();
  write();
  await vi.advanceTimersByTimeAsync(15001);
  expect(request.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
  write();
  await vi.advanceTimersByTimeAsync(350);
  expect(JSON.parse(String(request.mock.calls[2]?.[1]?.body)).strokes).toHaveLength(2);
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb) =>
    cb(new Blob(["ink"], { type: "image/png" })),
  );
  vi.stubGlobal("createImageBitmap", async () => ({ width: 100, height: 100, close: vi.fn() }));
  click(".paper-actions button:last-child");
  await vi.advanceTimersByTimeAsync(60001);
  vi.useRealTimers();
  await vi.waitFor(() => expect(get(exit).disabled).toBe(false));
  expect(request.mock.calls[3]?.[0]).toBe("/api/files");
  expect(request.mock.calls[3]?.[1]?.signal?.aborted).toBe(true);
  expect(document.body.textContent).toContain("上传超时");
  vi.useFakeTimers();
  click(exit);
  await vi.advanceTimersByTimeAsync(15001);
  vi.useRealTimers();
  await vi.waitFor(() => expect(get(exit).disabled).toBe(false));
  expect(request.mock.calls[4]?.[1]?.method).toBe("DELETE");
  expect(request.mock.calls[4]?.[1]?.signal?.aborted).toBe(true);
  expect(document.body.textContent).toContain("退出超时");
  request.mockResolvedValueOnce(json({ job: null, drafts: [] }));
  click(exit);
  await vi.waitFor(() => expect(get(".paper-surface")).toBeNull());
});

it("错题落笔马上切题，新卡片第一次读取题号状态就已保存", async () => {
  request.mockResolvedValueOnce(
    json([
      { ...q, id: "m", due: 1 },
      { ...q, id: "n", due: 2 },
    ]),
  );
  mount(<MistakesPage />);
  await vi.waitFor(() => expect(get(".redo-list button")).toBeTruthy());
  click(".redo-list button");
  write();
  click('[aria-label="下一题"]');
  click(".paper-nav button[aria-expanded]");
  expect(get('[aria-label="第 1 题，已作答"]')).toBeTruthy();
});
it("错题评完归档后仍留在今天的队列里，不提前算做完", async () => {
  const list = ["a", "b", "c"].map((id) => ({ ...q, id, questionId: id, stem: id, due: 1 }));
  request.mockResolvedValueOnce(json(list)).mockReturnValue(new Promise(() => {}));
  mount(<MistakesPage />);
  await vi.waitFor(() => expect(get(".redo-list button")).toBeTruthy());
  expect(get(".prog").textContent).toBe("0/ 3 今天到期");
  const rest = list.slice(1).map((m) => ({ ...m, stem: `${m.id} 新题面` }));
  queryClient.setQueryData(["mistakes", "open"], rest);
  await vi.waitFor(() => expect(get(".redo-list").textContent).toContain("b 新题面"));
  expect(get(".prog").textContent).toBe("0/ 3 今天到期");
  expect(document.querySelectorAll(".redo-list button")).toHaveLength(3);
});
