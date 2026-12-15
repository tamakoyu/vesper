import type { WeekPlan, WeekTask } from "@vesper/agent";
import { briefTask } from "@vesper/core";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { MonthGrid, planDays, planSearch, WeekTable, weekTheme } from "./plan.tsx";

vi.mock("react", async (original) => {
  const react = await original<typeof React>();
  return {
    ...react,
    useState: vi.fn(react.useState),
    useEffect: vi.fn(react.useEffect),
    useRef: vi.fn(react.useRef),
  };
});
afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});
vi.mock("../api.ts", () => ({ api: vi.fn() }));
vi.mock("../data.ts", () => ({ toggleDaily: vi.fn() }));
vi.mock("../queries.ts", () => ({ queryClient: {} }));
const start = "2030-12-16";
const end = "2030-12-22";
const days = planDays("week", start);
const task: WeekTask = {
  line: 1,
  raw: "- [ ] 12/16 行列式",
  date: start,
  group: "数学",
  subject: "数学",
  text: "行列式",
  daily: false,
  done: false,
};
const week: WeekPlan = {
  path: "计划/2030-12/周计划.md",
  title: "周计划",
  start,
  end,
  version: "1",
  groups: [],
  reflection: null,
  tasks: [
    task,
    { ...task, line: 2, date: null, daily: true, subject: "英语", text: "每日 150 词" },
    { ...task, line: 3, date: null, text: "整理错题" },
  ],
  rest: ["数学", "408"].map((subject) => ({ date: end, subject })),
};
const done = new Set([`${start}|英语|每日 150 词`]);
const props = { days, done, edit: vi.fn(), toggle: vi.fn() };
it("周一到周日，月历含首尾完整周，跨年和闰日不受时区影响", () => {
  expect(days).toHaveLength(7);
  expect(days.at(-1)).toBe(end);
  const month = planDays("month", "2031-01-15");
  expect(month[0]).toBe("2030-12-30");
  expect(month.at(-1)).toBe("2031-02-02");
  expect(planDays("month", "2032-02-01")).toContain("2032-02-29");
  expect(planSearch({ date: start, view: "month" })).toEqual({ date: start, view: "month" });
  expect(planSearch({ date: "2030-02-30", view: "x" }).view).toBe("week");
  expect(planSearch({ date: "2030-02-30" }).date).not.toBe("2030-02-30");
});
it("按天列出任务，科目在右，七次每日任务独立勾选，没定日期和复盘在最后", () => {
  const html = renderToStaticMarkup(
    <WeekTable
      weeks={[week]}
      {...props}
      weekFooter={<a href="/review/2030-12-16">看这周的复盘</a>}
    />,
  );
  expect(html).not.toContain("<table");
  expect(html.match(/data-date=/g)).toHaveLength(7);
  expect(html.match(/完成 每日 150 词/g)).toHaveLength(7);
  expect(html.match(/checked=""/g)).toHaveLength(1);
  expect(html).toContain('aria-label="12/16 完成 每日 150 词" checked=""');
  expect(html).toContain("12/16 周一，完成 1 项，共 2 项");
  expect(html.match(/完成 0 项，共 1 项/g)).toHaveLength(6);
  expect(html.match(/＋ 添加/g)).toHaveLength(8);
  expect(html).not.toContain(">每天<");
  expect(html).toContain("整理错题");
  expect(html).toContain('class="plan-subject">数学');
  expect(html).not.toContain('class="plan-subject">其他');
  expect(html.match(/<textarea/g)).toHaveLength(3);
  expect(html.match(/class="plan-dash"/g)).toHaveLength(3);
  expect(html).not.toContain("placeholder");
  expect(html).toMatch(
    /周日[\s\S]*没定日期[\s\S]*整理错题[\s\S]*本周复盘[\s\S]*看这周的复盘[\s\S]*完成了什么/,
  );
  const extra = {
    ...week,
    tasks: [...week.tasks, { ...task, line: 4, date: end, subject: "其他", text: "周日小测" }],
  };
  const sunday = renderToStaticMarkup(<WeekTable weeks={[extra]} {...props} />);
  expect(sunday).toContain('class="plan-subject">其他');
  expect(sunday.match(/>周日小测</g)).toHaveLength(1);
  expect(sunday.split(`data-date="${end}"`)[1]).toMatch(/>周日小测<.*>每日 150 词</);
});

it("空日、全完成、部分完成的圈不同，只有末尾括号变淡，复盘保留多行", () => {
  const w = {
    ...week,
    tasks: [
      { ...task, done: true, text: "行列式（3）（视频 41min）" },
      { ...task, date: end, line: 2, done: true },
      { ...task, date: end, line: 3, subject: "政治", text: "复习 (20 分钟)" },
    ],
    reflection: { done: "第一行\n第二行", stuck: "", next: "" },
  };
  const html = renderToStaticMarkup(<WeekTable weeks={[w]} {...props} />);
  const progress = html.split("<section")[0] ?? "";
  expect(progress.match(/width="22"/g)).toHaveLength(7);
  expect(progress).toContain("完成 1 项，共 1 项");
  expect(progress.match(/<path/g)).toHaveLength(1);
  expect(progress.match(/完成 0 项，共 0 项/g)).toHaveLength(5);
  expect(progress.match(/stroke="var\(--signal-fill\)"/g)).toHaveLength(1);
  expect(html.match(/>休息</g)).toHaveLength(5);
  expect(html).toContain('行列式（3）<span class="faint">（视频 41min）</span>');
  expect(html).toContain('复习 <span class="faint">(20 分钟)</span>');
  expect(html).toContain('class="plan-subject">政治');
  expect(html).toContain("第一行\n第二行");
  expect(html.match(/class="plan-dash"/g)).toHaveLength(2);
});

it("截断周的每日任务只出现在对应文件的日期，复盘入口只放一次", () => {
  const weeks = [
    { ...week, end: "2030-12-18" },
    { ...week, path: "第二份.md", start: "2030-12-19", tasks: [] },
  ];
  const html = renderToStaticMarkup(<WeekTable weeks={weeks} {...props} weekFooter="复盘入口" />);
  expect(html.match(/完成 每日 150 词/g)).toHaveLength(3);
  expect(html.match(/>休息</g)).toHaveLength(4);
  // 第二份没有不定日期的任务，不显示这一段
  expect(html.match(/>没定日期</g)).toHaveLength(1);
  expect(html.match(/<textarea/g)).toHaveLength(6);
  expect(html.match(/复盘入口/g)).toHaveLength(1);
});

it("月历只统计有计划的日期，含每日任务和逐日完成数，不算没定日期", () => {
  const dates = planDays("month", start);
  const html = renderToStaticMarkup(
    <MonthGrid date={start} weeks={[week]} days={dates} done={done} open={vi.fn()} />,
  );
  expect(html.match(/<button/g)).toHaveLength(dates.length);
  expect(html).toContain(">1/2<");
  expect(html.match(/>0\/1</g)).toHaveLength(6);
  expect(html).not.toContain("整理错题");
});

it("月历同科任务各占一行，最多三行，省略的任务也计入完成数", () => {
  const tasks = [
    { ...task, text: "第一章 行列式（视频 41min）", done: true },
    { ...task, line: 2, text: "矩阵" },
    { ...task, line: 3, text: "向量" },
    { ...task, line: 4, text: "第四项", done: true },
    { ...task, line: 5, text: "第五项" },
  ];
  const html = renderToStaticMarkup(
    <MonthGrid date={start} weeks={[{ ...week, tasks }]} days={days} done={done} open={vi.fn()} />,
  );
  expect(html.match(/class="plan-brief"/g)).toHaveLength(3);
  expect(html).toContain('data-done="true">行列式<');
  expect(html).toContain(">矩阵<");
  expect(html).toContain(">向量<");
  expect(html).not.toContain("第四项");
  expect(html).toContain("还有 2 项");
  expect(html).toContain(">2/5<");
});

it("月视图的文字只留重点，周标题不重复日期", () => {
  for (const [text, brief] of [
    ["第一章 行列式（3）（视频 39min）", "行列式（3）"],
    [
      "第二章-第一节 矩阵的概念及其运算（2）（3）（视频 22＋41min）",
      "矩阵的概念及其运算（2）（3）",
    ],
    ["第二章 矩阵-习题（T2.1–2.7）", "矩阵-习题（T2.1–2.7）"],
    ["《线代知识前探》第一章复习（先闭卷写框架再翻书）", "第一章复习（先闭卷写框架再翻书）"],
    ["数据结构 第 2 章 线性表：顺序表课后题", "线性表：顺序表课后题"],
    ["每日 150 词（墨墨背单词，周日也背）", "150 词"],
    ["周日小测：线代行列式＋单词 20 个", "周日小测"],
    ["（视频 1min）", "（视频 1min）"],
  ] as const)
    expect(briefTask(text)).toBe(brief);
  expect(weekTheme("📅 2030-12 第 3 周（12/16–12/22）｜行列式 · 矩阵运算")).toBe(
    "行列式 · 矩阵运算",
  );
  expect(weekTheme("📅 2031-01 第 1 周（1/6–1/12）")).toBe("");
});

// 和 weekly-input.test.tsx 一样，在 Node 里直接触发控件事件，保留每次重绘之间的状态。
function interactiveWeek() {
  let cursor = 0;
  const state: unknown[] = [];
  const edit = vi.fn().mockResolvedValue(undefined);
  const toggle = vi.fn();
  const w = { ...week };
  vi.mocked(React.useState).mockImplementation((initial?: unknown) => {
    const index = cursor++;
    if (index === state.length) state.push(typeof initial === "function" ? initial() : initial);
    return [
      state[index],
      (next: unknown) => {
        state[index] = typeof next === "function" ? next(state[index]) : next;
      },
    ];
  });
  const input = { focus: vi.fn() };
  vi.mocked(React.useRef).mockImplementation((initial) => ({ current: initial ?? input }));
  vi.mocked(React.useEffect).mockImplementation(() => {});
  type Control = {
    children?: React.ReactNode;
    className?: string;
    value?: string;
    "aria-label"?: string;
    "data-date"?: string;
    onClick?: () => void;
    onChange?: (event: { target: { value: string } }) => void;
    onKeyDown?: (event: typeof enter) => void;
    onBlur?: (event: typeof blur) => void;
    onDragStart?: (event: typeof drag) => void;
    onDrop?: (event: typeof drag) => void;
  };
  const enter = {
    target: input,
    key: "Enter",
    nativeEvent: { isComposing: false },
    preventDefault: vi.fn(),
  };
  const blur = { currentTarget: { contains: () => false }, relatedTarget: null };
  const drag = { dataTransfer: { setData: vi.fn() }, preventDefault: vi.fn() };
  function control(name: string) {
    cursor = 0;
    const controls: Control[] = [];
    function visit(node: React.ReactNode) {
      React.Children.forEach(node, (child) => {
        if (!React.isValidElement<Control>(child)) return;
        if (typeof child.type === "function") {
          visit((child.type as (props: Control) => React.ReactNode)(child.props));
          return;
        }
        controls.push(child.props);
        visit(child.props.children);
      });
    }
    visit(<WeekTable weeks={[{ ...w }]} days={days} done={done} edit={edit} toggle={toggle} />);
    const found = controls.find(
      (c) => c.children === name || [c.className, c["aria-label"], c["data-date"]].includes(name),
    );
    if (!found) throw new Error(`未找到控件 ${name}`);
    return found;
  }
  return { w, edit, toggle, control, enter, blur, drag };
}

it("外部改期后保留输入，失焦不重试，主动回车带新版本和原行重试", async () => {
  const { w, edit, control, enter, blur } = interactiveWeek();
  control("plan-text").onClick?.();
  control("任务文字").onChange?.({ target: { value: "未提交原稿" } });
  const editor = control("编辑任务");
  editor.onKeyDown?.(enter);
  editor.onBlur?.(blur);
  w.tasks = [{ ...task, line: 7, date: end, raw: "- [ ] 12/22 外部改写", text: "外部改写" }];
  w.version = "2";
  await Promise.resolve();
  expect(control("任务文字").value).toBe("未提交原稿");
  control("编辑任务").onBlur?.(blur);
  expect(edit).toHaveBeenCalledTimes(1);
  expect(edit.mock.calls[0]?.[2]).toBe("1");
  control("编辑任务").onKeyDown?.(enter);
  expect(edit).toHaveBeenCalledTimes(2);
  expect(edit.mock.calls[1]?.[1]).toMatchObject({
    op: "update",
    line: task.line,
    raw: task.raw,
    text: "未提交原稿",
  });
  expect(edit.mock.calls[1]?.[2]).toBe("2");
  await Promise.resolve();
  expect(control("任务文字").value).toBe("未提交原稿");
});

it("同日拖放不写入，跨日只改日期，每日勾选传对应日期", () => {
  const { w, edit, toggle, control, drag } = interactiveWeek();
  control("plan-text").onDragStart?.(drag);
  control(start).onDrop?.(drag);
  expect(edit).not.toHaveBeenCalled();
  control("plan-text").onDragStart?.(drag);
  control(end).onDrop?.(drag);
  expect(edit).toHaveBeenCalledExactlyOnceWith(w, {
    op: "update",
    line: task.line,
    raw: task.raw,
    date: end,
  });
  control("12/22 完成 每日 150 词").onChange?.({ target: { value: "on" } });
  expect(toggle).toHaveBeenCalledExactlyOnceWith(week.tasks[1], end);
});

it("连续添加沿用科目和新版本，输入法确认不提交，失败留下第二条原稿", async () => {
  const { w, edit, control, enter, blur } = interactiveWeek();
  control("添加12/16任务").onClick?.();
  control("任务科目").onChange?.({ target: { value: "408" } });
  control("任务文字").onChange?.({ target: { value: "新任务一" } });
  const editor = control("编辑任务");
  editor.onKeyDown?.({ ...enter, nativeEvent: { isComposing: true } });
  expect(edit).not.toHaveBeenCalled();
  edit.mockResolvedValueOnce({ ...w, version: "2" });
  editor.onKeyDown?.(enter);
  editor.onBlur?.(blur);
  await Promise.resolve();
  expect(edit).toHaveBeenCalledExactlyOnceWith(
    w,
    {
      op: "add",
      date: start,
      text: "新任务一",
      subject: "408",
      daily: false,
    },
    "1",
  );
  expect(control("任务文字").value).toBe("");
  expect(control("任务科目").value).toBe("408");
  control("任务文字").onChange?.({ target: { value: "新任务二" } });
  control("编辑任务").onKeyDown?.(enter);
  await Promise.resolve();
  expect(edit.mock.calls[1]?.[2]).toBe("2");
  expect(control("任务文字").value).toBe("新任务二");
  vi.stubGlobal("requestAnimationFrame", vi.fn());
  control("编辑任务").onKeyDown?.({ ...enter, key: "Escape" });
  expect(control("添加12/16任务")).toBeDefined();
  expect(edit).toHaveBeenCalledTimes(2);
});

it("删除失败不丢输入，保留原行供重试", async () => {
  const { w, edit, control } = interactiveWeek();
  control("plan-text").onClick?.();
  control("任务文字").onChange?.({ target: { value: "修改中" } });
  control("删除").onClick?.();
  await Promise.resolve();
  expect(edit).toHaveBeenCalledExactlyOnceWith(
    w,
    { op: "remove", line: task.line, raw: task.raw },
    w.version,
  );
  expect(control("任务文字").value).toBe("修改中");
});
