import { DIAGNOSTIC_DRILLS, POINT_BY_ID, pointsFor, type StudySetup } from "@vesper/core";
import { type Database, type MessagePart, readQuestionKnowledge } from "@vesper/db";
import { readArrangement, supportsArrangement } from "./study-arrangement.ts";
import { practiceCounts } from "./study-tasks.ts";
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
  const phases: Phase[] = supportsArrangement(database, sessionId)
    ? ["settle"]
    : ["plan", "settle"];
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
  const arranged = arrangementFlow(ctx.database, ctx.sessionId);
  if (!arranged && (diagnosis.has(name) || (name === "set_phase" && args.phase === "diagnose"))) {
    const row = ctx.database.sqlite
      .prepare("SELECT setup FROM sessions WHERE id=?")
      .get(ctx.sessionId);
    const setup = JSON.parse(String(row?.setup ?? "null")) as StudySetup | null;
    if (
      setup?.version === 2 &&
      setup.mode &&
      setup.mode !== "learn" &&
      (setup.mode !== "refresh" || setup.probe === "none")
    )
      return "本次不测底，请按学习情况直接讲解或练习。";
  }
  if (!permitted(arranged, name, args))
    return arranged
      ? "此操作不符合学习安排。按已确认的安排继续，未安排时先提交教学内容或批改表。"
      : "没有这个工具：propose_study";
  if (arranged && name === "ask_confirm" && !arranged.a?.confirmed) {
    if (args.reason !== "scope" && args.reason !== "material")
      return "仅在范围不明确或材料看不清时才能澄清，请用 reason 指明原因。";
    return;
  }
  if (
    arranged?.a &&
    arranged.phase !== "diagnose" &&
    questions.has(name) &&
    !arranged.a.active &&
    !(arranged.a.mode !== "practice" && name === "open_probe" && args.stage === "transfer")
  ) {
    const next = arranged.a.levels[arranged.a.selected].now[0];
    if (!next && arranged.a.mode === "practice") return "本次正式题已出满，停止出题，直接收尾。";
    return next
      ? `请用 plan_update 开始 ${next} 再出题。`
      : "本次没有可开始的完整单元，只复验已学内容或收尾。";
  }
  if (arranged && name === "plan_update") {
    if (
      arranged.a?.mode === "practice" &&
      arranged.a.active &&
      args.status !== "doing" &&
      args.nodeId === arranged.a.active &&
      !practiceCounts(ctx.database, arranged.a).current
    )
      return "本单元还没有正式题。用 next_question 选题，答完再结束单元。";
    const node = ctx.database.sqlite
      .prepare(
        "SELECT n.status FROM plan_nodes n JOIN plans p ON p.id=n.plan_id WHERE p.active=1 AND p.session_id=? AND n.id=p.id||':'||?",
      )
      .get(ctx.sessionId, String(args.nodeId));
    if (
      (node && node.status !== "todo" && args.status === "todo") ||
      (node?.status === "done" && args.status !== "done")
    )
      return "保留已经开始或完成的单元。";
    if (
      args.status === "doing" &&
      ctx.database.sqlite
        .prepare(
          "SELECT 1 FROM plans p JOIN plan_nodes n ON p.id=n.plan_id WHERE p.session_id=? AND p.active=1 AND n.status='doing' AND n.id!=p.id||':'||?",
        )
        .get(ctx.sessionId, String(args.nodeId))
    )
      return "请先结束当前单元。";
  }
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

/** 只为显式支持安排卡的主线加载。展示工具和执行工具共用限制，后者每次重读。 */
export function arrangementFlow(database: Database, id: string) {
  if (!supportsArrangement(database, id)) return;
  const row = database.sqlite
    .prepare("SELECT phase,setup->>'$.mode' AS mode FROM sessions WHERE id=?")
    .get(id);
  const a = readArrangement(database, id);
  const waiting = !!database.sqlite
    .prepare(
      "SELECT 1 FROM widgets WHERE session_id=? AND kind IN ('confirm','arrangement') AND status='open' LIMIT 1",
    )
    .get(id);
  const clarified =
    !a &&
    !!database.sqlite
      .prepare(
        "SELECT 1 FROM widgets WHERE session_id=? AND kind='confirm' AND status='answered' AND payload->>'$.modeChoice' IS NOT 1 LIMIT 1",
      )
      .get(id);
  return { a, phase: row?.phase, mode: row?.mode, waiting, clarified };
}
type ArrangementFlow = ReturnType<typeof arrangementFlow>;

function permitted(state: ArrangementFlow, name: string, args?: Record<string, unknown>) {
  if (!state) return name !== "propose_study";
  const { a, phase, waiting, mode } = state;
  const started = a?.confirmed && !a.paused;
  if (name === "plan_init" || name === "show_scope") return false;
  if (name === "next_question")
    return (
      !!started && !!a.active && (phase === "practice" || phase === "teach" || phase === "review")
    );
  if (started && (a.mode === "practice" || phase === "diagnose") && name === "record_question")
    return false;
  if (!started && ["scope_report", "mark_taught"].includes(name)) return false;
  if (
    started &&
    a.mode === "paper-review" &&
    a.selected === "intro" &&
    ["settle", "mark_taught"].includes(name)
  )
    return false;
  if (name === "propose_study") return !a && !waiting && mode !== "paper-review";
  if (name === "log_paper")
    return !waiting && (!a || a.paused) && (!mode || mode === "paper-review");
  if (name === "ask_confirm")
    return !waiting && !state.clarified && (started ? mode === "learn" : !a || !!a.paused);
  if (name === "set_phase") {
    if (!started || (a.selected === "intro" && mode === "paper-review")) return false;
    if (args)
      return (
        args.phase === "settle" ||
        (!a.probeOnly &&
          (args.phase === "teach" ||
            args.phase === "practice" ||
            (args.phase === "review" && mode === "paper-review")))
      );
  }
  if (
    name === "plan_update" ||
    name === "settle" ||
    name === "record_question" ||
    questions.has(name) ||
    diagnosis.has(name)
  ) {
    if (!started) return false;
    if (diagnosis.has(name) && (phase !== "diagnose" || a.probe === "none" || mode !== "refresh"))
      return false;
    if (
      (questions.has(name) || name === "record_question") &&
      (phase === "settle" ||
        (a.selected === "intro" && (mode === "explain" || mode === "paper-review")))
    )
      return false;
    if (
      name === "open_probe" &&
      phase !== "diagnose" &&
      mode !== "learn" &&
      args?.stage === "probe"
    )
      return false;
  }
  return true;
}

export function arrangementTool(state: ArrangementFlow, t: ToolDef) {
  if (!permitted(state, t.name)) return;
  if (!state) return t;
  if (t.name === "set_phase" && state.mode !== "learn") {
    const schema = t.parameters as { properties: object };
    const phases = ["teach", "practice", "review", "settle"].filter((phase) =>
      permitted(state, "set_phase", { phase }),
    );
    return {
      ...t,
      parameters: {
        ...schema,
        properties: { ...schema.properties, phase: { type: "string", enum: phases } },
      },
    };
  }
  if (t.name === "plan_update") {
    const schema = t.parameters as { properties: Record<string, unknown> };
    return {
      ...t,
      description:
        "开始或结束学习安排里的一个单元，含单道正式题、原题和错因组。已开始的不用重复标记，结束后按返回的剩余安排继续。",
      parameters: {
        ...schema,
        properties: {
          ...schema.properties,
          nodeId: { type: "string", description: "安排中的单元短 id" },
          status: { type: "string", enum: ["doing", "done", "weak"] },
        },
      },
    };
  }
  if (t.name === "log_paper")
    return {
      ...t,
      description:
        "逐题提交判卷结果。错题用 diagnosis 写具体错因，同一错因用相同表述。程序先出批改表，再按错因安排讲评，不再问从哪题开始。",
    };
  if (t.name === "ask_confirm" && !state.a?.confirmed) {
    const schema = t.parameters as { properties: object; required: string[] };
    return {
      ...t,
      parameters: {
        ...schema,
        properties: {
          ...schema.properties,
          reason: { type: "string", enum: ["scope", "material"] },
        },
        required: [...schema.required, "reason"],
      },
      description: "仅在范围有歧义或材料看不清时澄清一次，不问程度、时间和计划。",
    };
  }
  return t;
}
