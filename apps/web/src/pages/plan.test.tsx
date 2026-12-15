import type { WeekPlan, WeekTask } from "@vesper/agent";
import { briefTask } from "@vesper/core";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { MonthGrid, planDays, planSearch, WeekTable, weekTheme } from "./plan.tsx";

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
it("每日任务七个独立勾选，没定日期、复盘、其他列按需显示", () => {
  const html = renderToStaticMarkup(<WeekTable weeks={[week]} {...props} />);
  expect(html.match(/完成 每日 150 词/g)).toHaveLength(7);
  expect(html.match(/checked=""/g)).toHaveLength(1);
  expect(html).toContain("整理错题");
  expect(html).not.toContain('scope="col">其他');
  expect(html.match(/<textarea/g)).toHaveLength(3);
  const extra = {
    ...week,
    tasks: [...week.tasks, { ...task, line: 4, date: end, subject: "其他", text: "周日小测" }],
  };
  const sunday = renderToStaticMarkup(<WeekTable weeks={[extra]} {...props} />);
  expect(sunday).toContain('scope="col">其他');
  expect(sunday).toContain('colSpan="2"');
  expect(sunday.match(/>周日小测</g)).toHaveLength(1);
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
