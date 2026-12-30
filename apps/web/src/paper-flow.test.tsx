// @vitest-environment jsdom
// @vitest-environment-options {"url":"http://paper.test/"}
import { QueryClientProvider } from "@tanstack/react-query";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MistakesPage } from "./pages/mistakes.tsx";
import { Paper } from "./pages/paper.tsx";
import { PracticePage } from "./pages/practice.tsx";
import { IpadSessionPaper } from "./pages/session-paper.tsx";
import { settingsKey } from "./paper-tools.ts";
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

const choiceItem = {
  ...q,
  id: "m",
  due: 1,
  type: "单选",
  where: "合成卷",
  reps: 1,
  options: ["A", "B", "C"].map((key) => ({ key, text: `选项${key}` })),
  learnerAnswer: "旧作答",
  errorType: "计算",
  diagnosis: "少写一步",
};
const secondItem = { ...choiceItem, id: "n", questionId: "n", stem: "合成第二题" };
const reference = { correctChoices: "B", answer: "(B)", analysis: "题库原解析" };
const content = {
  answer: "分步结论",
  doubt: "需核对条件",
  parts: [{ steps: [{ title: "拆开两边", body: "计算过程", note: "符号不同" }] }],
};
const ready = { status: "ready", content };
const starts = () =>
  request.mock.calls.filter(
    ([url, init]) => String(url).endsWith("/solution") && init?.method === "POST",
  );
const checks = () => request.mock.calls.filter(([url]) => String(url).endsWith("/check"));
const rates = '[aria-label="这次掌握得怎么样"]';
const panel = "dialog .redo-result";
const submitButton = ".paper-actions button:last-child";
const peekButton = ".paper-actions button:first-child";
const pickA = ".paper-letters button:first-child";
const showResult = async () => vi.waitFor(() => expect(get("#redo-result-title")).toBeTruthy());

function openRedo({
  items = [choiceItem, secondItem] as unknown[],
  ref = reference,
  solution = { status: "none" } as { status: string },
  start = () => json({ status: "running" }),
  result = "wrong" as string | null,
} = {}) {
  queryClient.setQueryData(["mistakes", "open"], items);
  request.mockImplementation(async (url, init) => {
    switch (String(url).split("/").at(-1)) {
      case "solution": {
        if (init?.method !== "POST") return json(solution);
        const response = start();
        if (response.ok) solution = await response.clone().json();
        return response;
      }
      case "check":
        return json({ ...ref, result, feedback: "本次反馈", eventId: "e" });
      case "correct":
        return json({ eventId: "fixed" });
      case "answer":
        return json(ref);
      case "intervals":
        return json([1, 2, 3, 14].map((n) => n * 86400000));
      case "rate":
        return json({ due: Date.now() + 3 * 86400000, before: {}, reviewId: "r" });
      case "undo":
        return json({ ok: true });
      default:
        throw new Error(String(url));
    }
  });
  mount(<MistakesPage />);
  click(".redo-list button");
  return async () => {
    solution = ready;
    await queryClient.invalidateQueries({ queryKey: ["solution"] });
  };
}

it("快速翻题不生成，下一题停满两秒只生成一次，交卷前不显示生成状态", async () => {
  vi.useFakeTimers();
  openRedo();
  await vi.advanceTimersByTimeAsync(1999);
  click('[aria-label="下一题"]');
  await vi.advanceTimersByTimeAsync(1999);
  expect(starts()).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(1);
  await vi.waitFor(() => expect(starts()).toHaveLength(1));
  expect(starts()[0]?.[0]).toBe("/api/questions/n/solution");
  expect(document.body.textContent).not.toMatch(/正在写标准答案|分步结论|题库原解析/);
  click(peekButton);
  await showResult();
  await vi.advanceTimersByTimeAsync(5000);
  expect(starts()).toHaveLength(1);
});
it.each([submitButton, peekButton])(
  "两秒内点 %s 立刻生成，写完自动换成步骤和存疑",
  async (selector) => {
    vi.useFakeTimers();
    const finishSolution = openRedo();
    click(pickA);
    click(selector);
    await vi.waitFor(() => {
      expect(get(".sol-wait")?.textContent).toBe("正在写标准答案");
      expect(starts()).toHaveLength(1);
      expect(queryClient.getQueryData(["solution", "q"])).toEqual({ status: "running" });
    });
    expect(document.body.textContent).not.toContain(reference.analysis);
    await finishSolution();
    await vi.waitFor(() => expect(get(".sol-step-title")?.textContent).toBe("拆开两边"));
    expect(document.body.textContent).toContain("计算过程关键符号不同");
    expect(document.body.textContent).toContain("存疑需核对条件");
    expect(document.body.textContent).not.toMatch(/分步结论|题库原解析|正在写标准答案/);
    await vi.advanceTimersByTimeAsync(3000);
    expect(starts()).toHaveLength(1);
  },
);
it("判分未返回也立刻开始生成，服务端生成失败不重发，交卷后才给原解析和重试", async () => {
  vi.useFakeTimers();
  const check = pendingResponse();
  openRedo({ start: () => json({ status: "failed", error: "模型不可用" }) });
  click(pickA);
  request.mockReturnValueOnce(check.promise);
  click(submitButton);
  await vi.waitFor(() => expect(starts()).toHaveLength(1));
  expect(checks()).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(3000);
  expect(document.body.textContent).not.toMatch(/模型不可用|正在写标准答案|题库原解析|正确选项/);
  check.resolve(json({ ...reference, result: "wrong", feedback: "正确答案：B", eventId: "e" }));
  await vi.waitFor(() => expect(get(".redo-explanation")?.textContent).toContain("模型不可用"));
  expect(get(".redo-explanation .qc-actions button").textContent).toBe("重试");
  expect(get(".redo-original").textContent).toBe(reference.analysis);
  expect(get(".redo-feedback")).toBeNull();
  expect(starts()).toHaveLength(1);
});

it.each(["填空", "解答"])("%s 缓存不泄题，答案只显示一次，题面改过可重写", async (type) => {
  const stale = { ...ready, stale: true };
  queryClient.setQueryData(["solution", "q"], stale);
  openRedo({
    items: [{ ...choiceItem, type, options: null }],
    ref: { ...reference, answer: "题库结论", correctChoices: "" },
    solution: stale,
  });
  expect(document.body.textContent).not.toMatch(
    /分步结论|拆开两边|题库结论|正在写标准答案|需核对条件/,
  );
  click(peekButton);
  await showResult();
  const text = document.body.textContent ?? "";
  expect(text.match(/题库结论|分步结论/g)).toEqual([type === "填空" ? "题库结论" : "分步结论"]);
  expect(text).toContain("拆开两边");
  expect(text).not.toContain(reference.analysis);
  expect(starts()).toHaveLength(0);
  expect(get(".qc-actions button").textContent).toBe("重写答案");
  click(".qc-actions button");
  await vi.waitFor(() => expect(starts()).toHaveLength(1));
  expect(JSON.parse(String(starts()[0]?.[1]?.body))).toEqual({ again: true });
});
it("后台失败不自动重试，交卷后才展示错误与原解析，手动重试成功", async () => {
  vi.useFakeTimers();
  const start = vi
    .fn(() => json(ready))
    .mockImplementationOnce(
      () => new Response(JSON.stringify({ error: "没配模型" }), { status: 400 }),
    );
  openRedo({ start });
  await vi.advanceTimersByTimeAsync(2000);
  await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
  expect(document.body.textContent).not.toMatch(/没配模型|题库原解析/);
  click(peekButton);
  await vi.waitFor(() => expect(document.body.textContent).toContain("没配模型"));
  expect(document.body.textContent).toContain(reference.analysis);
  await vi.advanceTimersByTimeAsync(5000);
  expect(start).toHaveBeenCalledTimes(1);
  expect(get(".qc-actions button").textContent).toBe("重试");
  click(".qc-actions button");
  await vi.waitFor(() => expect(get(".sol-steps")).toBeTruthy());
  expect(start).toHaveBeenCalledTimes(2);
  expect(document.body.textContent).not.toContain(reference.analysis);
});
it.each([{ questionId: null }, { redoVariant: true }, { source: "拍照录入 · 合成书" }])(
  "没有可用题号 %o 只读原解析",
  async (fields) => {
    openRedo({ items: [{ ...choiceItem, ...fields }] });
    click(peekButton);
    await showResult();
    expect(document.body.textContent).toContain(reference.analysis);
    expect(request.mock.calls.some(([url]) => String(url).includes("/solution"))).toBe(false);
  },
);
it.each([
  ["(B)", "B"],
  ["（B）", "B"],
  ["B.", "B"],
  [" b ", "B"],
  ["(A)(C)", "AC"],
  ["B，因为左右导数不等", "B"],
])("选项 %s 只保留有说明的答案", async (answer, correctChoices) => {
  openRedo({
    items: [{ ...choiceItem, redoVariant: true, type: correctChoices === "AC" ? "多选" : "单选" }],
    ref: { ...reference, answer, correctChoices },
  });
  click(peekButton);
  await showResult();
  expect(get(".redo-keys").textContent?.toUpperCase()).toBe(correctChoices);
  expect(get(".redo-explanation").textContent).toBe(
    `解析${answer.includes("因为") ? answer : ""}${reference.analysis}`,
  );
});

it("交卷留在同一张纸，能看见原笔迹和所选，评分不等生成，撤销和进出都不重复判分", async () => {
  const arc = vi.fn();
  vi.mocked(HTMLCanvasElement.prototype.getContext).mockImplementation(
    () =>
      new Proxy(
        {},
        { get: (_, key) => (key === "arc" ? arc : vi.fn()) },
      ) as CanvasRenderingContext2D,
  );
  openRedo();
  const dialog = get("dialog");
  const surface = get(".paper-surface");
  const tools = localStorage.getItem(settingsKey);
  write();
  click(pickA);
  click(submitButton);
  await showResult();
  expect(get("dialog")).toBe(dialog);
  expect(get(".paper-surface")).toBe(surface);
  expect(localStorage.getItem(settingsKey)).toBe(tools);
  expect(
    get(
      ".paper-actions, .paper-palette, .paper-center, .paper-zoom, .paper-dock, .paper-top-right",
    ),
  ).toBeNull();
  expect(document.activeElement).toBe(get("#redo-result-title"));
  expect(get(panel).textContent).toContain("你选A正确选项B上次作答旧作答上次错在计算少写一步");
  expect(get(panel).textContent).toContain("本次反馈");
  await vi.waitFor(() => expect(get(".sol-wait")).toBeTruthy());
  expect(document.querySelectorAll(`${rates} button`)).toHaveLength(4);
  await vi.waitFor(() =>
    expect(get(`${rates} button:nth-child(3) small`)?.textContent).toBe("3 天后"),
  );
  expect(localStorage.getItem("vesper-redo-m")).toBeNull();
  const restored = async () => {
    await vi.waitFor(() => expect(get(`${panel} h2`)?.textContent).toContain("还是错"));
    expect(get(".paper-options [aria-label='已选 A']")).toBeTruthy();
    expect(get(panel).textContent).toContain("你选A");
    await vi.waitFor(() => expect(arc).toHaveBeenCalled());
    arc.mockClear();
  };
  await restored();
  click(`${rates} button:nth-child(3)`);
  await vi.waitFor(() => expect(get(".paper-print")?.textContent).toContain(secondItem.stem));
  expect(get("dialog").contains(document.activeElement)).toBe(true);
  expect(get("dialog .toast").textContent).toContain("3 天后再出这题");
  click("dialog .toast .btn");
  await restored();
  click('[aria-label="下一题"]');
  click('[aria-label="上一题"]');
  await restored();
  click('[aria-label="退出"]');
  click(".redo-list button");
  await restored();
  expect(checks()).toHaveLength(1);
});
it.each(["wrong", null])("面板里纠正或自判，翻回来保留结论和纠正事件 %s", async (result) => {
  openRedo({ result, solution: ready });
  click(pickA);
  click(submitButton);
  await showResult();
  expect(get(`${panel} .redo-result-head button`).textContent).toBe(
    result ? "纠正判分" : "自己判分",
  );
  click(`${panel} .redo-result-head button`);
  click(`${panel} .redo-correction button:first-child`);
  click(`${panel} .redo-correction .pri`);
  await vi.waitFor(() => expect(get(panel).textContent).toContain("已手动判分"));
  click('[aria-label="下一题"]');
  click('[aria-label="上一题"]');
  expect(get(`${panel} h2`).textContent).toContain("做对了");
  expect(get(panel).textContent).toContain("已手动判分");
  expect(get(panel).textContent).not.toContain("本次反馈");
  click(`${rates} button`);
  await vi.waitFor(() => expect(get(".paper-print").textContent).toContain(secondItem.stem));
  const rate = request.mock.calls.find(([url]) => String(url).endsWith("/rate"));
  expect(JSON.parse(String(rate?.[1]?.body)).eventId).toBe("fixed");
  expect(checks()).toHaveLength(1);
  for (const close of document.querySelectorAll<HTMLButtonElement>(".toast .x"))
    flushSync(() => close.click());
});
it("列表从顶部开始和接着做，评过的不再列出，保留原序号，全部评完回列表", async () => {
  openRedo({ solution: ready });
  click('[aria-label="退出"]');
  expect(get(".h2 .pri")?.textContent).toBe("开始");
  expect(get(".redo-list").textContent).toContain("单选　合成卷　第 2 次重做");
  expect(document.body.textContent).not.toContain("重做到期的");
  click(".h2 .pri");
  click(peekButton);
  await showResult();
  click(`${rates} button`);
  await vi.waitFor(() => expect(get(".paper-print").textContent).toContain(secondItem.stem));
  click('[aria-label="退出"]');
  expect(get(".h2 .pri").textContent).toBe("接着做");
  expect(document.querySelectorAll(".redo-list button")).toHaveLength(1);
  expect(get(".redo-list button").textContent).toMatch(/^2合成第二题/);
  click(".h2 .pri");
  click(peekButton);
  await showResult();
  click(`${rates} button`);
  await vi.waitFor(() => expect(document.body.textContent).toContain("今天的错题做完了"));
  expect(checks()).toHaveLength(0);
});

it("会话纸面没传面板时保留原来的工具、选项和交卷区", () => {
  mount(
    <Paper
      session
      question={{ ...choiceItem, questionId: null }}
      title="会话"
      strokes={[]}
      onInk={vi.fn()}
      onExit={vi.fn()}
      choice={{ value: "A", onChange: vi.fn() }}
      actions="交卷"
    />,
  );
  expect(Array.from(get("dialog").children, (child) => child.classList[0])).toEqual([
    "paper-surface",
    "paper-selection",
    "paper-zoom",
    "paper-top",
    "paper-dock",
    "toasts",
  ]);
  expect(get(".paper-palette")).toBeTruthy();
  expect(get(".paper-actions").textContent).toBe("交卷");
  expect(get(".paper-letters button[aria-pressed=true]").textContent).toBe("A");
});
it.each(["pen", "eraser", "lasso"])(
  "面板打开后 %s 工具不能改笔迹或选中移动，可单指拖动、双指缩放",
  async (tool) => {
    localStorage.setItem(settingsKey, JSON.stringify({ tool }));
    const onInk = vi.fn();
    mount(
      <Paper
        question={choiceItem}
        title="错题重做"
        strokes={[[[220, 440, 0.5]]]}
        onInk={onInk}
        onExit={vi.fn()}
        actions="交卷"
        panel={<section>结果</section>}
      />,
    );
    const surface = get(".paper-surface");
    const pointer = (type: string, id: number, x: number, kind = "touch") =>
      flushSync(() =>
        surface.dispatchEvent(
          new PointerEvent(`pointer${type}`, {
            pointerId: id,
            pointerType: kind,
            clientX: x,
            clientY: 400,
            button: 0,
            buttons: type === "up" ? 0 : 1,
            bubbles: true,
          }),
        ),
      );
    pointer("down", 1, 220, "pen");
    expect(get("dialog").hasAttribute("data-pen-active")).toBe(false);
    pointer("move", 1, 320, "pen");
    pointer("up", 1, 320, "pen");
    flushSync(() =>
      get("dialog").dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true })),
    );
    const transform = () => get(".paper-leaf").style.transform;
    const before = transform();
    pointer("down", 2, 200);
    pointer("move", 2, 250);
    await vi.waitFor(() => expect(transform()).not.toBe(before));
    const scale = () => transform().split("scale")[1];
    const initial = scale();
    pointer("down", 3, 400);
    pointer("move", 3, 520);
    await vi.waitFor(() => expect(scale()).not.toBe(initial));
    pointer("up", 3, 520);
    pointer("up", 2, 250);
    expect(onInk).not.toHaveBeenCalled();
    expect(get(".paper-selection:not([hidden])")).toBeNull();
  },
);
