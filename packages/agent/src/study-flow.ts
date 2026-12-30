import {
  DIAGNOSTIC_DRILLS,
  lessonParts,
  POINT_BY_ID,
  pointsFor,
  type StudySetup,
} from "@vesper/core";
import { type Database, type MessagePart, readQuestionKnowledge } from "@vesper/db";
import { firstUnitAfterProbe, readArrangement, supportsArrangement } from "./study-arrangement.ts";
import { practiceCounts, tasksFor, updateTask } from "./study-tasks.ts";
import { questionCalls as questions, teachingBeforeCard } from "./teaching.ts";
import type { Phase, ToolContext, ToolDef, WidgetState } from "./types.ts";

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
  const arrangement = readArrangement(database, sessionId);
  const arrangementId = arrangement?.paused ? null : (arrangement?.id ?? null);
  // 插卷前后的题卡共用会话，只有当前安排的未答题和错题才能阻挡出题或开放补强。
  const controls = db
    .prepare(`SELECT
      max(kind='confirm') AS confirmed,
      max(status='open') AS waiting,
      max(question_id IS NOT NULL AND state->>'$.result' IN ('wrong','partial','careless')) AS remedial
    FROM widgets WHERE session_id=? AND (kind='confirm' OR question_id IS NOT NULL)
      AND (payload->>'$.arrangementId' IS NULL OR payload->>'$.arrangementId'=?)`)
    .get(sessionId, arrangementId);
  const node = nodes?.length === 1 ? nodes[0] : undefined;
  const current = (JSON.parse(String(node?.point_ids ?? "[]")) ?? []) as string[];
  // 单元有可见讲解才开放其范围。出题权限不扩大续学和结算的逐点证据。
  const active = arrangement?.confirmed && !arrangement.paused ? arrangement.active : undefined;
  const task =
    arrangement && active && node?.id === `${plan?.id}:${active}`
      ? tasksFor(database, arrangement.id).find((t) => t.unitId === active && t.status === "doing")
      : undefined;
  const nodeId = node ? String(node.id) : undefined;
  // 旧流程没有任务快照，按完整节点 id 找已落库的讲解。早期记录仅认已留证的细点。
  const legacyLesson =
    !arrangement && nodeId
      ? db
          .prepare(`SELECT m.id FROM messages m, json_each(m.parts) j
    WHERE m.session_id=? AND m.role='assistant' AND m.phase='teach' AND j.value->>'$.type'='text'
    AND j.value->>'$.teachingNodeId'=? ORDER BY m.seq DESC LIMIT 1`)
          .get(sessionId, nodeId)
      : undefined;
  const lessonId = task?.resumeMessageId ?? (legacyLesson ? String(legacyLesson.id) : undefined);
  // 上次实际讲过的旧目标可直接出正式验证题。没有跨课依据的新内容仍须先讲。
  const unit = task && arrangement?.units.find((u) => u.id === active);
  const prior =
    unit?.covered &&
    arrangement &&
    lessonParts(unit, arrangement.startedDepths?.[unit.id] ?? arrangement.selected);
  const checkPrevious =
    !!prior &&
    !task?.answerIds.length &&
    (!!prior.check.length || (!prior.fresh.length && !!prior.verified.length));
  const allowedPoints = new Set(
    lessonId || checkPrevious
      ? current
      : arrangement
        ? []
        : db
            .prepare(`SELECT DISTINCT p.value AS id FROM messages m,json_each(m.parts) j,json_each(j.value,'$.taught') p
      WHERE m.session_id=? AND m.role='assistant' AND m.phase='teach' AND j.value->>'$.type'='text'
      AND j.value->>'$.teachingNodeId' IS NULL`)
            .all(sessionId)
            .map((r) => String(r.id))
            .filter((id) => current.includes(id)),
  );
  const waiting = !!controls?.waiting;
  const remedial = !!controls?.remedial;
  const phases: Phase[] = supportsArrangement(database, sessionId)
    ? ["settle"]
    : ["plan", "settle"];
  if (plan && !waiting) phases.push("teach");
  if (allowedPoints.size && !waiting) phases.push("practice");
  const canAsk = !waiting && (phase === "teach" || phase === "practice") && allowedPoints.size > 0;
  // 开讲前最多一次计划确认。讲后多次尝试仍卡住，可以按 H10 选择换点或收尾。
  const canConfirm =
    (!controls?.confirmed && !!plan && phase === "plan" && !allowedPoints.size) ||
    (canAsk && remedial);
  return {
    phase,
    phases,
    canAsk,
    checkPrevious,
    canConfirm,
    waiting,
    current,
    allowedPoints,
    nodeId,
    lessonId,
    planned: !!plan,
    remedial,
  };
}
type Flow = NonNullable<ReturnType<typeof studyFlow>>;

/** 只在已有讲解节点的回复上留依据。计划、思考、题卡之后的文字及未存完整的流都不算。 */
export function markTeaching(flow: Flow | undefined, parts: MessagePart[]) {
  if (flow?.phase !== "teach" || flow.waiting || !flow.current.length) return;
  const { visible, first } = teachingBeforeCard(parts);
  if (!visible || !first || !flow.nodeId) return;
  first.teachingNodeId = flow.nodeId;
  if (flow.current.length === 1) first.taught = flow.current;
}

/** 同条里可能先拒绝数次再成功，只有实际发出的题才给多细点讲解留证。 */
export function markCheckedPoints(ctx: ToolContext, name: string, args: Record<string, unknown>) {
  const { database, sessionId } = ctx;
  const flow = studyFlow(database, sessionId);
  if (!flow?.lessonId || flow.current.length < 2) return;
  const ids = targets(ctx, name, args);
  if (!ids.length || ids.some((id) => !flow.current.includes(id))) return;
  const db = database.sqlite;
  const row = db
    .prepare("SELECT parts FROM messages WHERE id=? AND session_id=?")
    .get(flow.lessonId, sessionId);
  if (!row) return;
  const parts = JSON.parse(String(row.parts)) as MessagePart[];
  const { first } = teachingBeforeCard(parts);
  if (!first) return;
  first.taught = [...new Set([...(first.taught ?? []), ...ids])];
  db.prepare("UPDATE messages SET parts=? WHERE id=?").run(JSON.stringify(parts), flow.lessonId);
  const a = readArrangement(database, sessionId);
  if (a)
    updateTask(database, a, (t) => {
      t.taught = [...new Set([...(t.taught ?? []), ...ids])];
    });
}

export function learningTools(flow: Flow | undefined, tool: ToolDef) {
  if (!flow) return tool;
  if (
    diagnosis.has(tool.name) ||
    tool.name === "log_paper" ||
    (tool.name === "open_probe" && !flow.remedial) ||
    ((tool.name === "record_question" || tool.name === "next_question") && !flow.canAsk) ||
    (questions.has(tool.name) &&
      !flow.canAsk &&
      !(flow.phase === "teach" && flow.current.length && !flow.waiting)) ||
    (tool.name === "ask_confirm" && !flow.canConfirm)
  )
    return;
  // 发题前可以在同条回复补上讲解。预选题则只能使用已有讲解或跨课验证的范围。
  if (tool.name === "next_question") {
    const schema = structuredClone(tool.parameters) as {
      properties: { pointId: { enum: string[] } };
    };
    schema.properties.pointId.enum = [...flow.allowedPoints];
    return { ...tool, parameters: schema };
  }
  if (tool.name === "ask_question") {
    const schema = structuredClone(tool.parameters) as {
      properties: { pointIds: { items: { enum: string[] }; minItems: number } };
      required: string[];
    };
    schema.properties.pointIds.items.enum =
      flow.phase === "teach" ? flow.current : [...flow.allowedPoints];
    schema.properties.pointIds.minItems = 1;
    schema.required.push("pointIds");
    return { ...tool, parameters: schema };
  }
  if (tool.name === "ask_confirm")
    return {
      ...tool,
      description:
        flow.phase === "plan"
          ? "仍需确认计划时，程序提供开始或调整的选项。"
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
            description: "按当前进度切换阶段。",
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

function alternative(flow: Flow, arranged: boolean) {
  if (arranged && !flow.planned) return "按学习安排开始当前单元，先讲后练。";
  if (flow.waiting) return "先等学生回答，之后用 set_phase 进入 teach。";
  if (!flow.planned) return "先用 set_phase 进入 plan，show_scope 排路线，plan_init 建计划。";
  if (flow.phase !== "teach") return "用 set_phase 进入 teach，先讲再练。";
  if (!flow.current.length) return "请用 plan_update 开始当前单元，再在正文讲清方法。";
  return "本单元还没有可见讲解。请在题卡前用正文讲清方法和例子，已会的直接示范应用。";
}

/** 动态参数校验和实际发题共用反馈，避免把越界或漏填报成普通类型错误。 */
export function learningPointDenial(flow: Flow, name: string, ids: unknown) {
  if (!Array.isArray(ids) || !ids.length)
    return name === "ask_question"
      ? "自编题缺少 pointIds。请填当前单元实际考查的完整细点 id，小步也要填。"
      : "题目缺少细点。请换有主考细点的题，或用 ask_question 并填写 pointIds。";
  if (ids.some((id) => !flow.current.includes(id)))
    return "题目细点不在当前单元内。请只选本单元的 pointIds。";
}

export function learningSelectionDenial(flow: Flow | undefined, arranged: boolean) {
  if (flow && !flow.canAsk) return alternative(flow, arranged);
}

function latestStudentText(ctx: Pick<ToolContext, "database" | "sessionId">) {
  const latest = ctx.database.sqlite
    .prepare(
      "SELECT parts FROM messages WHERE session_id=? AND role='user' ORDER BY seq DESC LIMIT 1",
    )
    .get(ctx.sessionId);
  const parts = JSON.parse(String(latest?.parts ?? "[]")) as MessagePart[];
  return parts
    .flatMap((p) => {
      if (p.type === "text") return [p.text];
      if (p.type !== "answer") return [];
      // 控件作答消息还含题面和正确选项，只读学生填写的原文。
      const row = ctx.database.sqlite
        .prepare("SELECT state FROM widgets WHERE session_id=? AND id=?")
        .get(ctx.sessionId, p.widgetId);
      const state = JSON.parse(String(row?.state ?? "null")) as WidgetState | null;
      return [state?.text ?? "", ...(state?.choice ?? [])];
    })
    .join("\n");
}

export function studentStop(ctx: Pick<ToolContext, "database" | "sessionId">) {
  const text = latestStudentText(ctx)
    .replace(/(?:不|不要|不想|不必|不用|别)(?:提前|直接)?(?:结束|结算)/g, "")
    .replace(/(?:测底|摸底)(?:先到这里|到此为止|时间到了)/g, "结束测底");
  if (
    /今天到这里|先到这里|到此为止|提前结束(?!测底|摸底)|时间到了|结束(?:整节课|这节课)|直接结算/.test(
      text,
    )
  )
    return "lesson";
  if (
    /结束测底|结束摸底|直接给(?:我)?(?:摸底|现状)?报告|(?:^|[，。！？、\s])(?:(?:已经|这次|今天|测)?够了|(?:不用|不要|不必|别)(?:再|继续)?测了?)(?:$|[，。！？、\s])/.test(
      text,
    )
  )
    return "probe";
}

export function afterProbe(
  database: Database,
  sessionId: string,
  a = readArrangement(database, sessionId),
) {
  if (!a?.confirmed || a.paused || a.mode !== "refresh" || a.probeOnly || a.active) return;
  const student = studentStop({ database, sessionId });
  const next = student !== "lesson" && firstUnitAfterProbe(database, sessionId, a);
  return {
    student,
    instruction: next
      ? `本节课还没结束。用 set_phase 进入 teach，再用 plan_update 开始 ${next}（status=doing）。`
      : undefined,
  };
}

export function settlementDenial(
  state: ArrangementFlow,
  name: string,
  args?: Record<string, unknown>,
) {
  if (name === "settle" || (name === "set_phase" && args?.phase === "settle"))
    return state?.afterProbe?.instruction;
}

export function studyDenial(ctx: ToolContext, name: string, args: Record<string, unknown>) {
  const arranged = arrangementFlow(ctx.database, ctx.sessionId);
  const denied = settlementDenial(arranged, name, args);
  if (denied) return denied;
  if (
    !arranged &&
    name === "record_question" &&
    ctx.database.sqlite
      .prepare("SELECT 1 FROM sessions WHERE id=? AND phase='review'")
      .get(ctx.sessionId)
  )
    return "批改表已逐题记录，不重复记作答。";
  if (
    arranged?.a?.gradingId &&
    !arranged.a.paused &&
    (name === "mark_taught" || (name === "plan_update" && args.status === "done"))
  ) {
    const a = arranged.a;
    const ids = a.units.find((u) => u.id === a.active)?.review?.questionIds;
    if (
      ids?.length &&
      ctx.database.sqlite
        .prepare(`SELECT 1 FROM widgets w,json_each(w.payload,'$.rows') r
      WHERE w.id=? AND r.value->>'$.no' IN (SELECT value FROM json_each(?))
      AND json_extract(w.state,'$.rows['||r.key||'].explained') IS NOT 1
      AND (json_extract(w.state,'$.rows['||r.key||'].result')!='correct' OR ?='deep') LIMIT 1`)
        .get(a.gradingId ?? "", JSON.stringify(ids), a.selected)
    )
      return "当前错因组还没有讲解。先在正文按可见步骤纠错，无步骤就完整示范，再结束单元。";
  }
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
  const a = arranged?.a;
  if (a?.confirmed && !a.paused && name === "mark_taught" && args.status !== "skipped") {
    const skipped = tasksFor(ctx.database, a.id).filter((t) => t.excluded === "skip");
    if (
      skipped.some(
        (t) =>
          t.unitId === a.active ||
          a.units
            .find((u) => u.id === t.unitId)
            ?.leaves.some((l) => l === args.point || l.split("/").at(-1) === args.point),
      )
    )
      return "跳过的单元不记学过或掌握。可记 skipped 后继续。";
  }
  if (a?.confirmed && !a.paused && a.mode === "explain" && a.selected === "solid") {
    const card = arranged?.checkCard;
    const waiting =
      card?.status === "open"
        ? "检查题已发出，等学生作答，不再出题。"
        : card?.pending
          ? "检查题已作答但尚未判分。用 grade_answer 判分，答错再讲，随后结束单元。"
          : undefined;
    if (questions.has(name) || name === "next_question") {
      if (card) return waiting ?? "同考法检查题已出，不追加题目。答错讲清首错，答对直接结束单元。";
      if (name === "open_probe" || args.step || args.retest)
        return "请出一道同考法的独立正式题，不用引导或复验。";
      if (!tasksFor(ctx.database, a.id).find((t) => t.unitId === a.active)?.resumeMessageId)
        return "先在正文讲清原题，再出同考法的检查题。";
      const ids = a.units.find((u) => u.id === a.active)?.pointIds ?? [];
      if (
        ids.length &&
        name !== "next_question" &&
        !targets(ctx, name, args).some((id) => ids.includes(id))
      )
        return "检查题细点与原题不符，请沿用当前单元的 pointIds。";
    }
    if (
      arranged?.phase !== "settle" &&
      ((name === "plan_update" && args.status !== "doing") ||
        name === "settle" ||
        (name === "set_phase" && args.phase === "settle")) &&
      (!card || waiting)
    )
      return waiting ?? "还没有检查题。讲清原题后发一道同考法的正式题。";
    if (name === "record_question") return "检查题用正式题卡，只记一次。";
  }
  if (!permitted(arranged, name, args))
    return arranged
      ? "此操作不符合当前阶段或档位。按本次范围推进，未安排时提交教学内容或批改表。"
      : "没有这个工具：propose_study";
  if (arranged && name === "ask_confirm" && (!arranged.a?.confirmed || arranged.a.paused)) {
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
    return next ? `请用 plan_update 开始 ${next} 再出题。` : "本次没有可开始的完整单元，请收尾。";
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
      return "已开始或完成的单元不能退回。保留原进度，按本次未完成的部分继续。";
    if (
      args.status === "doing" &&
      ctx.database.sqlite
        .prepare(
          "SELECT 1 FROM plans p JOIN plan_nodes n ON p.id=n.plan_id WHERE p.session_id=? AND p.active=1 AND n.status='doing' AND n.id!=p.id||':'||?",
        )
        .get(ctx.sessionId, String(args.nodeId))
    )
      return `已有进行中的单元，请先完成该单元再开下一项。当前单元是 ${arranged.a?.active}。`;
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
    return `从零学习不允许这项操作。${alternative(flow, !!arranged)}`;
  if (name === "ask_confirm" && !flow.canConfirm)
    return `当前不能再确认计划。${alternative(flow, !!arranged)}`;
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
    if (flow.checkPrevious && !flow.lessonId && args.step)
      return "先用正式题验证上次讲过的内容，做对就过。";
    if (!flow.canAsk) return `尚不能让学生答题。${alternative(flow, !!arranged)}`;
    if (name === "open_probe" && !flow.remedial)
      return "还没有错后补强的依据，请按当前单元继续讲练。";
    const ids =
      name === "ask_question"
        ? Array.isArray(args.pointIds)
          ? args.pointIds.map(String)
          : []
        : targets(ctx, name, args);
    const denied = learningPointDenial(flow, name, ids);
    if (denied) return denied;
    if (ids.some((id) => !flow.allowedPoints.has(id))) return alternative(flow, !!arranged);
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
    (!a || !!a.paused) &&
    !!database.sqlite
      .prepare(
        "SELECT 1 FROM widgets WHERE session_id=? AND kind='confirm' AND status='answered' AND payload->>'$.modeChoice' IS NOT 1 AND created_at>=? LIMIT 1",
      )
      .get(
        id,
        a?.paused
          ? Number(
              database.sqlite
                .prepare(
                  "SELECT max(at) AS at FROM session_phases WHERE session_id=? AND phase='review'",
                )
                .get(id)?.at ?? 0,
            )
          : 0,
      );
  const checkCard =
    a?.confirmed && !a.paused && a.mode === "explain" && a.selected === "solid"
      ? database.sqlite
          .prepare(
            "SELECT status,state->>'$.pending' pending FROM widgets WHERE payload->>'$.arrangementId'=? AND payload->>'$.priorAttempt' IS NOT 1 AND question_id IS NOT NULL AND status!='expired' LIMIT 1",
          )
          .get(a.id)
      : undefined;
  return {
    a,
    phase: row?.phase,
    ...(row?.phase === "diagnose" ? { afterProbe: afterProbe(database, id, a) } : {}),
    mode: row?.mode,
    waiting,
    clarified,
    ...(checkCard ? { checkCard } : {}),
  };
}
type ArrangementFlow = ReturnType<typeof arrangementFlow>;

function permitted(state: ArrangementFlow, name: string, args?: Record<string, unknown>) {
  if (!state) return name !== "propose_study";
  if (settlementDenial(state, name, args)) return false;
  const { a, phase, waiting, mode } = state;
  const started = a?.confirmed && !a.paused;
  if (name === "plan_init" || name === "show_scope") return false;
  if (
    started &&
    (a.mode === "paper-review" || a.mode === "explain") &&
    a.selected === "intro" &&
    (name === "next_question" || name === "record_question")
  )
    return false;
  if (mode === "paper-review" && name === "record_question") return false;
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
    if (!started || (a.selected === "intro" && mode === "paper-review") || phase === "settle")
      return false;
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
  if (state.checkCard && (questions.has(t.name) || t.name === "next_question")) return;
  if (t.name === "propose_study" && state.mode) {
    const schema = structuredClone(t.parameters) as {
      properties: { mode: { enum: string[]; description: string } };
    };
    schema.properties.mode = {
      ...schema.properties.mode,
      enum: [String(state.mode)],
      description: `本次只填 ${state.mode}。`,
    };
    return { ...t, parameters: schema };
  }
  if (t.name === "settle") {
    const schema = structuredClone(t.parameters) as {
      properties: { items: { items: { properties: Record<string, unknown> } } };
    };
    schema.properties.items.items.properties.responses = {
      type: "array",
      items: { type: "string" },
      description: "practice 仅填程序列出的未记录作答消息 ID，每次作答只用一次。",
    };
    return {
      ...t,
      parameters: schema,
      description:
        "只在有新增可评估教学内容时按目录给评估。只做摸底、专项练习、只批改、只讲原题或无新增证据时只总结。控件、引导和批改行不算练习。",
    };
  }
  if (state.a?.gradingId && !state.a.paused) {
    if (t.name === "find_points" || t.name === "exam_focus")
      return {
        ...t,
        description: "仅当批改表缺少讲解必需的资料时补查。优先使用所选题目的已有考点。",
      };
    if (t.name === "map_routes")
      return { ...t, description: "仅用于尚未记过的题。批改表中的原题不得重复建题。" };
    if (t.name === "coverage")
      return { ...t, description: "仅在学生另问掌握情况时按同层 id 查询。" };
    if (t.name === "open_probe")
      return { ...t, description: "仅在安排需要时用已有标注做单步检查。" };
  }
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
  if (t.name === "ask_confirm" && (!state.a?.confirmed || state.a.paused)) {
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
