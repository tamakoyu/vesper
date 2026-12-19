/**
 * 系统提示词组装（plan.md 5.1）：基础人设 + 通用规则 + 当前阶段那一段 + 这次会话的上下文。
 * 固定的部分放在前面，会变的（阶段、会话状态）放在后面：模型服务按前缀缓存，切阶段时前面的人设和规则
 * 还能命中缓存（A6 真模型实测：GPT-6.2 Sol 的命中率从 79.7% 提到 86.7%，教学质量试课不变）。
 * 每一段都是 prompts/ 下的 Markdown，设置里可以按段覆盖（键 prompts.<段名>，比如 prompts.phases/teach）。
 */
import { RUBRIC_SHORT, type StudySetup, studySetupLabel } from "@vesper/core";
import { PROMPTS } from "./prompts.gen.ts";
import { type LoadContext, studyLoad } from "./study-load.ts";
import { PHASE_NAMES, type Phase, type PlanView } from "./types.ts";

export const RULES = [
  "rules/method",
  "rules/formula",
  "rules/solution",
  "rules/questions",
  "rules/after-wrong",
  "rules/figure",
  "rules/setup",
] as const;

export interface PromptContext {
  load?: LoadContext;
  phase: Phase | null;
  subject: string | null;
  setup?: StudySetup | null;
  learning?: boolean;
  arrangement?: string;
  gradingOnly?: boolean;
  plan: PlanView | null;
  /** 今天（本地日期） */
  today: string;
  examDate: string | null;
  /** 还没作答的控件数 */
  openWidgets: number;
  /** 支线追问（划词追问开的子会话）：选中的那段、出自哪条回复、主线最近的对话 */
  branch?: { quote: string; source: string | null; parentTitle: string; recent: string } | null;
  /** 结算阶段：计分考点目录（编号 K… 一行一个） */
  catalog?: string | null;
}

const STATUS = { todo: "未开始", doing: "进行中", done: "已完成", weak: "需巩固" } as const;

/** 只从内置正文挑选原段落。若 L13 调整了标题或分段，回退到完整规则。 */
function baseForTask(
  base: string,
  load: LoadContext,
  { task, lesson, questions, names }: ReturnType<typeof studyLoad>,
) {
  if (lesson) return base;
  const headings = [
    "## 会话的阶段",
    "## 问学生的问题一律走控件",
    "## 考点、题库和笔记",
    "- 先读【开场资料】",
  ];
  const [stages, actions, resources, sources] = headings.map((h) => base.indexOf(h));
  if (
    stages == null ||
    actions == null ||
    resources == null ||
    sources == null ||
    stages < 0 ||
    stages >= actions ||
    actions >= resources ||
    resources >= sources
  )
    return base;
  const sections = [base.slice(0, stages).trimEnd()];
  if (!load.arranged && task !== "settle") sections.push(base.slice(stages, actions).trimEnd());
  if (questions) sections.push(base.slice(actions, resources).trimEnd());
  // 保留资料的信任边界。补查和笔记用法只在能调用对应工具时带入。
  const lines = base.slice(sources).split("\n");
  const tips = lines.filter(
    (line, i) =>
      i === 0 ||
      (line.startsWith("同一回合里") && names.size > 1) ||
      [...line.matchAll(/`([a-z_]+)`/g)].some(([, tool]) => tool && names.has(tool)),
  );
  sections.push(tips.join("\n"));
  return sections.join("\n\n");
}

function reviewForTask(full: string, grading: boolean) {
  const start = full.indexOf("### 还没有批改表");
  const end = full.indexOf("### 已有批改表");
  if (start < 0 || end < start) return full;
  return grading ? full.slice(0, end).trimEnd() : full.slice(0, start) + full.slice(end);
}

export function buildSystemPrompt(
  ctx: PromptContext,
  overrides: Record<string, string> = {},
): string {
  const learning = ctx.learning ?? (ctx.setup?.version === 2 && ctx.setup.mode === "learn");
  const part = (name: string) => {
    const [original = "", arranged] = (overrides[name] ?? PROMPTS[name] ?? "").split(
      "\n\n<!-- arrangement -->\n\n",
    );
    return (ctx.arrangement && arranged ? arranged : original).replace(
      "{{difficulty_rubric}}",
      RUBRIC_SHORT,
    );
  };
  const load = ctx.load ?? {
    phase: ctx.phase,
    subject: ctx.subject,
    arranged: !!ctx.arrangement,
    branch: !!ctx.branch,
    gradingOnly: !!ctx.gradingOnly,
    mode: ctx.setup?.version === 2 ? ctx.setup.mode : undefined,
  };
  const profile = studyLoad(load);
  const { task, lesson, canTeach, questions, figure } = profile;
  // 整段覆盖仍按原样使用，不要求用户遵循内置标题格式。
  const base = part("base");
  const sections = [overrides.base === undefined ? baseForTask(base, load, profile) : base];
  if (!ctx.branch) sections.push(part("rules/setup"));
  const required = {
    "rules/figure": figure,
    "rules/method": canTeach,
    "rules/formula": canTeach,
    "rules/solution": questions || canTeach,
    "rules/questions": questions || lesson,
    "rules/after-wrong": lesson,
  };
  for (const r of RULES) if (r !== "rules/setup" && required[r]) sections.push(part(r));
  function phaseRules() {
    if (task === "branch") return part("branch");
    if (task === "summary")
      return "只批改或全对。简报结果、估分、未知题数和错因分布，提醒可纠正。未知分不补零。有暂存安排就提醒可接回。到此结束，不安排讲评或结算。";
    if (task === "grade" || task === "review") {
      const full = part("phases/review");
      return overrides["phases/review"] === undefined
        ? reviewForTask(full, task === "grade")
        : full;
    }
    if (ctx.phase === "teach" && load.mode === "explain") return part("phases/explain");
    if (ctx.arrangement && (!ctx.phase || ctx.phase === "plan")) return part("phases/plan");
    if (learning && (!ctx.phase || ctx.phase === "diagnose"))
      return "## 从零学习开场\n复用开场资料，依次用 set_phase 进入 plan、show_scope 排学习路线、plan_init 建计划。禁止测底和热身。";
    return ctx.phase
      ? part(`phases/${ctx.phase}`)
      : "## 现在的阶段：还没开始\n\n先弄清学生这次想学什么、学到哪了，再决定从测底、讲解还是练习开始，用 `set_phase` 进入。";
  }
  sections.push(phaseRules());

  const info: string[] = [`- 今天：${ctx.today}`];
  if (ctx.examDate) {
    const days = Math.ceil(
      (Date.parse(`${ctx.examDate}T00:00:00`) - Date.parse(`${ctx.today}T00:00:00`)) / 86400000,
    );
    info.push(`- 考试日期：${ctx.examDate}（还有 ${days} 天）`);
  }
  if (ctx.subject) info.push(`- 这次会话的科目：${ctx.subject}`);
  if (ctx.arrangement) {
    info.push(ctx.arrangement);
    if (learning)
      info.push("从零学习和续学都不测底、不热身。先在正文讲解进行中节点，再检查已讲的 pointIds。");
    if (ctx.phase === "diagnose")
      info.push(
        "用 next_probe 选题。收尾时只测模式直接报告后进入 settle，其他复习进入 teach，再用 plan_update 开始本次第一项。",
      );
  } else if (learning)
    info.push(
      "- 从零学习。包括续学都不测底、不热身、不确认范围。先介绍计划，最多确认一次。plan_init 把首节点标 doing，进入 teach 后正文讲解再出题，包括你来一步都填已讲的 pointIds。",
    );
  else if (ctx.phase === "diagnose" && ctx.setup?.kind === "chapter-study")
    info.push("- 这是升级前已经开始测底的旧会话，继续当前诊断范围和进度，按测底阶段的规则收尾。");
  if (ctx.setup && !ctx.arrangement)
    info.push(`- 这次的学习设置：${studySetupLabel(ctx.setup, true)}`);
  if (ctx.arrangement && ctx.setup?.version === 2 && ctx.setup.mode)
    info.push(`学习情况 ${ctx.setup.mode}`);
  if (!ctx.branch)
    info.push(
      `- 当前阶段：${ctx.phase === "review" ? "批改" : ctx.phase ? PHASE_NAMES[ctx.phase] : "还没开始"}`,
    );
  if (ctx.openWidgets) info.push(`- 还有 ${ctx.openWidgets} 个控件学生没作答，先等他答完再出新题`);
  if (ctx.branch) {
    const b = ctx.branch;
    info.push(`- 主线会话：「${b.parentTitle}」`);
    const extra = [`### 学生选中的这段\n\n> ${b.quote.replace(/\n/g, "\n> ")}`];
    if (b.source) extra.push(`### 这段出自主线的这条回复\n\n${b.source}`);
    if (b.recent) extra.push(`### 主线最近的对话（节选）\n\n${b.recent}`);
    sections.push(`## 这次会话\n\n${info.join("\n")}\n\n${extra.join("\n\n")}`);
    return sections.join("\n\n");
  }
  if (ctx.plan && task !== "grade" && task !== "summary") {
    info.push(`- 计划图「${ctx.plan.title}」：`);
    for (const n of ctx.plan.nodes) {
      const ids =
        ctx.arrangement && lesson && n.status === "doing" && n.pointIds.length
          ? ` ${n.pointIds.join("、")}`
          : "";
      const detail = ctx.arrangement && n.detail ? ` ${n.detail}` : "";
      info.push(
        `  - ${n.id} ${n.label}${ids}${detail}（${STATUS[n.status]}${n.after.length ? `，在 ${n.after.join("、")} 之后` : ""}）`,
      );
    }
  }
  sections.push(`## 这次会话\n\n${info.join("\n")}`);
  if (ctx.catalog) sections.push(`## 计分考点目录\n\n${ctx.catalog}`);
  return sections.join("\n\n");
}
