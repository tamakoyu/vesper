import type { Tool } from "@earendil-works/pi-ai";
import { DRAW_FIGURE, type StudyMode } from "@vesper/core";
import type { Database } from "@vesper/db";
import { scopeSession } from "./scope.ts";
import { arrangementFlow, arrangementTool, learningTools, studyFlow } from "./study-flow.ts";
import { studySummary } from "./study-summary.ts";
import { practiceSlot, tasksFor } from "./study-tasks.ts";
import { questionCalls } from "./teaching.ts";
import type { Phase, ToolDef } from "./types.ts";

export interface LoadContext {
  phase: Phase | null;
  subject: string | null;
  mode?: StudyMode | undefined;
  arranged?: boolean;
  reviewed?: boolean;
  gradingOnly?: boolean | undefined;
  branch?: boolean;
  manualDraw?: boolean;
  directLesson?: boolean;
  firstTurn?: boolean;
  knownPoints?: boolean;
  pointLookupMiss?: boolean;
  noLeaf?: boolean;
  beforeExplanation?: boolean;
  practice?: ReturnType<typeof practiceSlot> | undefined;
  selected?: boolean;
  assessment?: boolean;
  allowNotes?: boolean;
}

const notes = ["notes_search", "notes_read"];
const references = ["bank_search", "bank_get"];
const scope = ["exam_focus", "coverage", "find_points", ...notes];
const cards = ["ask_question", "open_question", "open_probe", "grade_answer", "log_mistake"];
const progress = ["set_phase", "plan_update", "mark_taught"];
const teaching = [
  ...cards,
  ...notes,
  ...references,
  "ask_confirm",
  "record_question",
  "map_routes",
  "find_points",
];
const legacyPlan = [
  "show_scope",
  "scope_report",
  "plan_init",
  "plan_update",
  "ask_confirm",
  "set_phase",
];

/** 同一份任务判断供规则、工具定义、执行复核使用。批改表与讲评共用 review 阶段。 */
export function studyLoad(c: LoadContext) {
  const { phase, mode, arranged } = c;
  const task = c.branch
    ? "branch"
    : c.gradingOnly
      ? "summary"
      : phase === "review" || (!phase && mode === "paper-review")
        ? c.reviewed
          ? "review"
          : "grade"
        : (phase ?? (c.directLesson ? "teach" : "opening"));
  const lesson = task === "teach" || task === "practice" || task === "review" || task === "branch";
  const figure =
    !!c.manualDraw ||
    (lesson &&
      (c.subject === "数学" ||
        c.subject === "408" ||
        (!c.subject && !arranged && (c.branch || c.directLesson) === true)));
  const names = new Set<string>();
  const add = (...tools: string[]) => {
    for (const name of tools) names.add(name);
  };
  switch (task) {
    case "branch":
      add(...teaching, ...scope);
      break;
    case "summary":
      break;
    case "settle":
      if (c.assessment !== false && !(arranged && mode === "practice")) add("settle");
      break;
    case "grade":
      add("log_paper", "ask_confirm", "find_points", ...references, ...notes);
      if (!arranged) add("set_phase");
      break;
    case "opening":
      add(...scope, "ask_confirm");
      if (arranged) {
        add("propose_study");
        // 仅有附件且用途不明时，由主模型看图判别原题或交卷。
        if (!mode) add("log_paper");
        if (!mode || mode === "explain") add(...references);
      } else {
        add(...legacyPlan, ...references);
        // 旧会话可在切阶段的同一批里直接出题或交卷。
        if (mode !== "learn") add(...cards);
        if (!mode) add("log_paper", "map_routes", "record_question", "mark_taught");
      }
      break;
    case "plan":
      add(...scope, "set_phase", "plan_update");
      if (arranged) add("propose_study", "ask_confirm");
      else add(...legacyPlan, "mark_taught");
      break;
    case "diagnose":
      add("set_phase", "scope_report", ...cards);
      if (!mode || mode === "refresh") add("next_probe", "scope_mark");
      if (!arranged) add(...legacyPlan, ...references, ...scope);
      break;
    default:
      // 旧会话直接开讲的首个学生回合还没有题卡作答，也不需要建章节路线。
      // 保留查原题、画图和正式检查。切阶段或收到作答后恢复对应工具。
      if (!arranged && !phase && c.firstTurn) {
        add(
          ...scope,
          ...references,
          "ask_confirm",
          "set_phase",
          "mark_taught",
          "ask_question",
          "open_question",
        );
        break;
      }
      add(...teaching, ...progress, "next_question");
      if (!arranged) add(...scope, "scope_report", "plan_init");
      if (mode === "explain" && arranged) {
        if (c.beforeExplanation || c.pointLookupMiss) names.delete("next_question");
        names.delete("record_question");
      }
      if (mode === "paper-review" || task === "review") names.delete("record_question");
      if (mode === "explain" || mode === "paper-review") {
        if (c.knownPoints || c.pointLookupMiss) {
          names.delete("find_points");
          names.delete("exam_focus");
        } else add("exam_focus");
      }
      break;
  }
  // 已取到题面或正在从检索候选中取题，同一学生回合不再提供另一条选题路径。
  if (c.selected) {
    names.delete("next_question");
    names.delete("next_probe");
  }
  if (c.practice) {
    names.delete("open_probe");
    if (c.practice === "done" || c.practice === "waiting") {
      names.delete("next_question");
      names.delete("open_question");
    }
  }
  if (c.allowNotes === false) for (const name of notes) names.delete(name);
  if (c.noLeaf) names.delete("mark_taught");
  if (figure) add(DRAW_FIGURE);
  const questions = [...questionCalls].some((name) => names.has(name));
  // 旧流程允许在一次回复里切阶段、讲解并直接出题。普通开场仍不预加载画图。
  const canTeach = lesson || !!c.manualDraw || (task === "opening" && !arranged && questions);
  return { task, lesson, canTeach, questions, figure, names };
}

export function requestTools(
  tools: ToolDef[],
  c: LoadContext,
  state: ReturnType<typeof arrangementFlow>,
  flow: ReturnType<typeof studyFlow>,
): Tool[] {
  const { names } = studyLoad(c);
  return tools.flatMap((t) => {
    if (!names.has(t.name) || (t.phase && t.phase !== c.phase)) return [];
    if (state?.a?.mode === "explain" && state.a.selected === "solid" && t.name === "open_probe")
      return [];
    const candidate = arrangementTool(state, t);
    const allowed =
      candidate &&
      (state && !state.a?.confirmed && t.name === "ask_confirm"
        ? candidate
        : learningTools(flow, candidate));
    if (!allowed) return [];
    const pick = t.name === "next_question" || t.name === "open_question";
    const description =
      pick && c.practice === "advance"
        ? `先用 plan_update 结束当前单元并开始下一单元，再${allowed.description}`
        : allowed.description;
    let parameters = allowed.parameters;
    if (pick && c.practice === "retest") {
      const schema = structuredClone(parameters) as {
        properties: { retest: { enum: boolean[] } };
        required?: string[];
      };
      schema.properties.retest.enum = [true];
      schema.required = [...(schema.required ?? []), "retest"];
      parameters = schema;
    }
    return [{ name: t.name, description, parameters }];
  });
}

export function studyPermissions(
  database: Database,
  sessionId: string,
  tools: ToolDef[],
  turn: {
    branch: boolean;
    manualDraw: boolean;
    directLesson: boolean;
    firstTurn: boolean;
    selected: boolean;
    allowNotes?: boolean;
  },
) {
  const live = scopeSession(database, sessionId);
  const phase = live.phase as Phase | null;
  const flow = studyFlow(database, sessionId);
  const state = arrangementFlow(database, sessionId);
  const a = state?.a;
  const mode = live.setup?.version === 2 ? live.setup.mode : undefined;
  const reviewed = state
    ? !!a?.gradingId && !a.paused
    : phase === "review" &&
      !!database.sqlite
        .prepare(
          "SELECT 1 FROM widgets WHERE session_id=? AND kind='grading' AND payload->>'$.paper.more' IS NOT 1 LIMIT 1",
        )
        .get(sessionId);
  const unit = a?.units.find((u) => u.id === a.active);
  const load: LoadContext = {
    phase,
    mode,
    subject: live.subject,
    branch: turn.branch,
    reviewed,
    arranged: !!state,
    manualDraw: turn.manualDraw,
    firstTurn: turn.firstTurn,
    directLesson: !state && !flow && !phase && turn.directLesson,
    selected: turn.selected,
    allowNotes: turn.allowNotes !== false,
    assessment:
      !state || phase !== "settle" || studySummary(database, sessionId)?.kind === "assessment",
    practice:
      a?.confirmed && !a.paused && a.mode === "practice" && a.active
        ? practiceSlot(database, sessionId, a)
        : undefined,
    beforeExplanation:
      a?.mode === "explain" &&
      a.selected === "solid" &&
      !tasksFor(database, a.id).some((t) => t.unitId === a.active && t.resumeMessageId),
    gradingOnly: !!(
      reviewed &&
      a?.confirmed &&
      a.mode === "paper-review" &&
      a.selected === "intro"
    ),
    knownPoints: !!unit?.pointIds.length,
    noLeaf: !!a?.confirmed && !a.paused && !unit?.leaves.length && !unit?.pointIds.length,
    pointLookupMiss: !!a?.pointLookupMiss && !a.paused,
  };
  return { phase, flow, state, load, tools: requestTools(tools, load, state, flow) };
}
