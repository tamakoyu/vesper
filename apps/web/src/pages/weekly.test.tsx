import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { TodaySummary, weeklyReview } from "@vesper/agent";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { Confidence } from "./practice.tsx";
import { ReportBody, Words } from "./review.tsx";
import { minimumTasks } from "./today.tsx";
import {
  type Effort,
  EffortSubject,
  elapsed,
  Target,
  TimeEditor,
  TodayEffort,
  type useEffort,
} from "./today-effort.tsx";

const device = vi.hoisted(() => ({ ipad: false }));
vi.mock("../api.ts", () => ({
  get isLanClient() {
    return device.ipad;
  },
  socket: { on: vi.fn(), onConnection: vi.fn() },
}));
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  useNavigate: () => vi.fn(),
}));
vi.mock("../settings-dialog.tsx", () => ({ openSettings: vi.fn() }));
afterEach(() => {
  device.ipad = false;
});

it("走表用服务端起点和两次本地时刻，休眠一小时后直接跳到当前秒数", () => {
  expect(elapsed(10000, 71000, 900, 1900)).toBe("00:01:02");
  expect(elapsed(10000, 71000, 900, 3601900)).toBe("01:01:02");
  expect(elapsed(10000, 9900, 900, 900)).toBe("00:00:00");
});

it("各科独立显示分钟与两段进度，超目标按总时长等比缩放，零目标仍可编辑", () => {
  const mathItem = { name: "数学", minutes: 60, verified: 36 * 60, unverified: 12 * 60 };
  const english = { name: "英语", minutes: 0, verified: 0, unverified: 0 };
  const data: Effort = {
    date: "2026-12-15",
    minimum: false,
    keys: [],
    serverTime: 0,
    items: [mathItem, english],
    running: null,
    pending: [],
  };
  const render = (item: Effort["items"][number]) =>
    renderToStaticMarkup(
      <EffortSubject data={data} item={item} received={0} timer={vi.fn()} busy="" />,
    );
  const math = render(mathItem);
  expect(math).toContain('class="effort-minutes">36</span>');
  expect(math).toContain("数学目标 60 分钟");
  expect(math).toContain("另有 12 分钟待确认");
  expect(math).toContain('width:60%"></i><i style="width:20%');
  expect(math).not.toMatch(/class="task|class="mini/);
  expect(render(english)).toContain("英语目标 0 分钟");
  expect(render(english)).not.toMatch(/NaN|Infinity|另有/);
  english.unverified = 15;
  expect(render(english)).toContain("另有 &lt;1 分钟待确认");
  mathItem.minutes = 0;
  expect(render(mathItem)).toContain('width:75%"></i><i style="width:25%');
  expect(render(mathItem)).toContain("数学目标 0 分钟");
  const form = renderToStaticMarkup(<TimeEditor data={data} done={vi.fn()} />);
  expect(form.match(/aria-label="[^"]+"/g)).toEqual([
    'aria-label="第 1 项名字"',
    'aria-label="第 1 项分钟数"',
    'aria-label="删除第 1 项"',
    'aria-label="第 2 项名字"',
    'aria-label="第 2 项分钟数"',
    'aria-label="删除第 2 项"',
  ]);
  expect(form).not.toMatch(/tabindex|placeholder/i);
  device.ipad = true;
  mathItem.minutes = 90;
  expect(render(mathItem)).toContain("/ 90 分钟");
  expect(render(mathItem)).not.toContain("effort-target");
});

it("八项按设置顺序展示，调整在起步前，iPad 仍然可以计时", () => {
  const names = ["专业课", "英语", "阅读", "408", "政治", "数学", "听力", "一二三四五六七八"];
  const data: Effort = {
    date: "2026-12-20",
    minimum: false,
    keys: [],
    serverTime: 0,
    running: null,
    pending: [],
    items: names.map((name) => ({ name, minutes: 600, verified: 7200, unverified: 720 })),
  };
  const html = () =>
    renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <TodayEffort
          query={
            { data, dataUpdatedAt: 0, isPending: false, error: null } as ReturnType<
              typeof useEffort
            >
          }
        />
      </QueryClientProvider>,
    );
  const desktop = html();
  expect(
    [...desktop.matchAll(/class="effort-subject" aria-label="([^"]+)"/g)].map((m) => m[1]),
  ).toEqual(names);
  expect(desktop).toContain("编辑");
  expect(desktop.indexOf("编辑")).toBeLessThan(desktop.indexOf("热身一题"));
  expect(desktop.match(/class="btn txt sm n effort-target"/g)).toHaveLength(8);
  expect(desktop).not.toMatch(/添加一项|删除第|<input/);
  device.ipad = true;
  const ipad = html();
  expect(ipad).not.toMatch(/编辑|effort-target|<input/);
  expect(ipad.match(/开始专注/g)).toHaveLength(8);
});

it("保底只取单词、三道到期错题、首项数学，保留原任务行号和勾选", () => {
  const t = {
    plan: {
      subjects: [
        { subject: "数学", tasks: [{ text: "矩阵", line: 3, done: true }, { text: "极限" }] },
        { subject: "英语", tasks: [{ text: "阅读" }, { text: "每日 150 词", key: "词" }] },
      ],
    },
  } as TodaySummary;
  const tasks = minimumTasks(t, ["@到期错题"]);
  expect(tasks).toMatchObject([
    { text: "每日 150 词", key: "词" },
    { text: "重做 3 道到期错题", done: true },
    { text: "矩阵", line: 3, done: true },
  ]);
  expect(t.plan.subjects?.[0]?.tasks).toHaveLength(2);
});

it("把握是可空的同名单选，未选没有默认值", () => {
  const view = (v?: boolean) => renderToStaticMarkup(<Confidence value={v} onChange={vi.fn()} />);
  expect(view().match(/type="radio"/g)).toHaveLength(2);
  expect(view().match(/name="confidence"/g)).toHaveLength(2);
  expect(view()).not.toMatch(/checked|required/);
  expect(view(false)).toContain('checked=""/>不确定');
  expect(view(true)).toContain('checked=""/>有把握');
});

it("单词一页列完，最后一项是提交，判后显示释义和改判，模型失败能自判", () => {
  const words = Array.from({ length: 20 }, (_, i) => ({ word: `word${i}`, meaning: "" }));
  const common = { week: "2030-12-16", show: vi.fn(), done: vi.fn() };
  const draft = renderToStaticMarkup(<Words {...common} quiz={{ words, graded: false }} />);
  expect(draft.match(/<input/g)).toHaveLength(20);
  expect(draft.match(/enterKeyHint="next"/g)).toHaveLength(19);
  expect(draft.match(/enterKeyHint="done"/g)).toHaveLength(1);
  const marked = renderToStaticMarkup(
    <Words
      {...common}
      quiz={{
        graded: true,
        words: [
          { word: "pear", meaning: "", correct: false, definition: "梨" },
          { word: "orange", meaning: "橙", correct: true, definition: "橙子" },
        ],
      }}
    />,
  );
  expect(marked).toContain("梨");
  expect(marked).toContain("✗ 错");
  expect(marked).toContain("橙子");
  expect(marked).toContain('aria-label="orange 错"');
  expect(marked).toContain("看本周回顾");
  const manual = renderToStaticMarkup(
    <Words {...common} quiz={{ graded: false, words: [{ word: "orange", meaning: "橙" }] }} />,
  );
  expect(manual).toContain("保存");
  expect(manual.match(/aria-pressed="false"/g)).toHaveLength(2);
});

it("复盘省去空项，按状态排列，iPad 只读目标、没有写入入口", () => {
  const r = {
    weekStart: "2030-12-16",
    words: { correct: 0, total: 0 },
    quiz: { subjects: { 数学: { correct: 3, total: 4 } }, overconfident: [] },
    points: [
      { status: "solid", name: "矩阵" },
      { status: "weak", name: "行列式" },
    ],
    effort: { 数学: { verified: 0, unverified: 0, target: 540 } },
    applied: [],
    appliedAt: null,
    adjustments: [{ id: "a", text: "补弱", reason: "原因" }],
  } as unknown as ReturnType<typeof weeklyReview>;
  const html = () => renderToStaticMarkup(<ReportBody review={r} words={vi.fn()} />);
  const target = () => renderToStaticMarkup(<Target subject="数学" target={90} />);
  expect(html()).not.toMatch(/暂无|英语|单词|待确认|以为会，其实错了|还没练|540/);
  expect(html().indexOf("还不会")).toBeLessThan(html().indexOf("掌握了"));
  expect(html()).toContain("写进下周计划");
  expect(target()).toContain("<button");

  r.appliedAt = 1234;
  r.applied = ["a"];
  expect(html()).toContain("已写进下周计划");
  expect(html()).toContain('checked=""');
  device.ipad = true;
  expect(html()).not.toMatch(/写进下周计划|checkbox/);
  expect(html()).toContain("补弱");
  expect(target()).toContain("90");
  expect(target()).not.toMatch(/input|button/);
});
