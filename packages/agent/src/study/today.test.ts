import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { dayPlan, stagesFor, toggleTask } from "./today.ts";

const WEEK = `# 合成周计划（3/2–3/8）

## 本周任务

### 数学
- [ ] 3/3 第一章复习：函数的概念与性质
- [ ] 3/2 第一章习题
- [ ] 本周错题当天入本

### 408
- [ ] 第 1 章 绪论
- [ ] 第 2 章 线性表

### 英语
- [ ] 每日 150 词

## 每日安排

| 日期 | 数学 | 408 | 英语 |
| :--- | :--- | :--- | :--- |
| 周二 3/3 | 第一章复习 | 第 2 章 线性表 | 150 词 |
| 周六 3/7 | **休息** | — | 150 词 |
`;

const ONE_DAY = `# 合成周计划（3/9）

## 今日任务（3/9 周一）

### 数学
- [ ] 第二章错题整理
- [x] 第二章节测习题 ✅ 2030-03-09
`;

function vault() {
  const root = mkdtempSync(join(tmpdir(), "vesper-plan-"));
  mkdirSync(join(root, "计划", "2030-03"), { recursive: true });
  writeFileSync(join(root, "计划", "2030-03", "2030-03-第1周-周计划.md"), WEEK);
  writeFileSync(join(root, "计划", "2030-03", "2030-03-第2周-周计划.md"), ONE_DAY);
  return root;
}

describe("今日任务", () => {
  it("带日期的、和每日安排对上的、每日型都挑出来；之前没做的列在后面", () => {
    const p = dayPlan(vault(), new Date(2030, 2, 3, 9));
    expect(p.found).toBe(true);
    expect(p.weekday).toBe("周二");
    const by = Object.fromEntries(
      (p.subjects ?? []).map((s) => [s.subject, s.tasks.map((t) => `${t.kind}:${t.text}`)]),
    );
    expect(by.数学).toEqual(["dated:第一章复习：函数的概念与性质"]);
    expect(by[408]).toEqual(["matched:第 2 章 线性表"]);
    expect(by.英语).toEqual(["daily:每日 150 词"]);
    expect(p.overdue?.map((t) => t.text)).toEqual(["第一章习题"]);
    // 提到考点名的任务能直接做题
    expect(p.subjects?.[0]?.tasks[0]?.practice?.point?.name).toBe("函数的概念与性质");
  });

  it("休息日：表里写休息或 — 的科目不出任务", () => {
    const p = dayPlan(vault(), new Date(2030, 2, 7, 9));
    const rest = (p.subjects ?? []).filter((s) => s.rest).map((s) => s.subject);
    expect(rest.sort()).toEqual(["408", "数学"]);
  });

  it("单日周的「今日任务（3/9）」整节都算那一天", () => {
    const p = dayPlan(vault(), new Date(2030, 2, 9, 9));
    expect(p.subjects?.[0]?.tasks.map((t) => [t.text, t.done])).toEqual([
      ["第二章错题整理", false],
      ["第二章节测习题", true],
    ]);
  });

  it("勾选改文件那一行；文件被改过就不动", () => {
    const root = vault();
    const p = dayPlan(root, new Date(2030, 2, 3, 9));
    const t = p.subjects?.[0]?.tasks[0];
    if (!t?.raw || t.line === undefined || !p.path) throw new Error("没有任务");
    toggleTask(root, p.path, t.line, t.raw, true, new Date(2030, 2, 3, 9));
    const text = readFileSync(join(root, p.path), "utf8");
    expect(text).toContain("- [x] 3/3 第一章复习：函数的概念与性质 ✅ 2030-03-03");
    expect(() =>
      toggleTask(root, p.path as string, t.line as number, t.raw as string, false),
    ).toThrow(/改过/);
    expect(() => toggleTask(root, "../x.md", 0, "", true)).toThrow(/笔记库/);
  });

  it("读取带 UTF-8 BOM 和大写扩展名的周计划，更新后保留 CRLF", () => {
    const root = mkdtempSync(join(tmpdir(), "vesper-win-plan-"));
    try {
      const folder = join(root, "计划", "2030-03");
      const file = join(folder, "第1周-周计划.MD");
      mkdirSync(folder, { recursive: true });
      writeFileSync(file, `\uFEFF${WEEK.replace(/\r?\n/g, "\r\n")}`);
      const date = new Date(2030, 2, 3, 9);
      const plan = dayPlan(root, date);
      const task = plan.subjects?.[0]?.tasks[0];
      if (!plan.path || !task?.raw || task.line === undefined) throw new Error("没有任务");
      toggleTask(root, plan.path, task.line, task.raw, true, date);
      const saved = readFileSync(file, "utf8");
      expect(saved).toMatch(/^\uFEFF# /);
      expect(saved).toContain(" ✅ 2030-03-03\r\n");
      expect(saved.replace(/\r\n/g, "")).not.toContain("\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("备考阶段按考试年份排", () => {
    const s = stagesFor("2030-12-21");
    expect(s[0]).toEqual({ name: "基础奠基", from: "2029-09-01", to: "2029-12-31" });
    expect(s.at(-1)?.to).toBe("2030-12-21");
  });
});
