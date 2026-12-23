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
      expect(actual).toContain("主线每轮讲解都在同一条回复里调用工具，以能点的控件结尾");
    }
    if ((!phase && mode !== "paper-review") || phase === "plan")
      expect(actual).toContain("## 学习安排");
    if ((!phase && mode === "paper-review") || phase === "review") {
      expect(actual).toContain("### 还没有批改表");
      expect(actual).not.toContain("### 已有批改表");
    }
    if (phase !== "teach" && phase !== "practice") {
      for (const key of Object.keys(STUDY_MODES))
        expect(actual).not.toContain(PROMPTS[`modes/${key}`]);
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
  expect(review).toContain("## 批改讲评的讲法");
  expect(buildSystemPrompt(ctx)).not.toContain("## 批改讲评的讲法");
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
    "modes/learn": "只给新课的讲法",
    "phases/teach": "自定讲解",
  };
  const a = buildSystemPrompt(ctx, custom);
  const b = buildSystemPrompt({ ...ctx, arrangement: "新安排", today: "2026-12-20" }, custom);
  expect(a.split("## 这次会话")[0]).toBe(b.split("## 这次会话")[0]);
  expect(a).toContain("自定基础\n\n新设置");
  expect(a).toContain("自定义讲法");
  expect(a).toContain("只给新课的讲法");
  expect(buildSystemPrompt(context("refresh", "teach"), custom)).not.toContain("只给新课的讲法");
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
      expect(prompt.match(/主线每轮讲解都在/g)).toHaveLength(1);
      expect(prompt).not.toMatch(/先给结论、条件和白话用法|原理放在用法之后|先直接套用/);
      const methods = Object.keys(STUDY_MODES).filter((key) =>
        prompt.includes(PROMPTS[`modes/${key}`] ?? "缺少讲法"),
      );
      expect(methods).toEqual([mode]);
      for (const text of [
        "一步一行写全",
        "独立做对同类题又主动问捷径",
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
  expect(branch).not.toContain("## 批改讲评的讲法");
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
    "先还原学生已经会做的那一步",
    "只把实际用过的那种用法当已知",
    "写出关键中间式和每个选择的理由",
    "待求的先说目标，再构造、代回核对",
    "图里对齐原来的位置、做了什么、对应到哪里",
    "出题前逐项核对学生需要独立做的判断",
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

it.each(["数学", "408", "英语", "政治"])("%s 按方法组织讲解，按作答决定停顿", (subject) => {
  const s = buildSystemPrompt({ ...context("learn", "teach"), subject });
  for (const rule of [
    "换到新方法才写一个二级标题",
    "方法名和用途",
    "为什么现在学",
    "初学说后面哪里用得上，换法说原来哪里费劲",
    "先给原式或图再指位置",
    "关键选择的依据、各部分怎样合成结果",
    "每条回复最多一个标题",
    "讲评、答疑都不加标题",
    "用一个完整例子",
    "只有先后相依的决策才编号，2 到 4 步，每步以加粗的动作开头",
    "`aligned` 对齐等号",
    "两项计算并列用对照表",
    "划去哪行哪列用图",
    "408 用图和状态表",
    "对照原文证据",
    "`> [!important]` 重点框，每条回复最多一个",
    "答对直接讲下一块，不复述、不确认",
    "沿用答案就接着往下做",
    "只有解法不同或确有值得补充的一点",
    "解决前不引入新方法",
    "题卡批语只写一句",
    "有独立作答证明已会的内容直接用",
    "确认一次，可并入后面的应用题",
    "连续两次独立做对不同判断或正式题",
    "不自动升档，不跳过安排的单元",
    "发小步或正式题卡",
    "推进单元，接着讲下一项",
    "5 到 7 次",
    "独立应用另计",
  ])
    expect(s).toContain(rule);
  expect(s).not.toMatch(/做对简单确认|按行编号|只差数字|每行旁注|可以只换一个数字/);
});

it("小步考一个判断，保留错后补讲次数和基础例外", () => {
  const s = buildSystemPrompt(context("learn", "teach"));
  for (const rule of [
    "已有正式题能检查同一能力就直接出",
    "能检查本单元已教的判断就用 open_question",
    "仅供改编的素材不可直接发",
    "bankSkip 逐题写 id",
    "只考一个判断",
    "解答题，能打字或拍照",
    "只记得上一句能直接答吗",
    "学生自己要做哪个判断",
    "答对和答错后我会怎样分别讲",
    "刚讲的例子只换数字不出",
    "刚答错、选不会、点没懂或基础操作本身就是目标",
    "同一步连续两次没做出来先补前置小表",
    "三次仍卡住就标 weak",
    "小步不算计分题连错",
    "计分题连续两次做不出",
    "难度从 1 开始",
  ])
    expect(s).toContain(rule);
});

it("新课进入练习后仍让学生自主选法，保留指定方法的专项练习", () => {
  const choose = "已学多种可用方法时，独立题不指定方法，让他说选法依据";
  const lesson = buildSystemPrompt(context("learn", "teach"));
  expect(lesson).toContain(choose);
  expect(buildSystemPrompt(context("learn", "practice"))).toContain(choose);
  expect(lesson).toContain("随表现增减，不凑数");
  expect(lesson).toContain("每回合只引入一个新概念或记号");
  const practice = buildSystemPrompt(context("practice", "practice"));
  expect(practice).not.toContain(choose);
  expect(practice).toContain("可连续练指定方法");
});

it.each(["teach", "practice"] as const)("%s 从讲定义到独立作答，保留完整要求", (phase) => {
  const s = buildSystemPrompt(context("learn", phase));
  expect(s).toContain("所有带符号的乘积相加才是行列式的值");
  expect(s).toContain("单选逐项验算，排除等价答案");
  expect(s).toContain("answer 写全题干要求的中间式");
  expect(s).toContain("换单元前说明暂时放下哪一步、还需补什么");
});
