import { DIAGNOSTIC_DRILLS, POINT_BY_ID, pointsFor, type StudySetup } from "@vesper/core";
import { type Database, type MessagePart, readQuestionKnowledge } from "@vesper/db";
import type { Phase, ToolContext, ToolDef } from "./types.ts";

const questions = new Set(["ask_question", "open_question", "open_probe"]);
const diagnosis = new Set(["next_probe", "scope_mark"]);

export function learningSetup(setup?: StudySetup | null) {
  // 升级前的进行中会话沿用 H7，不能根据旧 kind 追溯拦截。
  return setup?.version === 2 && setup.mode === "learn";
}

/** 每个模型请求、每次执行都读持久状态。安排卡上线前由现有计划图代表安排。 */
export function studyFlow(database: Database, sessionId: string) {
  const db = database.sqlite;
  const row = db.prepare("SELECT setup,phase FROM sessions WHERE id=?").get(sessionId);
  const setup = JSON.parse(String(row?.setup ?? "null")) as StudySetup | null;
  if (!learningSetup(setup)) return;
  const phase = row?.phase as Phase | null;
  const plan = db.prepare("SELECT id FROM plans WHERE session_id=? AND active=1").get(sessionId);
  const nodes =
    plan &&
    db
      .prepare("SELECT id,point_ids FROM plan_nodes WHERE plan_id=? AND status='doing' LIMIT 2")
      .all(String(plan.id));
  const confirm = db
    .prepare(
      "SELECT status FROM widgets WHERE session_id=? AND kind='confirm' ORDER BY status='open' DESC LIMIT 1",
    )
    .get(sessionId);
  const taught = new Set(
    db
      .prepare(`SELECT DISTINCT p.value AS id FROM messages m, json_each(m.parts) j, json_each(j.value,'$.taught') p
    WHERE m.session_id=? AND m.role='assistant' AND m.phase='teach' AND j.value->>'$.type'='text'`)
      .all(sessionId)
      .map((r) => String(r.id)),
  );
  const node = nodes?.length === 1 ? nodes[0] : undefined;
  const current = (JSON.parse(String(node?.point_ids ?? "[]")) ?? []) as string[];
  const waiting =
    confirm?.status === "open" ||
    !!db
      .prepare(
        "SELECT 1 FROM widgets WHERE session_id=? AND question_id IS NOT NULL AND status='open' LIMIT 1",
      )
      .get(sessionId);
  const remedial = !!db
    .prepare(`SELECT 1 FROM widgets WHERE session_id=? AND question_id IS NOT NULL
    AND json_extract(state,'$.result') IN ('wrong','partial','careless') LIMIT 1`)
    .get(sessionId);
  const phases: Phase[] = ["plan", "settle"];
  if (plan && !waiting) phases.push("teach");
  if (taught.size && !waiting) phases.push("practice");
  const canAsk = !waiting && (phase === "teach" || phase === "practice") && taught.size > 0;
  // 开讲前最多一次计划确认。讲后多次尝试仍卡住，可以按 H10 选择换点或收尾。
  const canConfirm =
    (!confirm && !!plan && phase === "plan" && !taught.size) || (canAsk && remedial);
  return { phase, phases, canAsk, canConfirm, waiting, current, taught, planned: !!plan, remedial };
}
type Flow = NonNullable<ReturnType<typeof studyFlow>>;

/** 只在已有讲解节点的回复上留依据。计划、思考、调用之后的文字及未存完整的流都不算。 */
export function markTeaching(flow: Flow | undefined, parts: MessagePart[]) {
  if (flow?.phase !== "teach" || flow.waiting || !flow.current.length) return;
  const text = [];
  for (const p of parts) {
    if (p.type === "tool_call") break;
    if (p.type === "text") text.push(p);
  }
  const first = text[0];
  const body = text
    .map((p) => p.text)
    .join("")
    .replace(/\s/g, "");
  // 允许一两句压缩讲解，排除过渡语、测底邀请和只提问的回复。
  if (
    !first ||
    body.length < 12 ||
    /(?:先|来|做个|做道).{0,8}(?:测测|摸底|测底|热身|测一下|测一测)/.test(body) ||
    /^(?:好[的啊]?[，。！,!]?)?(?:现在|接下来|下面|我们|咱们|先|这节|今天).{0,24}(?:开始|准备|要学|来学|来讲|学完|试试|做一|做道|能做)[^。；！.!＝=]*[。！.!]?$/u.test(
      body,
    ) ||
    !/[。；！.!＝=]/.test(body)
  )
    return;
  // 同一节点可能包含多个点，不因讲了其中一点就开放整个节点的检查题。
  first.taught = flow.current.filter((id) => {
    const point = POINT_BY_ID.get(id);
    return (
      point &&
      (flow.current.length === 1 ||
        [point.name, ...point.aliases].some((term) => body.includes(term)))
    );
  });
}

export function learningTools(flow: Flow | undefined, tool: ToolDef) {
  if (!flow) return tool;
  if (
    diagnosis.has(tool.name) ||
    tool.name === "log_paper" ||
    (tool.name === "open_probe" && !flow.remedial) ||
    (tool.name === "record_question" && !flow.canAsk) ||
    (questions.has(tool.name) &&
      !flow.canAsk &&
      !(flow.phase === "teach" && flow.current.length && !flow.waiting)) ||
    (tool.name === "ask_confirm" && !flow.canConfirm)
  )
    return;
  if (tool.name === "ask_confirm")
    return {
      ...tool,
      description:
        flow.phase === "plan"
          ? "介绍计划后确认一次，程序提供开始或调整的选项。"
          : "讲后仍不会，程序提供换点或结算的选项。",
    };
  if (tool.name === "set_phase") {
    const schema = tool.parameters as { properties: { phase: object } };
    return {
      ...tool,
      parameters: {
        ...schema,
        properties: {
          ...schema.properties,
          phase: {
            type: "string",
            enum: flow.phases,
            description: "从零学习先排计划，再讲解，讲过后可练习。",
          },
        },
      },
    };
  }
  if (tool.name === "show_scope") {
    const schema = tool.parameters as { properties: Record<string, unknown> };
    const { question: _question, retest: _retest, ...properties } = schema.properties;
    return {
      ...tool,
      parameters: { ...schema, properties },
      description: "生成学习路线，按笔记和必要前置排这次和以后。无需确认，接着用 plan_init。",
    };
  }
  if (tool.name === "open_probe")
    return { ...tool, description: "只对讲过后实际出错的点补强，做对后用 transfer 复验。" };
  return tool;
}

function targets(ctx: ToolContext, name: string, args: Record<string, unknown>) {
  if (name === "open_question")
    return (
      readQuestionKnowledge(ctx.database.sqlite, { questionId: String(args.id ?? "") })[0]
        ?.tested ?? []
    );
  if (name === "open_probe")
    return DIAGNOSTIC_DRILLS.filter((d) => d.id === args.drillId).map((d) => d.pointId);
  if (Array.isArray(args.pointIds) && args.pointIds.length) return args.pointIds.map(String);
  return pointsFor(
    [],
    String(args.subject),
    `${String(args.topic ?? "")} ${String(args.stem ?? "")}`,
  );
}

function alternative(flow: Flow) {
  if (flow.waiting) return "先等学生回答，之后用 set_phase 进入 teach。";
  if (!flow.planned) return "先用 set_phase 进入 plan，show_scope 排路线，plan_init 建计划。";
  if (flow.phase !== "teach") return "用 set_phase 进入 teach，先讲再练。";
  return "用 plan_update 只将当前一个节点标为 doing，下一条回复在正文讲清方法。一个节点有多个细点时写明这次讲的细点名称，再用 ask_question 检查已讲的 pointIds。";
}

export function studyDenial(ctx: ToolContext, name: string, args: Record<string, unknown>) {
  if (
    !questions.has(name) &&
    !diagnosis.has(name) &&
    !["record_question", "ask_confirm", "set_phase", "log_paper", "plan_init"].includes(name)
  )
    return;
  const flow = studyFlow(ctx.database, ctx.sessionId);
  if (!flow) return;
  if (
    diagnosis.has(name) ||
    name === "log_paper" ||
    (name === "set_phase" && !flow.phases.includes(args.phase as Phase))
  )
    return `从零学习不允许这项操作。${alternative(flow)}`;
  if (name === "ask_confirm" && !flow.canConfirm)
    return `开讲前只确认一次计划。${alternative(flow)}`;
  if (name === "plan_init") {
    if (
      !Array.isArray(args.nodes) ||
      args.nodes.some(
        (n) =>
          !Array.isArray(n?.pointIds) ||
          !n.pointIds.length ||
          n.pointIds.some((id: string) => !POINT_BY_ID.has(id)),
      )
    )
      return "请用 exam_focus 或 find_points 核对细点，每个节点填有效的 pointIds 再 plan_init。";
  }
  if (questions.has(name) || name === "record_question") {
    if (!flow.canAsk) return `尚不能让学生答题。${alternative(flow)}`;
    if (name === "open_probe" && !flow.remedial)
      return "还没有错后补强的依据，请用 ask_question 检查已讲的细点。";
    const ids = targets(ctx, name, args);
    if (!ids.length || ids.some((id) => !flow.taught.has(id)))
      return `题目缺少细点或涉及没讲过的内容。${alternative(flow)}`;
  }
}
