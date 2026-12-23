/**
 * 系统提示词组装（plan.md 5.1）：基础人设 + 通用规则 + 当前阶段那一段 + 这次会话的上下文。
 * 固定的部分放在前面，会变的（阶段、会话状态）放在后面：模型服务按前缀缓存，切阶段时前面的人设和规则
 * 还能命中缓存（A6 真模型实测：GPT-6.2 Sol 的命中率从 79.7% 提到 86.7%，教学质量试课不变）。
 * 每一段都是 prompts/ 下的 Markdown，设置里可以按段覆盖（键 prompts.<段名>，比如 prompts.phases/teach）。
 */
import { RUBRIC_SHORT, STUDY_MODES, type StudySetup, studySetupLabel } from "@vesper/core";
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
  gap?: string;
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

/** 内置规则按独立小节装配，用户覆盖的整段不依赖标题。 */
function section(full: string, title: string, includeIntro = true) {
  const [intro, ...parts] = full.split("\n### ");
  const found = parts.find((part) => part.startsWith(`${title}\n`));
  if (!found) throw new Error(`提示词缺少小节：${title}`);
  return [includeIntro && intro?.trimEnd(), `### ${found.trimEnd()}`].filter(Boolean).join("\n\n");
}

export function buildSystemPrompt(
  ctx: PromptContext,
  overrides: Record<string, string> = {},
): string {
  const useArrangement = ctx.load?.arranged ?? !!ctx.arrangement;
  const part = (name: string) => {
    const [original = "", arranged] = (overrides[name] ?? PROMPTS[name] ?? "").split(
      "\n\n<!-- arrangement -->\n\n",
    );
    return (useArrangement && arranged ? arranged : original).replace(
      "{{difficulty_rubric}}",
      RUBRIC_SHORT,
    );
  };
  const load = ctx.load ?? {
    phase: ctx.phase,
    subject: ctx.subject,
    arranged: useArrangement,
    branch: !!ctx.branch,
    gradingOnly: !!ctx.gradingOnly,
    mode: ctx.setup?.version === 2 ? ctx.setup.mode : undefined,
  };
  const profile = studyLoad(load);
  const { task, lesson, canTeach, questions, figure } = profile;
  const { mode } = load;
  // 旧版直接讲一个知识点时，切换或取消章节设置只改上下文行。
  // 尚未进入阶段，保留初学和复习两种讲法，由本次设置和原话选择。
  const directTopic =
    !useArrangement &&
    task === "teach" &&
    !load.phase &&
    (!mode || ctx.setup?.kind === "chapter-review");
  const name =
    task === "grade" || task === "summary" || task === "review"
      ? "paper-review"
      : (mode ?? (ctx.learning ? "learn" : undefined));
  const sections = [part("base")];
  if (task !== "branch") {
    sections.push(part("rules/setup"));
    const flow = part("rules/flow");
    if (task !== "settle") {
      const teaching = canTeach || task === "diagnose";
      if (overrides["rules/flow"] !== undefined) sections.push(flow);
      else if (directTopic)
        sections.push(section(flow, STUDY_MODES.learn), section(flow, STUDY_MODES.refresh, false));
      else if (name) sections.push(section(flow, STUDY_MODES[name], teaching));
      else sections.push(teaching ? flow : flow.slice(flow.indexOf("### ")));
    }
    if (lesson) {
      const progress = part("rules/progress");
      // 旧版直接讲知识点且没有计划时，不下发单元进度和续学操作。
      sections.push(
        directTopic && !ctx.plan && overrides["rules/progress"] === undefined
          ? section(progress, "用时", false)
          : progress,
      );
    }
  }
  if (questions || lesson) sections.push(part("rules/answers"));
  if (
    profile.names.has("notes_read") ||
    (ctx.load?.allowNotes === false && profile.names.has("find_points"))
  ) {
    const resources = part("rules/resources");
    sections.push(
      overrides["rules/resources"] !== undefined
        ? resources
        : resources
            .split("\n")
            .filter(
              (line) =>
                !line.startsWith("- ") ||
                !/(?:[a-z]+_|coverage)/.test(line) ||
                [...profile.names].some((name) => line.includes(name)),
            )
            .join("\n"),
    );
  }
  const required = {
    "rules/figure": figure,
    "rules/method": canTeach,
    "rules/formula": canTeach,
    "rules/solution": questions || canTeach,
    "rules/questions": questions || lesson,
    "rules/after-wrong": lesson,
  };
  for (const r of RULES) if (r !== "rules/setup" && required[r]) sections.push(part(r));
  // 模式决定怎样教，阶段决定这一步允许做什么。支线、测底、判卷、收尾均没有主线讲法。
  if (lesson && task !== "branch" && !directTopic && name) sections.push(part(`modes/${name}`));
  function phaseRules() {
    if (task === "branch") return part("branch");
    if (task === "summary")
      return "简报估分、已确定得分、未知题号和有依据的错因，提醒可纠正。有暂存安排就提醒可接回原进度。";
    if (task === "grade" || task === "review") {
      const full = part("phases/review");
      return overrides["phases/review"] === undefined
        ? section(full, task === "grade" ? "还没有批改表" : "已有批改表")
        : full;
    }
    if (task === "diagnose") {
      if (mode && mode !== "refresh") return "";
      return [!load.arranged && part("phases/plan"), part("phases/diagnose")]
        .filter(Boolean)
        .join("\n\n");
    }
    if (task === "opening" || task === "plan") return part("phases/plan");
    if (directTopic && overrides["phases/teach"] === undefined)
      return "按这次的设置和原话讲当前问题。学新用法先从熟悉的操作推到新结论，交代记号和中间步骤，再示范。复习先回忆，卡住才补。不替学生选择模式。";
    if (task === "teach" && mode === "explain") return part("phases/explain");
    if (task === "teach" && !directTopic && mode && mode !== "learn") return "";
    return part(`phases/${task}`);
  }
  const phase = phaseRules();
  if (phase) sections.push(phase);

  const info: string[] = [`- 今天：${ctx.today}`];
  if (ctx.examDate) {
    const days = Math.ceil(
      (Date.parse(`${ctx.examDate}T00:00:00`) - Date.parse(`${ctx.today}T00:00:00`)) / 86400000,
    );
    info.push(`- 考试日期：${ctx.examDate}（还有 ${days} 天）`);
  }
  if (ctx.subject) info.push(`- 这次会话的科目：${ctx.subject}`);
  if (ctx.arrangement) info.push(ctx.arrangement);
  else if (ctx.phase === "diagnose" && ctx.setup?.kind === "chapter-study")
    info.push("- 这是升级前已经开始测底的旧会话，继续当前诊断范围和进度，按测底阶段的规则收尾。");
  if (ctx.setup && !ctx.arrangement)
    info.push(`- 这次的学习设置：${studySetupLabel(ctx.setup, true)}`);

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
  if (lesson && ctx.gap) info.push(`- ${ctx.gap}`);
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
