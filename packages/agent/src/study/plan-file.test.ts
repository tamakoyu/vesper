import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createWeek, editWeek, listWeeks, restoreWeek, type WeekTask } from "./plan-file.ts";
import { dayPlan } from "./today.ts";

const path = "计划/2030-12/2030-12-第3周-周计划.MD";
const monday = "2030-12-16";
const sunday = "2030-12-22";
const source = `---
tags:
  - 考研
---

# 📅 2030-12 第 3 周（12/16–12/22）｜行列式 · 矩阵运算

> [!abstract] 本周定位
> **阶段**：① 基础奠基 ｜ **周次**：第 3 周 / 共 5 周

## 📋 本周任务

### 📐 数学（周一到周六每天 90 分钟）
- [ ] 12/16 第一章 行列式（2）（视频 41min）
- [x] 12/17 第一章 行列式（3） ✅ 2030-12-17
- [ ] 12/18 🔴 16:00–17:00 直播

### 💻 408（周一到周六每天 60 分钟）
- [ ] 12/17 数据结构 第 1 章 绪论
- [ ] 整理错题

### 🇬🇧 英语（每天 30 分钟）
- [ ] 每日 150 词（墨墨背单词，周日也背）
- [ ] 12/16 限时做阅读 1 篇（18 分钟）

### 🧪 周日小测
- [ ] 12/22 周日小测：线代＋单词
> - [ ] 12/22 引用
\`\`\`dataview
## 本周任务
- [ ] 12/16 代码
TABLE file.name
\`\`\`

## 📅 每日安排

| 日期 | 数学 | 408 | 英语 |
| :--- | :--- | :--- | :--- |
| 周一 12/16 | 第一章 行列式（2） | — | 150 词 ＋ 限时阅读 |
| 周二 12/17 | 行列式 | 绪论 | 150 词 |
| 周日 12/22 | **休息** | **休息** | 150 词（上午小测＋复盘） |

## 🔁 每周反思（周日晚填写）

> [!info] 本周数据
> 计划任务数：____ ｜ 已完成：____

- ✅ 本周完成：
- ⚠️ 卡住 / 待改进：
- 📌 下周调整：

> [!abstract] 相关文档
> - [[计划/2030-12/2030-12-月计划|📅 返回 12 月总览]]`;
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vesper-k7-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
function put(content = source, p = path) {
  const file = join(root, p);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}
function week() {
  const w = listWeeks(root, monday, sunday)[0];
  if (!w) throw new Error("没有周计划");
  return w;
}
function at(i: number) {
  const { line, raw } = week().tasks[i] as WeekTask;
  return { line, raw };
}
it.each(["", "\n", "\r\n"])("改任务和指定表格，其他字节不变，结尾 %j", (ending) => {
  const original =
    "\uFEFF" +
    source.replaceAll("\n", "\r\n").replace("周次", "周次  ").replace("直播\r\n", "直播  \n") +
    ending;
  const file = put(original);
  expect(week()).toMatchObject({
    start: monday,
    end: sunday,
    groups: [{ subject: "数学" }, { subject: "408" }, { subject: "英语" }, { subject: "其他" }],
  });
  expect(week().tasks).toHaveLength(8);
  expect(week().rest).toContainEqual({ date: sunday, subject: "数学" });
  const result = editWeek(
    root,
    path,
    [{ op: "update", ...at(0), text: "  新的\r\n[[甲|乙]]  ", done: true }],
    new Date(2030, 11, 16),
  );
  expect(result.before).toBe(original);
  expect(readFileSync(file)).toEqual(
    Buffer.from(
      original
        .replace(
          "- [ ] 12/16 第一章 行列式（2）（视频 41min）",
          "- [x] 12/16 新的 [[甲|乙]] ✅ 2030-12-16",
        )
        .replace("| 第一章 行列式（2） |", "| 新的 [[甲｜乙]] |"),
    ),
  );
  restoreWeek(root, path, result.after, result.before);
  expect(readFileSync(file)).toEqual(Buffer.from(original));
});
it("同一请求增删、移科、移日、改字和复盘均按原行号操作", () => {
  put();
  const result = editWeek(root, path, [
    { op: "remove", ...at(0) },
    { op: "update", ...at(1), subject: "英语", date: monday },
    { op: "update", ...at(3), subject: "数学", date: sunday },
    { op: "update", ...at(6), text: "阅读" },
    { op: "add", text: "读时政", subject: "政治", date: monday },
    { op: "add", text: "精读", subject: "英语", date: monday },
    { op: "reflect", field: "stuck", text: "看不懂\n\n再看" },
  ]);
  expect(result.after).toContain("### 政治\n- [ ] 12/16 读时政\n\n## 📅 每日安排");
  expect(result.after).toContain(
    "| 周一 12/16 | — | — | 150 词 ＋ 阅读 ＋ 第一章 行列式（3） ＋ 精读 |",
  );
  expect(result.after).toContain("| 周二 12/17 | — | — | 150 词 |");
  expect(result.after).toContain(
    "| 周日 12/22 | 数据结构 第 1 章 绪论 | **休息** | 150 词（上午小测＋复盘） |",
  );
  expect(result.after).toContain("- [x] 12/16 第一章 行列式（3） ✅ 2030-12-17");
  expect(result.after).toContain("- ⚠️ 卡住 / 待改进：\n  - 看不懂\n  - \n  - 再看");
  expect(week().reflection?.stuck).toBe("看不懂\n\n再看");
  expect(week()).toEqual(result.week);
});
it("勾选只改一行，去掉大写 X 和完成日期，不展开原表简写", () => {
  put(source.replace("[x]", "[X]"));
  const { after } = editWeek(root, path, [{ op: "update", ...at(1), done: false }]);
  expect(after).toBe(source.replace("[x]", "[ ]").replace(" ✅ 2030-12-17", ""));
});
it("每日任务只更新已有的行与列，没定日期不影响表", () => {
  put();
  const { after } = editWeek(root, path, [
    { op: "update", ...at(5), text: "每天 100 词(背诵)" },
    { op: "add", text: "听力（10 分）", daily: true, subject: "英语", date: null },
    { op: "add", text: "不定", subject: "英语", date: null },
    { op: "add", text: "讲评", subject: "其他", date: sunday },
    { op: "add", text: "练习", subject: "数学", date: "2030-12-20" },
  ]);
  expect(after.split("## 📅")[1]).toBe(
    source
      .split("## 📅")[1]
      ?.replace("150 词 ＋ 限时阅读", "100 词 ＋ 听力 ＋ 限时做阅读 1 篇（18 分钟）")
      .replace("150 词 |", "100 词 ＋ 听力 |")
      .replace("150 词（上午小测＋复盘）", "100 词 ＋ 听力"),
  );
  expect(week().tasks.filter((t) => t.daily)).toHaveLength(2);
});
it("缺表、旧今日任务和旧反思，改日期补前缀，列表能读回", () => {
  const old =
    "# 周计划（12/16–12/22）\n## 今日任务（12/16 周一）\n### 数学\n- [ ] 习题\n## 每周反思\n### ✅ 本周完成\n\n- 甲\n- 乙\n### ⚠️ 卡住 / 待改进\n- 丙\n### 📌 下周调整\n- 丁\n> [[原样保留]]";
  put(old);
  expect(week().reflection).toEqual({ done: "甲\n乙", stuck: "丙", next: "丁" });
  expect(week().tasks[0]?.date).toBe(monday);
  const { after, week: w } = editWeek(root, path, [
    { op: "update", ...at(0), date: sunday },
    { op: "reflect", field: "next", text: "戊\n己" },
  ]);
  expect(after).toBe(old.replace("习题", "12/22 习题").replace("- 丁", "- 戊\n- 己"));
  expect(w.reflection?.next).toBe("戊\n己");
});
it("缺反思就补齐，单行多行互换不影响其余字段", () => {
  const original = source.split("## 🔁")[0] as string;
  put(original);
  expect(week().reflection).toBeNull();
  editWeek(root, path, [
    { op: "reflect", field: "done", text: "甲\n乙" },
    { op: "reflect", field: "next", text: "明天" },
  ]);
  const { after } = editWeek(root, path, [{ op: "reflect", field: "done", text: "今天" }]);
  expect(after.startsWith(original)).toBe(true);
  expect(week().reflection).toEqual({ done: "今天", stuck: "", next: "明天" });
  expect(after).not.toContain("  - 乙");
});
it("拒绝空文字、非任务行、重复行、过期原文、越界日期、外部改动以及过期撤销，失败不落盘", () => {
  const file = put();
  const first = at(0);
  for (const bad of [
    { ...at(1), raw: first.raw },
    { ...first, line: 0 },
    first,
    { ...at(2), text: " \n " },
    { ...at(3), date: "2030-12-23" },
  ]) {
    expect(() =>
      editWeek(root, path, [
        { op: "remove", ...first },
        { op: "update", ...bad },
      ]),
    ).toThrow();
    expect(readFileSync(file, "utf8")).toBe(source);
  }
  expect(() =>
    editWeek(root, path, [{ op: "remove", ...first }], new Date(), () => put(`${source}!`)),
  ).toThrow(/改过/);
  expect(() => restoreWeek(root, path, source, "")).toThrow(/改过/);
  expect(readFileSync(file, "utf8")).toBe(`${source}!`);
  expect(readdirSync(dirname(file))).toHaveLength(1);
});
it("只允许库内周计划，拒绝符号链接与路径穿越", () => {
  const file = put();
  const p = path.replace("第3周", "链接");
  symlinkSync(file, join(root, p));
  for (const name of [p, `../${path}`, "计划/2030-12/其他.md"])
    expect(() => editWeek(root, name, [{ op: "reflect", field: "done", text: "改" }])).toThrow();
  expect(readFileSync(file, "utf8")).toBe(source);
});
it("新建周次顺延、只复制小节和每日任务，跨月跨年按标题、按交集排序", () => {
  put();
  const full = createWeek(root, "2030-12-30");
  expect(full).toMatchObject({
    path: "计划/2030-12/2030-12-第4周-周计划.md",
    start: "2030-12-30",
    end: "2031-01-05",
  });
  expect(full.tasks.map((t) => t.text)).toEqual(["每日 150 词（墨墨背单词，周日也背）"]);
  expect(full.groups).toEqual(week().groups);
  const { week: w } = editWeek(root, full.path, [
    { op: "add", date: "2031-01-01", subject: "数学", text: "元旦" },
  ]);
  expect(w.tasks[0]?.date).toBe("2031-01-01");
  expect(listWeeks(root, sunday, "2031-01-01").map((w) => w.start)).toEqual([monday, full.start]);
  expect(listWeeks(root, "2031-01-05", "2031-01-05")).toEqual([w]);
  expect(() => createWeek(root, full.start)).toThrow(/已有/);
  expect(() => createWeek(root, "2031-01-01")).toThrow(/周一/);
});
it("截断周从未覆盖的第一天补起，支持单日标题、跨月、空库与新月份", () => {
  put("# 12/30–12/31\n## 本周任务\n### 英语\n- [ ] 每日 单词");
  const w = createWeek(root, "2030-12-30");
  expect(w).toMatchObject({ start: "2031-01-01", end: "2031-01-05" });
  expect(() => createWeek(root, "2030-12-30")).toThrow();
  expect(createWeek(root, "2031-01-06").path).toBe("计划/2031-01/2031-01-第1周-周计划.md");
  put("# 周计划（1/13）", "计划/2031-01/单日周计划.md");
  expect(listWeeks(root, "2031-01-13", "2031-01-13")[0]?.end).toBe("2031-01-13");
});
it("空库创建跨月整周", () => {
  expect(createWeek(root, "2030-09-30")).toMatchObject({
    start: "2030-09-30",
    end: "2030-10-06",
    tasks: [],
  });
});
it("今日页休息科目只显示明确安排在当天的任务", () => {
  put(source.replace("### 💻", "- [ ] 12/22 补题\n- [ ] 每日 背公式\n### 💻"));
  const plan = dayPlan(root, new Date(2030, 11, 22));
  expect(plan.subjects?.[0]).toMatchObject({
    rest: false,
    tasks: [{ kind: "dated", text: "补题" }],
  });
  expect(plan.subjects?.[1]?.rest).toBe(true);
});
it("表中相邻双链、转义竖线、行内代码和列间空白都不改", () => {
  const before = source.replace(
    "第一章 行列式（2） | — | 150 词 ＋ 限时阅读",
    "[[甲|乙]]  | 甲\\|乙 `a|b` |   阅读  ",
  );
  put(before);
  const { after } = editWeek(root, path, [{ op: "update", ...at(6), text: "精读 | 复述" }]);
  expect(after).toBe(
    before
      .replace("限时做阅读 1 篇（18 分钟）", "精读 | 复述")
      .replace("   阅读  ", "   150 词 ＋ 精读 ｜ 复述  "),
  );
});
it("旧小标题、空白行与非反思内容逐字节保留；旧今日任务显式日期也能取消", () => {
  const old =
    "# 周计划（12/16–12/22）\n## 今日任务（12/16 周一）\n### 数学\n- [ ] 12/17 习题\n## 每周反思\n### ✅ 本周完成  \r\n  \n- 一\r\n> [[手记]]\n";
  put(old);
  const { after, week: w } = editWeek(root, path, [
    { op: "update", ...at(0), date: null },
    { op: "reflect", field: "done", text: "二" },
  ]);
  expect(w.tasks[0]).toMatchObject({ date: null, text: "习题", subject: "数学" });
  expect(after).toContain("### ✅ 本周完成  \r\n  \n- 二\r\n> [[手记]]\n");
});
it("补齐跨年截断周时，今日页不把 1 月的新文件当成 12 月整月计划", () => {
  put("# 12/30–12/31\n## 本周任务\n### 英语\n- [ ] 每日 单词");
  const w = createWeek(root, "2030-12-30");
  expect(dayPlan(root, new Date(2031, 0, 1)).path).toBe(w.path);
  expect(dayPlan(root, new Date(2030, 11, 15)).found).toBe(false);
});
it("异常文档会吞掉新增复盘时，整批拒绝，不留下其他已经通过核对的修改", () => {
  const before =
    "# 周计划（12/16–12/22）\n## 本周任务\n### 数学\n- [ ] 12/16 题一\n```dataview\nTABLE file.name";
  const file = put(before);
  expect(() =>
    editWeek(root, path, [
      { op: "remove", ...at(0) },
      { op: "reflect", field: "next", text: "下周" },
    ]),
  ).toThrow(/格式/);
  expect(readFileSync(file, "utf8")).toBe(before);
});
it("两条完全相同的任务按行号区分，只改第二条", () => {
  const before =
    "# 周计划（12/16–12/22）\n## 本周任务\n### 数学\n- [ ] 12/16 习题\n- [ ] 12/16 习题";
  put(before);
  const { after } = editWeek(root, path, [{ op: "update", ...at(1), text: "重做" }]);
  expect(after).toBe(before.replace(/习题$/, "重做"));
});
