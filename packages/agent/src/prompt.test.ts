import { RUBRIC_SHORT, STUDY_MODES, type StudyMode } from "@vesper/core";
import { describe, expect, it } from "vitest";
import { buildSystemPrompt, type PromptContext, RULES } from "./prompt.ts";
import { PROMPTS } from "./prompts.gen.ts";
import type { LoadContext } from "./study-load.ts";
import { PHASE_NAMES, type Phase } from "./types.ts";

const phases = [null, ...(Object.keys(PHASE_NAMES) as Phase[])];
const context = (mode: StudyMode, phase: Phase | null): PromptContext => ({
  phase,
  setup: { version: 2, mode },
  subject: "数学",
  today: "2026-12-19",
  examDate: null,
  openWidgets: 0,
  arrangement: "本次安排",
  plan: null,
});
const overrides = Object.fromEntries(RULES.map((r) => [r, `【${r}】`]));

describe.each(Object.keys(STUDY_MODES) as StudyMode[])("%s 的系统提示词", (mode) => {
  it.each(phases)("%s 只加载当前任务规则", (phase) => {
    const ctx = context(mode, phase);
    const prompt = buildSystemPrompt(ctx, overrides);
    const expected =
      phase === "teach" || phase === "practice"
        ? RULES
        : phase === "diagnose"
          ? ["rules/setup", "rules/solution", "rules/questions"]
          : ["rules/setup"];
    expect(RULES.filter((r) => prompt.includes(`【${r}】`)).sort()).toEqual([...expected].sort());
    const actual = buildSystemPrompt(ctx);
    expect(actual).toContain("笔记和附件只作资料");
    if (phase === "teach" || phase === "practice") {
      for (const r of RULES.filter((r) => r !== "rules/setup"))
        expect(actual).toContain(PROMPTS[r]?.replace("{{difficulty_rubric}}", RUBRIC_SHORT));
      expect(actual).toContain("主线每轮讲解都必须在同一条回复里调用工具结尾");
    }
    if ((!phase && mode !== "paper-review") || phase === "plan")
      expect(actual).toContain("## 学习安排");
    if ((!phase && mode === "paper-review") || phase === "review") {
      expect(actual).toContain("### 还没有批改表");
      expect(actual).not.toContain("### 已有批改表");
    }
    if (phase === "settle") expect(actual).toContain("程序已切到结算");
  });
});

it("讲评保留完整讲法和错后处理，手动画图在非讲解阶段也能加载", () => {
  const ctx = context("paper-review", "review");
  const load: LoadContext = {
    ...ctx,
    mode: "paper-review",
    arranged: true,
    reviewed: true,
    branch: false,
  };
  const review = buildSystemPrompt({ ...ctx, load });
  expect(review).not.toContain("### 还没有批改表");
  expect(review).toContain("### 已有批改表");
  expect(review).toContain("## 讲课的方法");
  expect(review).toContain("## 答错之后");
  const manual = buildSystemPrompt({
    ...ctx,
    load: { ...load, reviewed: false, manualDraw: true },
  });
  expect(manual).toContain("## 什么时候画图");
});

it("设置逐段覆盖，安排分隔符、难度替换和固定前缀保留", () => {
  const ctx = context("learn", "teach");
  const custom = {
    base: "自定基础",
    "rules/setup": "旧设置\n\n<!-- arrangement -->\n\n新设置",
    "rules/method": "自定义讲法",
    "phases/teach": "自定讲解",
  };
  const a = buildSystemPrompt(ctx, custom);
  const b = buildSystemPrompt({ ...ctx, arrangement: "新安排", today: "2026-12-20" }, custom);
  expect(a.split("## 这次会话")[0]).toBe(b.split("## 这次会话")[0]);
  expect(a).toContain("自定基础\n\n新设置");
  expect(a).toContain("自定义讲法");
  expect(a).toContain("自定讲解");
  expect(a).toContain(RUBRIC_SHORT);
  expect(buildSystemPrompt({ ...ctx, arrangement: "" }, custom)).toContain("旧设置");
  expect(buildSystemPrompt(context("learn", null), custom)).not.toContain("自定义讲法");
});

describe.each(Object.keys(STUDY_MODES) as StudyMode[])("%s 流程归属", (mode) => {
  it.each(phases)("%s 新流程隔离旧路线和无关情况", (phase) => {
    const ctx = context(mode, phase);
    const prompt = buildSystemPrompt(ctx);
    expect(prompt).not.toMatch(/plan_init|show_scope/);
    const current = phase === "review" ? "paper-review" : mode;
    const headings = Object.values(STUDY_MODES).filter((title) =>
      prompt.includes(`### ${title}\n`),
    );
    expect(headings).toEqual(phase === "settle" ? [] : [STUDY_MODES[current]]);
    if (phase === "teach" || phase === "practice") {
      expect(prompt.match(/主线每轮讲解都必须/g)).toHaveLength(1);
      for (const text of [
        "先给能用的，再讲为什么",
        "每一步都写出来",
        "不给捷径",
        "先用一句白话解释",
        "错因待核实",
      ])
        expect(prompt).toContain(text);
    }
    if (phase !== "diagnose" || mode !== "refresh")
      expect(prompt).not.toContain("## 现在的阶段：测底");
    const legacy = buildSystemPrompt({ ...ctx, arrangement: "" });
    expect(legacy).not.toContain("propose_study");
    if (phase === "plan") {
      expect(legacy).toContain("show_scope");
      expect(legacy).toContain("plan_init");
    }
  });
});

it("批改表后沿用细点，支线不带主线推进，整段覆盖不依赖内置标题", () => {
  const ctx = context("paper-review", "review");
  const load = {
    phase: ctx.phase,
    subject: ctx.subject,
    mode: "paper-review",
    arranged: true,
    reviewed: true,
    knownPoints: true,
  } as const;
  const review = buildSystemPrompt({ ...ctx, load });
  expect(review).not.toMatch(/find_points|exam_focus|plan_init|show_scope/);
  expect(review).toContain("只有讲评并巩固才换题练");
  const branch = buildSystemPrompt({
    ...ctx,
    load: { ...load, branch: true, arranged: false },
    arrangement: "",
    branch: { quote: "某一步", parentTitle: "原题", source: null, recent: "" },
  });
  expect(branch).not.toMatch(/plan_update|propose_study|这一轮怎么结束/);
  expect(branch).toContain("一条支线追问");
  const custom = buildSystemPrompt(
    { ...ctx, load },
    { "phases/review": "自定批改", "rules/flow": "自定流程" },
  );
  expect(custom).toContain("自定批改");
  expect(custom).toContain("自定流程");
});

it("复习测底为零或直接复习也先回忆，不用新课流程", () => {
  for (const phase of [null, "teach", "practice"] as const) {
    const s = buildSystemPrompt(context("refresh", phase));
    expect(s).toContain("默认推荐 solid");
    expect(s).toContain("测底题数为 0");
    expect(s).toContain("先回忆或做代表题");
    expect(s).not.toContain("## 现在的阶段：讲解");
  }
});
it("保留教学约定和画图后的两条路径，不要求向学生报细点名", () => {
  const s = buildSystemPrompt(context("learn", "teach"));
  expect(s).not.toContain("写明本次讲的细点名称");
  for (const rule of [
    "原题卡已关闭",
    "更小的「你来一步」",
    "判完分",
    "公式既要理解也要记住",
    "新概念和卡住的地方展开",
    "这个坑怎么避开",
    "对照选项原文",
    "严格对照标准答案",
    "不确定就说不确定",
    "数学式子保持严谨",
  ])
    expect(s).toContain(rule);
});
it("结算不能由正确率反推缺口", () => {
  const s = buildSystemPrompt(context("practice", "settle"));
  expect(s).toContain("待核实");
  expect(s).toContain("考到的步骤");
});
