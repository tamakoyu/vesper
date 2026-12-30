/**
 * 会话引擎的工具（plan.md 5.3，名字去掉了插件里的 kaoyan_ 前缀）。
 * 出控件的工具（open_question / ask_question / ask_confirm）是「终止」工具：调用后这一回合结束，等学生作答。
 */
import {
  ANSWER_RESULTS,
  type AnswerResult,
  DIAGNOSTIC_DRILLS,
  DRAW_FIGURE,
  FIGURE_SCHEMA,
  GAP_PATTERN,
  neighborsOf,
  newId,
  POINT_BY_ID,
  POINTS_BY_LEAF,
  pointsFor,
  topicMethods,
  topicScope,
  validateFigure,
} from "@vesper/core";
import {
  AnswersRepo,
  coverage,
  type Database,
  planEdges,
  planNodes,
  plans,
  questionCounts,
  questionDifficulty,
  questionPoints,
  questions,
  questionTags,
  readQuestionKnowledge,
  runSync,
  ScoreRepo,
  sessionPhases,
  sessions,
} from "@vesper/db";
import { and, asc, eq } from "drizzle-orm";
import { bankReference, matchReference } from "./bank-reference.ts";
import { isNoteTool, notesAllowed } from "./note-access.ts";
import { type NoteRequest, retrieveNotes } from "./note-retrieval.ts";
import { noteHistory, restrictedNote } from "./note-session.ts";
import { readableVault } from "./note-vault.ts";
import { choiceKey, ERROR_TYPES, logPaper, SUBJECTS } from "./paper-review.ts";
import { nextProbe } from "./probe.ts";
import { drillQuestion, kindOfType } from "./probe-budget.ts";
import { bankDenial, beforeCompose, nextQuestion, trainingDenial } from "./question-selection.ts";
import {
  arrangedRetest,
  buildScopeTools,
  currentScope,
  diagnosisProgress,
  pointDiagnostics,
  pointStats,
  prepareScopePlan,
  probePointIds,
  probeStopOutput,
  scopePointIds,
  scopeSession,
  statText,
  toolDegree,
  toolsOfLeaf,
} from "./scope.ts";
import { pointPriors } from "./scope-evidence.ts";
import { scoreProblem } from "./score-input.ts";
import {
  lastMessageAt,
  leafCatalog,
  levelsOf,
  previewSettlement,
  provenLeaves,
  resolveLeaf,
} from "./settle.ts";
import { repeatStepNotice, repeatsSolvedStep } from "./step-repeat.ts";
import { atomic } from "./study/study-days.ts";
import {
  advanceUnit,
  proposeStudy,
  readArrangement,
  supportsArrangement,
  unfinishedQuestion,
} from "./study-arrangement.ts";
import { studyDenial, studyFlow } from "./study-flow.ts";
import { latestAssessment, studySummary } from "./study-summary.ts";
import { tasksFor, updateTask } from "./study-tasks.ts";
import { checkInput } from "./tool-input.ts";
import {
  PHASE_NAMES,
  type Phase,
  type PlanView,
  SETTLE_LEVELS,
  type SessionEvent,
  type SettleItem,
  type SettleLevel,
  type ToolContext,
  type ToolDef,
  type ToolResult,
} from "./types.ts";
import { createWidget, gradeWidgetSync } from "./widgets.ts";

const PHASE_IDS = Object.keys(PHASE_NAMES) as Phase[];
const str = (v: unknown) => (typeof v === "string" ? v : "");
function failure(kind: "参数错误" | "没有结果" | "证据不足" | "不允许" | "版本过期", next: string) {
  return { isError: true, output: `【${kind}】${next}` };
}
const round1 = (n: number) => Math.round(n * 10) / 10;

/** 这次会话的科目（考点目录按它筛） */
async function sessionSubject(ctx: ToolContext) {
  const s = await ctx.database.db
    .select({ subject: sessions.subject })
    .from(sessions)
    .where(eq(sessions.id, ctx.sessionId))
    .get();
  return s?.subject ?? null;
}

/** 学生的笔记库位置，没有能读的返回 null */
async function vaultOf(ctx: ToolContext) {
  return readableVault(ctx.database) ?? null;
}

async function readMaterials(ctx: ToolContext, a: NoteRequest, search: boolean) {
  if (!a.cursor && !(search ? str(a.query) : str(a.path)).trim())
    return failure("参数错误", search ? "请给笔记关键词。" : "请给笔记路径。");
  const root = await vaultOf(ctx);
  if (!root) return failure("证据不足", "未设置或无法访问笔记库。按考纲或附件继续。");
  try {
    const strict = ctx.strictNote ?? restrictedNote(ctx.database, ctx.sessionId) ?? false;
    let request = search ? (a.cursor ? { cursor: a.cursor } : { query: str(a.query) }) : a;
    if (!search && a.offset && !a.version && a.path) {
      const version = noteHistory(ctx.database, ctx.sessionId, root).versionOf(a.path);
      if (version) request = { ...a, version };
    }
    return retrieveNotes(root, request, { budget: ctx.noteBudget ?? 1200, strict });
  } catch {
    return failure("不允许", "无法读取笔记，请检查库内路径和权限。");
  }
}

/** 某个考点现在的拾星视图（分值、得分、掌握度……） */
function leafViews(ctx: ToolContext) {
  const engine = new ScoreRepo(ctx.database).engine(ctx.now);
  const ev = engine.evaluate(ctx.now(), { detail: false });
  const all = ev.subjects.flatMap((s) =>
    s.modules.flatMap((m) => m.chapters.flatMap((c) => c.leaves)),
  );
  return { engine, get: (id: string) => all.find((l) => l.id === id) };
}
const clampD = (v: unknown) => Math.max(1, Math.min(5, Math.round(Number(v) || 3)));

type Row = Record<string, unknown>;

// 事务内只执行同步操作，拒绝返回也回滚。提交前不向界面暴露任何更新。
function writeTool(context: ToolContext, write: (ctx: ToolContext) => ToolResult): ToolResult {
  const events: SessionEvent[] = [];
  let rejected: ToolResult | undefined;
  try {
    const result = atomic(context.database.sqlite, () => {
      const r = write({ ...context, emit: (e) => events.push(e) });
      if (r.isError) {
        rejected = r;
        throw new Error("取消工具写入");
      }
      return r;
    });
    for (const e of events) context.emit(e);
    return result;
  } catch (err) {
    if (rejected) return rejected;
    throw err;
  }
}

/** 一回合里的所有工具。 */
/** 切换阶段：改会话、记一条阶段记录、推给界面（消息流里的「进入 X · 理由」） */
function enterPhase(ctx: ToolContext, phase: Phase, reason: string) {
  const at = new Date(ctx.now());
  runSync(
    ctx.database.sqlite,
    ctx.database.db
      .update(sessions)
      .set({ phase, updatedAt: at })
      .where(eq(sessions.id, ctx.sessionId)),
  );
  runSync(
    ctx.database.sqlite,
    ctx.database.db.insert(sessionPhases).values({
      id: newId(ctx.now()),
      sessionId: ctx.sessionId,
      phase,
      messageId: ctx.messageId,
      reason,
      at,
    }),
  );
  ctx.emit({ type: "phase", phase, reason });
}

export { sameAnswer } from "./paper-review.ts";

type Knowledge = ReturnType<typeof readQuestionKnowledge>[number];

/** 教学标注中某条解法用到这个细点（方法或前置）。 */
function routeUses(q: Knowledge, pointId: string) {
  return !!q.teaching?.parts.some((part) =>
    part.routes.some((r) => r.methods.includes(pointId) || r.requires.includes(pointId)),
  );
}

/** 学生实际采用的解法：记下其方法，以及只属于其他解法、这次没有证据的方法。 */
/** 控件对应题目的教学标注里，某一小问（默认第一问）的解法路线。 */
function teachingPart(database: Database, widgetId: string, partName?: string) {
  const row = database.sqlite
    .prepare("SELECT question_id FROM widgets WHERE id = ?")
    .get(widgetId) as { question_id: string | null } | undefined;
  if (!row?.question_id) return undefined;
  const [q] = readQuestionKnowledge(database.sqlite, { questionId: row.question_id });
  return partName ? q?.teaching?.parts.find((p) => p.part === partName) : q?.teaching?.parts[0];
}

/** 给 map_routes 记下的题库外的题补一条解法路线，返回新路线的序号；不是这类题或 id 不对时返回错误说明。 */
function appendRoute(
  database: Database,
  widgetId: string,
  route: { signal: string; methods: string[]; requires: string[] },
  partName?: string,
): number | string {
  const row = database.sqlite
    .prepare(
      `SELECT t.rowid AS rid, t.value FROM widgets w JOIN question_tags t ON t.question_id = w.question_id
        WHERE w.id = ? AND t.kind = 'routes' ORDER BY t.rowid DESC LIMIT 1`,
    )
    .get(widgetId) as { rid: number; value: string } | undefined;
  if (!row) return "这道题不是 map_routes 记下的题库外的题，学生的路线不在列表里时 route 填 0";
  const ids = [...(route.methods ?? []), ...(route.requires ?? [])];
  const bad = ids.filter((id) => !POINT_BY_ID.get(id));
  if (bad.length) return `这些不是目录里的细知识点 id：${bad.join("、")}`;
  const data = JSON.parse(row.value) as {
    parts: { part: string; routes: { signal: string; methods: string[]; requires: string[] }[] }[];
  };
  const part = partName ? data.parts.find((p) => p.part === partName) : data.parts[0];
  if (!part) return `没有小问 ${partName}`;
  part.routes.push({
    signal: str(route.signal),
    methods: route.methods ?? [],
    requires: route.requires ?? [],
  });
  database.sqlite
    .prepare("UPDATE question_tags SET value = ? WHERE rowid = ?")
    .run(JSON.stringify(data), row.rid);
  return part.routes.length;
}

function usedRoute(database: Database, widgetId: string, index: number, partName?: string) {
  const part = teachingPart(database, widgetId, partName);
  const route = part?.routes[index - 1];
  if (!part || !route) return undefined;
  const used = new Set([...route.methods, ...route.requires]);
  const skipped = [...new Set(part.routes.flatMap((r) => [...r.methods, ...r.requires]))].filter(
    (id) => !used.has(id),
  );
  return { part: part.part, index, signal: route.signal, methods: route.methods, skipped };
}

function questionProblem(a: {
  type: string;
  stem: string;
  answer: string;
  options?: { key: string; text: string }[];
}) {
  if (!a.stem.trim() || !a.answer.trim())
    return failure("参数错误", "stem、answer 期望非空文字，实际有空白。");
  const kind = kindOfType(str(a.type));
  if ((kind === "choice" || kind === "multi") && !(a.options?.length && a.options.length >= 2))
    return { output: "选择题要给至少两个选项", isError: true };
  if (kind === "choice" || kind === "multi") {
    const keys = (a.options ?? []).map((o) => String(o.key).trim().toUpperCase());
    const answer = choiceKey(a.answer);
    if (
      !answer ||
      (kind === "choice" && answer.length !== 1) ||
      ![...answer].every((k) => keys.includes(k)) ||
      new Set(keys).size !== keys.length ||
      !(a.options ?? []).every((o) => /^[A-E]$/.test(o.key) && str(o.text).trim())
    )
      return { output: "请检查选项编号、内容和答案：正确答案必须对应已列出的选项", isError: true };
  }
}
async function issueQuestion(
  ctx: ToolContext,
  a: {
    type: string;
    subject: string;
    stem: string;
    options?: { key: string; text: string }[];
    answer: string;
    analysis?: string;
    difficulty?: number;
    step?: boolean;
    retest?: boolean;
    topic?: string;
    pointIds?: string[];
    adaptedFrom?: string;
    bankSkip?: { id: string; reason: string }[];
    drill?: { id: string; stage: "probe" | "transfer" };
    originalId?: string;
    change?: string;
  },
) {
  const step = a.step === true;
  if (!step && !Number.isFinite(a.difficulty))
    return { output: "请填写难度档 difficulty（1–5）", isError: true };
  const invalid = questionProblem(a);
  if (invalid) return invalid;
  if (!a.drill) {
    const pending = beforeCompose(ctx, a);
    if (pending) return pending;
  }
  const kind = kindOfType(a.type);
  let provenance: { id: string; source: string; change: string } | undefined;
  if (a.originalId) {
    const [original] = readQuestionKnowledge(ctx.database.sqlite, {
      questionId: a.originalId,
    });
    if (!original || original.subject !== a.subject || !str(a.change).trim())
      return { output: "核对原题 id、科目，并写明保留考法与改动条件", isError: true };
    const book = ctx.database.sqlite
      .prepare("SELECT book FROM questions WHERE id=?")
      .get(original.id)?.book;
    provenance = {
      id: original.id,
      source:
        [[book, original.paper].filter(Boolean).join(" · "), original.number]
          .filter(Boolean)
          .join(" 第") || original.id,
      change: str(a.change).trim(),
    };
  }
  if (step && !a.retest && !ctx.stepGuard?.warned) {
    const setup = scopeSession(ctx.database, ctx.sessionId).setup;
    const arrangement = readArrangement(ctx.database, ctx.sessionId);
    if (
      !(setup?.version === 2 && setup.mode === "practice") &&
      arrangement?.mode !== "practice" &&
      repeatsSolvedStep(ctx, arrangement?.id ?? null, kind, a)
    ) {
      ctx.stepGuard ??= { warned: false };
      ctx.stepGuard.warned = true;
      return { output: repeatStepNotice, isError: true };
    }
  }
  return writeTool(ctx, (ctx) => {
    const at = new Date(ctx.now());
    const id = newId(ctx.now());
    runSync(
      ctx.database.sqlite,
      ctx.database.db.insert(questions).values({
        id,
        subject: str(a.subject) || "其他",
        source: "会话",
        type: str(a.type) || "解答",
        stem: str(a.stem),
        options: a.options?.length ? a.options : null,
        answer: str(a.answer),
        analysis: str(a.analysis) || null,
        answerSource: "AI",
        analysisSource: a.analysis ? "AI" : null,
        topics: a.topic ? [a.topic] : [],
        sessionId: ctx.sessionId,
        adaptedFrom: provenance
          ? { source: provenance.source, originalId: provenance.id, change: provenance.change }
          : str(a.adaptedFrom).trim()
            ? { source: str(a.adaptedFrom).trim() }
            : null,
        createdAt: at,
      }),
    );
    const difficulty = step ? null : clampD(a.difficulty);
    if (difficulty !== null) {
      runSync(
        ctx.database.sqlite,
        ctx.database.db
          .insert(questionDifficulty)
          .values({ questionId: id, level: difficulty, standard: 2, by: "ai", at }),
      );
      const pts = pointsFor(a.pointIds, str(a.subject), `${str(a.topic)} ${str(a.stem)}`);
      for (const p of pts)
        runSync(
          ctx.database.sqlite,
          ctx.database.db
            .insert(questionPoints)
            .values({ questionId: id, pointId: p, relation: "tested", at, by: "ai" })
            .onConflictDoNothing(),
        );
    }
    const widget = createWidget(
      ctx.database,
      {
        sessionId: ctx.sessionId,
        messageId: ctx.messageId,
        kind,
        questionId: id,
        payload: {
          stem: str(a.stem),
          ...(a.options?.length ? { options: a.options } : {}),
          ...(a.retest === true || a.drill?.stage === "transfer" ? { retest: true as const } : {}),
          ...(a.drill ? { drill: a.drill } : {}),
          ...(provenance ? { adaptation: provenance } : {}),
          source: provenance
            ? `改编自 ${provenance.source}`
            : a.adaptedFrom
              ? `改编自 ${a.adaptedFrom}`
              : "AI 出题",
          ...(difficulty === null ? { step: true } : { difficulty }),
        },
      },
      ctx.now(),
    );
    ctx.emit({ type: "widget", widget });
    return {
      output: a.drill
        ? { widgetId: widget.id, drill: a.drill, 题干: a.stem, 题源: provenance, 状态: "等待作答" }
        : `已出给学生（控件 ${widget.id}），等作答。`,
      terminal: true,
    };
  });
}

export function buildTools(): ToolDef[] {
  // biome-ignore lint/suspicious/noExplicitAny: 每个工具的参数类型不同，这里只是把它们放进同一个列表
  const tools: ToolDef<any>[] = [
    proposeStudy,
    /* ── 阶段 ── */
    {
      name: "set_phase",
      description: "切换会话阶段。学生会在消息流里看到「进入 X · 理由」。",
      parameters: {
        type: "object",
        properties: {
          phase: {
            type: "string",
            enum: PHASE_IDS,
            description:
              "diagnose 测底 / plan 计划 / teach 讲解 / practice 练习 / review 批改 / settle 结算",
          },
          reason: {
            type: "string",
            description: "一句话理由，给学生看，比如「已讲完用法，用填空检查能否独立应用」",
          },
        },
        required: ["phase", "reason"],
      },
      summary: (a: { phase: Phase }) => `进入${PHASE_NAMES[a.phase] ?? a.phase}`,
      run: async (ctx, a: { phase: Phase; reason: string }) => {
        if (!PHASE_IDS.includes(a.phase))
          return { output: `没有这个阶段：${a.phase}`, isError: true };
        if (a.phase !== "diagnose") {
          const active = ctx.database.sqlite
            .prepare("SELECT phase FROM sessions WHERE id=?")
            .get(ctx.sessionId);
          if (active?.phase === "diagnose") {
            const pending = await prepareScopePlan(ctx);
            if (pending) return pending;
          }
        }
        await enterPhase(ctx, a.phase, str(a.reason));
        return { output: `已进入${a.phase === "review" ? "批改" : PHASE_NAMES[a.phase]}阶段` };
      },
    },

    /* ── 题库 ── */
    {
      name: "bank_search",
      description:
        "按关键词、出处或细点查题库。只按 id 查时省略 query。返回题号、出处、题型、标签和作答次数。",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description:
              "关键词，比如「极坐标 二重积分」「间断点」；真题如「2014 数一 T5」「2006 数一 第8题（2）」",
          },
          subject: { type: "string", enum: SUBJECTS },
          source: { type: "string", enum: ["真题", "习题"], description: "不填两种都找" },
          pointId: {
            type: "string",
            description: "主考细知识点 id；可与 methodId 组合",
          },
          patternId: { type: "string", description: "bank_get 给出的考法 ID" },
          methodId: {
            type: "string",
            description:
              "用到此解法的题，方法可以只是一种可选解法；也包括教学标注里某条解法的方法或前置",
          },
          difficulty: {
            type: "integer",
            minimum: 1,
            maximum: 5,
            description: "优先接近此难度、做过次数少的题",
          },
          limit: { type: "number", description: "最多几道，默认 8，最多 20" },
        },
      },
      summary: (a: { query?: string; pointId?: string }) =>
        `在题库里找「${a.query || a.pointId?.split("#").pop() || ""}」`,
      run: async (
        ctx,
        a: {
          query?: string;
          subject?: string;
          source?: string;
          pointId?: string;
          patternId?: string;
          methodId?: string;
          difficulty?: number;
          limit?: number;
        },
      ) => {
        if (
          (a.query !== undefined && !str(a.query).trim()) ||
          (!str(a.query).trim() && ![a.pointId, a.methodId, a.patternId].some((v) => str(v).trim()))
        )
          return failure(
            "参数错误",
            "query 不能空，请填具体关键词或出处，如「定积分换元」。按 pointId、methodId 或 patternId 查时省略 query。",
          );
        if (
          [a.query, a.pointId, a.patternId, a.methodId].some(
            (v) => v !== undefined && typeof v !== "string",
          ) ||
          (a.limit !== undefined && !Number.isFinite(a.limit)) ||
          (a.difficulty !== undefined &&
            (!Number.isInteger(a.difficulty) || a.difficulty < 1 || a.difficulty > 5)) ||
          (a.subject !== undefined && !SUBJECTS.some((v) => v === a.subject)) ||
          (a.source !== undefined && !["真题", "习题"].includes(a.source))
        )
          return failure(
            "参数错误",
            "核对关键词、id、科目和来源。难度填 1–5 的整数，limit 填数字。",
          );
        const ref = bankReference(str(a.query));
        const { year, no, rest } = ref;
        const subject = a.subject ?? (year || no ? ref.subject : undefined);
        if (a.subject && ref.subject && ref.subject !== a.subject && (year || no))
          return failure("参数错误", "出处与 subject 冲突，请核对科目。");
        const where: string[] = ["q.source IN ('真题', '习题')"];
        const args: (string | number)[] = [];
        if (year) {
          where.push("(q.year=? OR (q.year IS NULL AND q.paper LIKE ?))");
          args.push(Number(year), `%${year}%`);
        }
        if (no && !year) where.push("q.number IS NOT NULL");
        if ((year || no) && !a.source) where.push("q.source='真题'");
        const viaTeaching = new Set<string>();
        const words = rest
          .split(/\s+/)
          .filter((w) => w && !/^[（()）,，]+$/.test(w))
          .slice(0, 5);
        const viaNeighbor = new Set<string>();
        const neighbors = a.pointId ? neighborsOf(a.pointId) : [];
        if (a.pointId || a.methodId || a.patternId) {
          const matches = readQuestionKnowledge(
            ctx.database.sqlite,
            a.subject ? { subject: a.subject } : {},
          ).filter(
            (q) =>
              (!a.pointId ||
                q.tested.includes(a.pointId) ||
                q.tested.some((id) => neighbors.includes(id))) &&
              (!a.methodId || q.methods.includes(a.methodId) || routeUses(q, a.methodId)) &&
              (!a.patternId || q.patterns.includes(a.patternId)),
          );
          for (const q of matches)
            if (a.methodId && !q.methods.includes(a.methodId)) viaTeaching.add(q.id);
          for (const q of matches)
            if (a.pointId && !q.tested.includes(a.pointId)) viaNeighbor.add(q.id);
          where.push("q.id IN (SELECT value FROM json_each(?))");
          args.push(JSON.stringify(matches.map((q) => q.id)));
        }
        if (!words.length && where.length === 1)
          return failure("参数错误", "请填关键词、细知识点 id 或出处（2014 数一 T5）。");
        if (!year || !no)
          for (const w of words) {
            where.push("(q.stem LIKE ? OR q.topics LIKE ? OR q.paper LIKE ?)");
            args.push(`%${w}%`, `%${w}%`, `%${w}%`);
          }
        if (subject) {
          where.push("q.subject = ?");
          args.push(subject);
        }
        if (a.source) {
          where.push("q.source = ?");
          args.push(a.source);
        }
        const limit = Math.max(1, Math.min(20, Math.trunc(Number(a.limit)) || 8));
        const order = a.difficulty ? "abs(coalesce(d.level, 9) - ?), done," : "done,";
        if (a.difficulty) args.push(clampD(a.difficulty));
        const rows = ctx.database.sqlite
          .prepare(
            `SELECT q.id, q.source, q.paper, q.year, q.subject, q.number, q.type, q.topics, d.level,
                    (SELECT count(*) FROM answer_events e WHERE e.question_id = q.id) AS done
               FROM questions q LEFT JOIN question_difficulty d ON d.question_id = q.id
              WHERE ${where.join(" AND ")} ORDER BY ${order} q.source, q.year DESC, q.id ${year || no ? "" : `LIMIT ${limit}`}`,
          )
          .all(...args) as Row[];
        const matches =
          year || no
            ? rows
                .map((row) => ({ row, rank: matchReference(ref, row) }))
                .filter((m) => m.rank)
                .sort((a, b) => b.rank - a.rank)
                .map((m) => m.row)
            : rows;
        if (!matches.length)
          return {
            output:
              "【没有结果】" +
              (year || no
                ? "没找到对应出处。核对卷别和题号，有题面可按原材料继续，出处待确认。"
                : "没有匹配题，请按已有资料继续。需要练习时可自编，不填出处。"),
          };
        const ambiguous =
          year && no && new Set(matches.map((r) => [r.subject, r.paper].join("/"))).size > 1;
        const hint = ambiguous
          ? "【证据不足】同年同号有多卷，请先核对卷别。\n"
          : ref.part
            ? `目标第 ${ref.part} 小问，整题需用 bank_get 核对小问。\n`
            : "";
        return {
          output:
            hint +
            matches
              .slice(0, limit)
              .map(
                (r) =>
                  `${r.id} · ${r.source} · ${r.paper ?? ""} 第${r.number ?? "?"}题 · ${r.type} · 难度 ${r.level ?? "?"} · 标签 ${JSON.parse(String(r.topics ?? "[]")).join("、")} · 做过 ${r.done} 次${viaTeaching.has(String(r.id)) ? " · 教学标注里某条解法用到" : ""}${viaNeighbor.has(String(r.id)) ? " · 主考是近邻细点" : ""}`,
              )
              .join("\n"),
        };
      },
    },
    {
      name: "bank_get",
      description:
        "看一道题库题的完整内容：题干、选项、标准答案、解析、细知识点。答案只给你自己看，不要原样念给学生。",
      parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      summary: () => "看了一道题",
      run: async (ctx, a: { id: string }) => {
        const q = await ctx.database.db
          .select()
          .from(questions)
          .where(eq(questions.id, str(a.id)))
          .get();
        if (!q)
          return { output: "没有这道题，请核对候选 id，缺原题时按已有材料继续。", isError: true };
        const [knowledge] = readQuestionKnowledge(ctx.database.sqlite, { questionId: q.id });
        const d = await ctx.database.db
          .select()
          .from(questionDifficulty)
          .where(eq(questionDifficulty.questionId, q.id))
          .get();
        return {
          output: {
            id: q.id,
            source: q.source,
            paper: q.paper,
            number: q.number,
            type: q.type,
            score: q.score,
            stem: q.stem,
            options: q.options,
            answer: q.answer,
            analysis: q.analysis,
            topics: q.topics,
            difficulty: d?.level ?? null,
            pointIds: knowledge?.tested ?? [],
            methodIds: knowledge?.methods ?? [],
            suggestedIds: knowledge?.suggested ?? [],
            classification: knowledge?.status,
            ...(knowledge?.parts.length ? { parts: knowledge.parts } : {}),
            teaching: knowledge?.teaching,
            patternIds: knowledge?.patterns ?? [],
            needsReview: knowledge?.needsReview,
          },
        };
      },
    },

    /* ── 控件（终止：调用后这一回合结束，等学生作答） ── */
    {
      name: "open_question",
      description: "发一道已核对的题库题，等待学生作答。",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string", description: "核对后的候选题 id" },
          retest: { type: "boolean", description: "无提示复验填 true" },
        },
        required: ["id"],
      },
      summary: () => "从题库取了一道题",
      run: async (ctx, a: { id: string; retest?: boolean }) => {
        const q = await ctx.database.db
          .select()
          .from(questions)
          .where(eq(questions.id, str(a.id)))
          .get();
        if (!q)
          return { output: "没有这道题，请核对候选 id，缺原题时按已有材料继续。", isError: true };
        const d = await ctx.database.db
          .select()
          .from(questionDifficulty)
          .where(eq(questionDifficulty.questionId, q.id))
          .get();
        const source =
          `${q.source} · ${[q.book, q.paper].filter(Boolean).join(" · ")}${q.number ? ` 第 ${q.number} 题` : ""}`.trim();
        const widget = await createWidget(
          ctx.database,
          {
            sessionId: ctx.sessionId,
            messageId: ctx.messageId,
            kind: kindOfType(q.type),
            questionId: q.id,
            payload: {
              stem: q.stem,
              ...(a.retest === true ? { retest: true as const } : {}),
              ...(q.options?.length ? { options: q.options } : {}),
              source,
              ...(d ? { difficulty: d.level } : {}),
            },
          },
          ctx.now(),
        );
        ctx.emit({ type: "widget", widget });
        return { output: `已出给学生（控件 ${widget.id}），等作答。`, terminal: true };
      },
    },
    {
      name: "ask_question",
      description: "发小步、改编题或自编题。正式题优先 open_question。返回未发题时先核对候选。",
      parameters: {
        type: "object",
        properties: {
          type: { type: "string", enum: ["单选", "多选", "填空", "解答"] },
          subject: { type: "string", enum: SUBJECTS },
          stem: { type: "string", description: "题干，公式用 LaTeX" },
          options: {
            type: "array",
            items: {
              type: "object",
              properties: { key: { type: "string" }, text: { type: "string" } },
              required: ["key", "text"],
            },
            description: "单选 / 多选的选项，key 用 A B C D",
          },
          answer: {
            type: "string",
            description: "选择写字母（多选 AC），填空写结果，解答写全题干要求的过程和结果",
          },
          analysis: { type: "string", description: "解析，按「解题过程怎么写」" },
          difficulty: {
            type: "integer",
            minimum: 1,
            maximum: 5,
            description: "难度档 1–5，普通题必填",
          },
          retest: { type: "boolean", description: "无提示复验填 true，专项不占正式题数" },
          step: {
            type: "boolean",
            description:
              "「你来一步」填 true，只考一个判断。可用解答题写关键一行或拍照。正式题省略。",
          },
          topic: { type: "string", description: "考点，学生看得懂的说法" },
          pointIds: {
            type: "array",
            items: { type: "string" },
            description: "细知识点 id（只用见过的）",
          },
          originalId: { type: "string", description: "改编自题库题时填原题 id" },
          change: { type: "string", description: "原题的局限、保留的考法与实际改动" },
          bankSkip: {
            type: "array",
            maxItems: 3,
            description: "仅在每道候选都不能直接用也无法改编时，逐题说明教学原因。",
            items: {
              type: "object",
              properties: { id: { type: "string" }, reason: { type: "string", minLength: 1 } },
              required: ["id", "reason"],
            },
          },
          adaptedFrom: { type: "string", description: "改编自哪道题，比如「2023 数一 T11」" },
        },
        required: ["type", "subject", "stem", "answer"],
      },
      summary: (a: { type: string }) => `准备${a.type}题`,
      run: issueQuestion,
    },
    {
      name: "map_routes",
      description:
        "记录需要独立作答的题库外原题。先完整解出，按小问列主考细点和各条合理解法的识别信号、方法和必要前置。只用目录里的 id，每问给 1–2 个主考细点和至少一条解法，对不上时整题不写入。返回本会话的题目 id。",
      parameters: {
        type: "object",
        properties: {
          subject: { type: "string", enum: ["数学", "408"] },
          type: { type: "string", enum: ["单选", "多选", "填空", "解答"] },
          stem: { type: "string", description: "题面原文（照片里的题照抄成文字，公式用 LaTeX）" },
          options: {
            type: "array",
            items: {
              type: "object",
              properties: { key: { type: "string" }, text: { type: "string" } },
              required: ["key", "text"],
            },
          },
          answer: { type: "string", description: "你独立解出的答案" },
          analysis: { type: "string", description: "你的完整解答过程" },
          parts: {
            type: "array",
            description: "每个小问一项；不分小问写一项，part 填「整题」",
            items: {
              type: "object",
              properties: {
                part: { type: "string" },
                targets: {
                  type: "array",
                  items: { type: "string" },
                  description: "这一问要检验的细知识点 id，通常 1 个，最多 2 个",
                },
                routes: {
                  type: "array",
                  description: "每条合理解法一项，至少一条",
                  items: {
                    type: "object",
                    properties: {
                      signal: { type: "string", description: "看到什么特征会想到这条路" },
                      methods: { type: "array", items: { type: "string" } },
                      requires: { type: "array", items: { type: "string" } },
                      steps: { type: "array", items: { type: "string" } },
                    },
                    required: ["signal", "methods", "requires"],
                  },
                },
              },
              required: ["part", "targets", "routes"],
            },
          },
        },
        required: ["subject", "type", "stem", "answer", "analysis", "parts"],
      },
      summary: () => "把这道题的解法对到考点",
      run: async (
        ctx,
        a: {
          subject: string;
          type: string;
          stem: string;
          options?: { key: string; text: string }[];
          answer: string;
          analysis: string;
          parts: {
            part: string;
            targets: string[];
            routes: { signal: string; methods: string[]; requires: string[]; steps?: string[] }[];
          }[];
        },
      ) => {
        const subject = str(a.subject);
        const invalid = questionProblem(a);
        if (invalid) return invalid;
        if (!a.analysis.trim()) return failure("参数错误", "analysis 期望完整解答，实际为空。");
        const parts = a.parts;
        if (!parts.length) return failure("参数错误", "parts 期望至少一个小问，实际为 0 个。");
        const issues = parts.flatMap((p, i) => {
          const errors: string[] = [];
          if (!p.part.trim()) errors.push("part 为空");
          if (!p.targets.length || p.targets.length > 2)
            errors.push(`targets 需要 1–2 个主考细点，实际 ${p.targets.length} 个`);
          if (!p.routes.length || p.routes.some((r) => !r.signal.trim()))
            errors.push("routes 至少一条解法，signal 不能为空");
          const bad = [
            ...p.targets,
            ...p.routes.flatMap((r) => [...r.methods, ...r.requires]),
          ].filter((id) => POINT_BY_ID.get(id)?.subject !== subject);
          if (bad.length)
            errors.push(`不是${subject}目录里的细知识点 id：${[...new Set(bad)].join("、")}`);
          return errors.length ? [`parts[${i}]（${p.part}）${errors.join("，")}`] : [];
        });
        if (issues.length) return failure("参数错误", `${issues.join("。")}。整题未写入。`);
        return writeTool(ctx, (ctx) => {
          const at = new Date(ctx.now());
          const id = newId(ctx.now());
          runSync(
            ctx.database.sqlite,
            ctx.database.db.insert(questions).values({
              id,
              subject,
              source: "会话",
              type: str(a.type) || "解答",
              stem: str(a.stem),
              options: a.options?.length ? a.options : null,
              answer: str(a.answer),
              analysis: str(a.analysis) || null,
              answerSource: "AI",
              analysisSource: "AI",
              topics: [],
              sessionId: ctx.sessionId,
              createdAt: at,
            }),
          );
          for (const t of new Set(parts.flatMap((p) => p.targets)))
            runSync(
              ctx.database.sqlite,
              ctx.database.db
                .insert(questionPoints)
                .values({ questionId: id, pointId: t, relation: "tested", at, by: "ai" })
                .onConflictDoNothing(),
            );
          runSync(
            ctx.database.sqlite,
            ctx.database.db.insert(questionTags).values({
              questionId: id,
              kind: "routes",
              value: JSON.stringify({
                parts: parts.map((p) => ({
                  part: str(p.part) || "整题",
                  targets: p.targets,
                  routes: p.routes.map((r) => ({
                    signal: str(r.signal),
                    methods: r.methods ?? [],
                    requires: r.requires ?? [],
                    ...(r.steps?.length ? { steps: r.steps } : {}),
                  })),
                })),
              }),
            }),
          );
          const name = (x: string) => POINT_BY_ID.get(x)?.name ?? x;
          return {
            output: {
              题目id: id,
              解法: parts.map((p) => ({
                小问: p.part,
                主考: p.targets.map(name),
                路线: p.routes.map(
                  (r, i) =>
                    `${i + 1}. ${r.signal}（方法：${r.methods.map(name).join("、") || "—"}）`,
                ),
              })),
              下一步: studyFlow(ctx.database, ctx.sessionId)
                ? "先讲清主考细点，讲过后才可用 open_question 检查。判分时 route 填学生走的第几条。"
                : "需要独立作答时用 open_question，判分按实际路线填 route",
            },
          };
        });
      },
    },
    {
      name: "open_probe",
      description:
        "用已有标注的单步题或迁移题。stage=probe 隔离错因，stage=transfer 无提示复验。原单步题讲后重做记为提示后做对。",
      parameters: {
        type: "object",
        properties: {
          originalId: { type: "string" },
          drillId: { type: "string" },
          stage: { type: "string", enum: ["probe", "transfer"] },
        },
        required: ["drillId", "stage"],
      },
      summary: (a: { stage: string }) =>
        a.stage === "transfer" ? "无提示复验" : "针对错因出单步题",
      run: async (
        ctx,
        a: { originalId?: string; drillId: string; stage: "probe" | "transfer" },
      ) => {
        const drill = DIAGNOSTIC_DRILLS.find((d) => d.id === a.drillId);
        const selfMade = drill?.patternId === GAP_PATTERN;
        const [q] = selfMade
          ? []
          : readQuestionKnowledge(ctx.database.sqlite, { questionId: str(a.originalId) });
        if (
          !drill ||
          (!selfMade && q?.teaching?.id !== drill.patternId) ||
          !["probe", "transfer"].includes(a.stage)
        )
          return { output: "核对原题 ID、该题支持的 drillId 和阶段", isError: true };
        // 本次会话出过这道单步题却还没做对：先讲解，再出同一单步题，做对后才复验
        if (a.stage === "transfer") {
          const probes = (
            ctx.database.sqlite
              .prepare(
                `SELECT state FROM widgets WHERE session_id = ?
                   AND json_extract(payload, '$.drill.id') = ? AND json_extract(payload, '$.drill.stage') = 'probe'`,
              )
              .all(ctx.sessionId, drill.id) as { state: string | null }[]
          ).map((r) => (JSON.parse(r.state ?? "null") as { result?: string } | null)?.result);
          if (probes.length && !probes.some((r) => r === "correct" || r === "hinted"))
            return {
              output:
                "这道单步题学生还没做对。按当前流程讲清卡点。若仍需补强，用 stage=probe 重做原单步题。",
              isError: true,
            };
        }
        return issueQuestion(ctx, {
          ...drill[a.stage],
          type: drillQuestion.type,
          subject: q?.subject ?? (drill as { subject?: string }).subject ?? "数学",
          pointIds: [drill.pointId],
          topic: drill.point,
          difficulty: a.stage === "probe" ? drillQuestion.difficulty : 3,
          ...(q ? { originalId: q.id, change: drill[a.stage].change } : {}),
          drill: { id: drill.id, stage: a.stage },
        });
      },
    },
    {
      name: DRAW_FIGURE,
      description:
        "画一张图帮学生看懂：函数图像、积分区域、几何意义、数列趋势、概率区域、矩阵和逆序对，或 408 的树、图、链表。只写图形描述，不写 HTML 或 SVG。画完在正文里告诉他看图上哪里。不是终止工具。",
      parameters: {
        type: "object",
        properties: {
          figure: {
            ...FIGURE_SCHEMA,
            description:
              "用 + - * / ^ 和括号写表达式。支持 sin cos tan cot sec csc arcsin arccos arctan sinh cosh tanh exp ln log sqrt abs sgn floor。log 是常用对数，ln 是自然对数。",
          },
          caption: { type: "string", maxLength: 240, description: "一句话说图上看什么。" },
        },
        required: ["figure", "caption"],
      },
      summary: () => "画了图",
      run: async (ctx, a: { figure: unknown; caption: string }) => {
        if ((ctx.figureCount?.() ?? 0) >= 3)
          return { output: "一条回复最多画 3 张图", isError: true };
        const caption = str(a?.caption).replace(/\s+/g, " ").trim();
        if (!caption || caption.length > 240)
          return { output: "caption 必须用 1–240 个字符说明图上看什么", isError: true };
        try {
          const figure = validateFigure(a.figure, caption);
          return { output: `已画出：${caption}`, figure: { type: "figure", figure, caption } };
        } catch (error) {
          return { output: (error as Error).message, isError: true };
        }
      },
    },
    {
      name: "ask_confirm",
      description: "请学生做必要的选择，给 1–3 个具体选项，推荐项放第一。不要让学生自报听懂。",
      parameters: {
        type: "object",
        properties: {
          question: { type: "string" },
          options: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 3 },
          explain: { type: "boolean", description: "旧控件兼容字段，省略。" },
        },
        required: ["question", "options"],
      },
      summary: () => "问了一个确认问题",
      run: async (ctx, a: { question: string; options: string[]; explain?: boolean }) => {
        const flow = studyFlow(ctx.database, ctx.sessionId);
        if (flow && (flow.planned || !supportsArrangement(ctx.database, ctx.sessionId))) {
          // 确认控件没有答案字段，也不能让模型把题目伪装成确认。
          a =
            flow.phase === "plan"
              ? { question: "就按这个计划开始吗？", options: ["就按这个来", "调整计划"] }
              : { question: "接下来怎么安排？", options: ["换一个点", "今天先到这，结算"] };
        }
        const opts = (a.options ?? []).map(str).filter(Boolean).slice(0, 3);
        if (!opts.length) return { output: "至少给一个选项", isError: true };
        const widget = await createWidget(
          ctx.database,
          {
            sessionId: ctx.sessionId,
            messageId: ctx.messageId,
            kind: "confirm",
            questionId: null,
            payload: {
              stem: str(a.question),
              ...(a.explain === true ? { explain: true } : {}),
              options: opts.map((text, i) => ({ key: String.fromCharCode(65 + i), text })),
            },
          },
          ctx.now(),
        );
        ctx.emit({ type: "widget", widget });
        return { output: `已问学生（控件 ${widget.id}），等回答。`, terminal: true };
      },
    },

    logPaper,

    /* ── 考点：考得多不多、学得怎样、讲过没有 ── */
    {
      name: "exam_focus",
      description:
        "补查专题、章或计分考点。默认给分组、重点、细知识点完整 id 和标注缺口，detail=true 展开频次、作答和方法。不填 point 看科目优先项。",
      parameters: {
        type: "object",
        properties: {
          point: { type: "string", description: "专题、章名、计分考点名或 id" },
          subject: { type: "string", enum: SUBJECTS },
          detail: { type: "boolean" },
        },
      },
      summary: (a: { point?: string }) =>
        a.point ? `看了考法 · ${a.point}` : "看了该先学哪些考点",
      run: async (ctx, a: { point?: string; subject?: string; detail?: boolean }) => {
        if (
          (a.point !== undefined && !str(a.point).trim()) ||
          (a.subject !== undefined && !SUBJECTS.some((s) => s === a.subject)) ||
          (a.detail !== undefined && typeof a.detail !== "boolean")
        )
          return failure("参数错误", "请核对科目、范围名称和 detail 布尔值。");
        const subject = str(a.subject) || (await sessionSubject(ctx));
        const cat = leafCatalog(ctx.database, subject);
        const { engine, get } = leafViews(ctx);
        if (a.point) {
          const candidates = (subject ? [subject] : ["数学", "408"])
            .map((s) => topicScope(s, str(a.point)))
            .filter((t) => t.choices.length || t.leaves.length);
          if (candidates.length > 1) return failure("证据不足", "跨科目同名，请指定 subject。");
          const leaf = resolveLeaf(
            cat,
            candidates[0]?.leaves.length === 1
              ? (candidates[0].leaves[0]?.id ?? str(a.point))
              : str(a.point),
          );
          const scope = candidates[0] ?? topicScope(leaf?.subject ?? "", leaf?.id ?? "");
          if (scope.choices.length && !scope.leaves.length)
            return {
              output: {
                类别: "证据不足",
                范围选项: scope.choices,
                下一步: "根据学生原话选一个范围，仍有歧义再确认。",
              },
            };
          if (!a.detail && scope.points.length) {
            const bank = readQuestionKnowledge(ctx.database.sqlite, {
              subject: scope.points[0]?.subject ?? "",
            });
            const counts = questionCounts(bank);
            const freq = engine.pointFreq();
            const learning = !!studyFlow(ctx.database, ctx.sessionId);
            const gaps = scope.points.filter((p) => !counts.tested.has(p.id));
            const top = scope.points
              .filter((p) => freq.get(p.id))
              .sort((a, b) => (freq.get(b.id) ?? 0) - (freq.get(a.id) ?? 0))
              .slice(0, 4);
            return {
              output: {
                专题: a.point,
                分组: scope.leaves.map((l) => ({
                  id: l.id,
                  细点数: POINTS_BY_LEAF.get(l.id)?.length,
                  真题题数: get(l.id)?.realCount ?? null,
                  分值: get(l.id) ? round1(get(l.id)?.points ?? 0) : null,
                })),
                近期重点: top.map((p) => [p.name, freq.get(p.id)]),
                缺主考标注数: gaps.length,
                细知识点: scope.points.map(({ id }) => {
                  if (counts.tested.has(id)) return { id };
                  const diag = learning ? undefined : pointDiagnostics(bank, id);
                  return {
                    id,
                    缺主考标注: true,
                    单步诊断: diag?.drills.length
                      ? diag.drills.map(({ drillId, originalId }) => ({ drillId, originalId }))
                      : undefined,
                    缺口核查: diag?.review?.split("：")[0],
                  };
                }),
              },
            };
          }
          if (scope.leaves.length > 1) {
            const learning = !!studyFlow(ctx.database, ctx.sessionId);
            const bank = readQuestionKnowledge(ctx.database.sqlite, {
              subject: scope.points[0]?.subject ?? "",
            });
            const counts = questionCounts(bank);
            const stats = pointStats(
              ctx.database,
              scope.points.map((p) => p.id),
            );
            const freq = engine.pointFreq();
            return {
              output: {
                专题: a.point,
                相关解法候选: topicMethods(scope.points.map((p) => p.id)),
                细知识点: scope.points.map((p) => {
                  const tested = counts.tested.get(p.id) ?? 0;
                  const diag = learning || tested ? undefined : pointDiagnostics(bank, p.id);
                  return {
                    id: p.id,
                    考点: p.leaf,
                    名称: p.name,
                    主考题数: tested,
                    方法题数: counts.methods.get(p.id) ?? 0,
                    近年真题考到: freq.get(p.id) ?? 0,
                    学生做过: statText(stats.get(p.id)),
                    ...(diag?.drills.length ? { 单步诊断: diag.drills } : {}),
                    ...(diag?.roles.length ? { 教学草稿中作为: diag.roles } : {}),
                    ...(diag?.review ? { 缺口核查: diag.review } : {}),
                  };
                }),
              },
            };
          }
          if (!leaf) return { output: "【没有结果】未匹配考纲范围，按现有材料继续，考频待核实。" };
          const v = get(leaf.id);
          const freq = engine.pointFreq();
          // 学生在每个细知识点上的作答（按题目归到的细知识点算），用来看哪些还没测到
          const own = POINTS_BY_LEAF.get(leaf.id) ?? [];
          const bank = readQuestionKnowledge(ctx.database.sqlite, { subject: leaf.subject });
          const tools = toolsOfLeaf(ctx.database, leaf.id, bank);
          const stats = pointStats(ctx.database, [
            ...own.map((p) => p.id),
            ...tools.map((t) => t.id),
          ]);
          const counts = questionCounts(bank);
          const degree = toolDegree(ctx.database, leaf.subject, bank);
          const pts = own
            .map((p) => ({
              细知识点: p.name,
              id: p.id,
              主考题数: counts.tested.get(p.id) ?? 0,
              缺主考标注: !counts.tested.has(p.id),
              近年真题考到: freq.get(p.id) ?? 0,
              通用度: degree.get(p.id) ?? 0,
              学生做过: statText(stats.get(p.id)),
            }))
            .sort((x, y) => y.近年真题考到 - x.近年真题考到);
          // 做这个考点的题要用到的别的知识点（公式、前置方法）：本身可能不常单独考，但做不出来就卡住
          const uses = tools.map((t) => ({
            细知识点: t.id.split("#").pop(),
            id: t.id,
            考点: t.id.split("#")[0]?.split("/").pop(),
            同题次数: t.n,
            其中标为解法的题数: t.method,
            学生做过: statText(stats.get(t.id)),
          }));
          return {
            output: {
              考点: `${leaf.chapter} · ${leaf.name}`,
              id: leaf.id,
              分值: v ? round1(v.points) : null,
              真题题数: v?.realCount ?? null,
              细知识点: pts,
              要用到的别的知识点: uses,
            },
          };
        }
        const rows = cat.leaves
          .map((l) => ({ l, v: get(l.id) }))
          .filter((x) => (x.v?.points ?? 0) > 0)
          .map((x) => ({
            考点: `${x.l.chapter} · ${x.l.name}`,
            id: x.l.id,
            分值: round1(x.v?.points ?? 0),
            现在得分: round1(x.v?.score ?? 0),
            还能拿: round1((x.v?.points ?? 0) - (x.v?.score ?? 0)),
          }))
          .sort((x, y) => y.还能拿 - x.还能拿)
          .slice(0, 12);
        return { output: { 科目: subject ?? "全部", 建议先学: rows } };
      },
    },
    {
      name: "coverage",
      description: "批量查询同层掌握情况。章和专题用 exam_focus。",
      parameters: {
        type: "object",
        properties: {
          point: { type: "string", description: "旧单查，仅计分考点名或 id" },
          level: {
            type: "string",
            enum: ["leaf", "point"],
            description: "leaf 计分考点（默认），point 细知识点",
          },
          ids: { type: "array", items: { type: "string" }, description: "同层完整 id，细点含 #" },
        },
      },
      summary: (a: { point?: string; ids?: string[] }) =>
        `看了掌握情况 · ${a.point || `${a.ids?.length ?? 0} 项`}`,
      run: async (ctx, a: { point?: string; ids?: string[]; level?: string }) => {
        if (
          (a.point !== undefined && a.ids !== undefined) ||
          (a.level !== undefined && !["leaf", "point"].includes(a.level)) ||
          (a.ids !== undefined && !Array.isArray(a.ids))
        )
          return failure("参数错误", "单查填 point，批量填 ids 和 level。");
        const values = a.ids ?? [a.point ?? ""];
        if (!values.length || values.some((v) => !str(v).trim()))
          return failure("参数错误", "请给 point 或非空 ids 数组。");
        const subject = await sessionSubject(ctx);
        const ids = [...new Set(values.map((v) => v.trim()))];
        if (a.level === "point") {
          if (
            ids.some(
              (id) => !POINT_BY_ID.has(id) || (subject && POINT_BY_ID.get(id)?.subject !== subject),
            )
          )
            return failure(
              "参数错误",
              "level=point 只接受本科目含 # 的细知识点完整 id，用 find_points 核对。",
            );
          const priors = pointPriors(
            ctx.database,
            ids,
            ctx.now(),
            scopeSession(ctx.database, ctx.sessionId).setup?.depth,
          );
          return { output: { 层级: "细知识点", 掌握依据: priors } };
        }
        const cat = leafCatalog(ctx.database, subject);
        const leaves = [];
        for (const id of ids) {
          if (id.includes("#")) return failure("参数错误", "细知识点请传 level=point 和 ids。");
          const scopes = (subject ? [subject] : ["数学", "408"]).map((s) => topicScope(s, id));
          const options = scopes.flatMap((s) => s.choices);
          const group = scopes.flatMap((s) => s.leaves);
          if (group.length > 1)
            return failure(
              "参数错误",
              `point 一次只看一个考点。整章或专题改用 exam_focus，或批量查 ${JSON.stringify({ level: "leaf", ids: group.map((l) => l.id) })}`,
            );
          if (options.length)
            return failure("证据不足", `范围有歧义，用 exam_focus 核对：${options.join("、")}`);
          const leaf = resolveLeaf(cat, group[0]?.id ?? id);
          if (!leaf)
            return failure("没有结果", `找不到「${id}」，请用 exam_focus 核对计分考点 id。`);
          leaves.push(leaf);
        }
        const views = leafViews(ctx);
        const records = ctx.database.sqlite
          .prepare(
            "SELECT point_id,status,count(*) AS n,max(at) AS last FROM coverage WHERE point_id IN (SELECT value FROM json_each(?)) GROUP BY point_id,status",
          )
          .all(JSON.stringify(leaves.map((l) => l.id))) as {
          point_id: string;
          status: string;
          n: number;
          last: number;
        }[];
        const rows = leaves.map((leaf) => {
          const v = views.get(leaf.id);
          const taught = records.filter((r) => r.point_id === leaf.id);
          return {
            考点: `${leaf.chapter} · ${leaf.name}`,
            id: leaf.id,
            得分: v ? `${round1(v.score)} / ${round1(v.points)}` : "没有分值",
            掌握度: v ? `${Math.round(v.m * 100)}%` : null,
            作答记录: v?.n ?? 0,
            该复习: !!v?.due,
            最近一次: v?.last ?? null,
            讲过: taught.map(
              (t) =>
                `${t.status} ${t.n} 次（最近 ${new Date(t.last).toLocaleDateString("zh-CN")}）`,
            ),
          };
        });
        return { output: a.point && rows[0] ? rows[0] : { 层级: "计分考点", 考点: rows } };
      },
    },
    {
      name: "mark_taught",
      description:
        "记录有考纲依据的进度。只填已有完整考点 id，没有就不调用。讲过用 taught，独立练过用 practiced，跳过用 skipped。小步不算独立练过。",
      parameters: {
        type: "object",
        properties: {
          point: {
            type: "string",
            description:
              "完整考点 id，复制细点 id 中 # 前的完整路径。不要填题名、方法名或自拟名称。",
          },
          status: { type: "string", enum: ["taught", "practiced", "skipped"] },
          note: { type: "string", description: "一句话：讲了什么" },
        },
        required: ["point", "status"],
      },
      summary: (a: { point: string; status: string }) =>
        `记下${{ taught: "讲过", practiced: "练过", skipped: "跳过" }[a.status] ?? "讲过"} · ${a.point}`,
      run: async (ctx, a: { point: string; status: string; note?: string }) => {
        const subject = await sessionSubject(ctx);
        const cat = leafCatalog(ctx.database, subject);
        const leaf = resolveLeaf(cat, str(a.point));
        if (!leaf)
          return {
            output:
              "【参数错误】找不到考点，请复制已有细点 id 中 # 前的完整路径。没有就跳过记录，按本次任务继续。",
            isError: true,
          };
        const status = ["taught", "practiced", "skipped"].includes(a.status) ? a.status : "taught";
        await ctx.database.db
          .insert(coverage)
          .values({
            id: newId(ctx.now()),
            pointId: leaf.id,
            status,
            question: str(a.note) || null,
            sessionId: ctx.sessionId,
            at: new Date(ctx.now()),
          })
          .run();
        return { output: `已记下：${leaf.name}（${status}）` };
      },
    },

    /* ── 笔记库（学生的 Obsidian 仓库） ── */
    {
      name: "notes_search",
      description:
        "先用已有原文，缺条件才按关键词查学科笔记。返回带出处的原文块，拿到就讲，没有依据不说笔记有记载。查计划、模板、规范时用对应名称加冒号作前缀。",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "关键词" },
          cursor: { type: "string", description: "续读时只传上次返回的 cursor" },
        },
      },
      summary: (a: NoteRequest) => (a.cursor ? "续读笔记" : `在笔记里找「${a.query}」`),
      run: (ctx, a: NoteRequest) => readMaterials(ctx, a, true),
    },
    {
      name: "notes_read",
      description:
        "先用已有原文，缺条件才按路径读。query 定位原文，本篇证据不足时补同章，scope=file 只看本篇，heading 限本节。拿到就讲，没有依据不说笔记有记载。只传 path 读全文，续读传 cursor 或 version 和 nextOffset 对应的 offset。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          query: { type: "string", description: "原文关键词" },
          heading: { type: "string", description: "标题或父标题 / 子标题，不含 # 前缀" },
          scope: { type: "string", enum: ["file", "chapter"] },
          cursor: { type: "string" },
          offset: { type: "integer", minimum: 0 },
          version: { type: "string" },
          index: { type: "boolean", description: "分页查全部标题和标记位置" },
        },
      },
      summary: (a: NoteRequest) =>
        a.cursor ? "续读笔记" : `读了笔记 · ${str(a.path).replace(/\.md$/, "")}`,
      run: (ctx, a: NoteRequest) => readMaterials(ctx, a, false),
    },

    /* ── 结算 ── */
    {
      name: "settle",
      description:
        "结算这次会话：按计分考点给评估（考点用结算阶段目录里的编号 K…），学生看到结算表，确认前可以改，确认后计入拾星。调用后这一回合结束。逐题记过的题（控件里做的、批改表里的）不要算进来。「你来一步」的作答也不要作为结算评估的依据。",
      parameters: {
        type: "object",
        properties: {
          summary: {
            type: "string",
            description: "一两句说明学到什么、哪里还弱，不重复正文",
          },
          items: {
            type: "array",
            items: {
              type: "object",
              properties: {
                point: { type: "string", description: "考点编号（目录里的 K…），也可以写考点 id" },
                kind: {
                  type: "string",
                  enum: ["taught", "practice"],
                  description: "taught 只听了讲解；practice 有没逐题记过的练习（口头做的题等）",
                },
                result: {
                  type: "string",
                  enum: SETTLE_LEVELS,
                  description: "没懂 / 勉强 / 基本会 / 熟练；taught 最高到基本会",
                },
                n: { type: "number", description: "practice：没逐题记过的题有几道" },
                level: { type: "number", description: "practice：这些题的典型难度档 1–5" },
                note: { type: "string", description: "一句具体的评价：会了什么、还差什么" },
              },
              required: ["point", "kind", "result", "note"],
            },
          },
        },
        required: ["summary", "items"],
      },
      summary: (a: { items?: { point?: unknown }[] }) =>
        `给出结算 · ${new Set((a.items ?? []).map((x) => String(x?.point ?? ""))).size} 个考点`,
      run: async (
        ctx,
        a: {
          summary: string;
          items: {
            point: string;
            kind: string;
            result: string;
            n?: number;
            responses?: string[];
            level?: number;
            note?: string;
          }[];
        },
      ) => {
        const s = await ctx.database.db
          .select()
          .from(sessions)
          .where(eq(sessions.id, ctx.sessionId))
          .get();
        if (!s) return { output: "会话不存在", isError: true };
        const closing = studySummary(ctx.database, ctx.sessionId);
        const brief = async () => {
          if (closing && s.phase !== "settle") {
            if (s.phase === "diagnose") {
              const pending = await prepareScopePlan(ctx);
              if (pending) return pending;
            }
            await enterPhase(ctx, "settle", "简短总结");
          }
          return { output: "没有新增可评估内容，按程序收尾数据简报。不要再次调用 settle。" };
        };
        if (!a.items?.length || (closing && !closing.evidence)) return brief();
        const prior = closing ? latestAssessment(ctx.database, ctx.sessionId) : undefined;
        const evidence = new Set(prior?.payload?.settle?.evidence ?? []);
        const cat = leafCatalog(ctx.database, s.subject);
        const items: SettleItem[] = [];
        const ai: SettleLevel[] = [];
        const unknown: string[] = [];
        const dup: string[] = [];
        const proven = provenLeaves(ctx.database, ctx.sessionId);
        const lowered: string[] = [];
        for (const it of a.items ?? []) {
          const leaf = resolveLeaf(cat, str(it.point));
          if (!leaf) {
            unknown.push(str(it.point));
            continue;
          }
          if (items.some((x) => x.leaf === leaf.id)) {
            dup.push(leaf.name);
            continue;
          }
          const kind = it.kind === "practice" ? "practice" : "taught";
          let n = Math.max(1, Math.min(30, Math.round(Number(it.n) || 1)));
          if (closing) {
            const sources = closing.evidence;
            const eligible =
              kind === "practice" ? sources?.oral[leaf.id] : sources?.taught[leaf.id];
            const fresh = eligible?.filter(
              (id) =>
                !evidence.has(id) &&
                (kind === "taught" || (Array.isArray(it.responses) && it.responses.includes(id))),
            );
            if (!fresh?.length) continue;
            for (const id of fresh) evidence.add(id);
            // 同一考点已按练习评估，不能再拿此前的讲解生成另一张表。
            if (kind === "practice")
              for (const id of sources?.taught[leaf.id] ?? []) evidence.add(id);
            n = fresh.length;
          }
          const levels = levelsOf(kind);
          let r = levels.includes(it.result as SettleLevel)
            ? (it.result as SettleLevel)
            : kind === "taught" && it.result === "熟练"
              ? "基本会"
              : "勉强";
          // 听懂不等于会：只讲过、这次没独立做对过题的，最高「勉强」（学生自己仍然可以改）
          if (kind === "taught" && r === "基本会" && proven && !proven.has(leaf.id)) {
            r = "勉强";
            lowered.push(leaf.name);
          }
          items.push({
            leaf: leaf.id,
            name: leaf.name,
            chapter: leaf.chapter,
            subject: leaf.subject,
            kind,
            n: kind === "practice" ? n : 0,
            level: clampD(it.level),
            note: str(it.note).slice(0, 300),
          });
          ai.push(r);
        }
        if (unknown.length)
          return {
            output: `这些考点在目录里找不到：${unknown.join("、")}。用结算阶段目录里的编号（K…）重新调用 settle。`,
            isError: true,
          };
        if (!items.length) return brief();
        // 同一会话整份替换，续学后保留上一次学生确认或改过的结果。
        for (const [i, old] of (prior?.payload?.settle?.items ?? []).entries()) {
          const index = items.findIndex((x) => x.leaf === old.leaf);
          const item = items[index];
          if (item && old.kind === "practice" && item.kind === "practice") item.n += old.n;
          else if (!item || (item.kind === "taught" && old.kind === "practice")) {
            const k = item ? index : items.length;
            items[k] = old;
            ai[k] = prior?.state?.settle?.results[i] ?? "勉强";
          }
        }
        // 模型计划走完直接给结算表、没先 set_phase 时，阶段条也要走到「结算」
        if (s.phase === "diagnose") {
          const pending = await prepareScopePlan(ctx);
          if (pending) return pending;
        }
        if (s.phase !== "settle") await enterPhase(ctx, "settle", "这次的内容走完了，结算一下");
        const route = (await currentScope(ctx))?.state?.scope?.route;
        const nextPoint =
          route?.now.find((id) => !route.details?.completed.includes(id)) ?? route?.later[0];
        const nextName = closing
          ? closing.next?.goal
          : nextPoint
            ? POINT_BY_ID.get(nextPoint)?.name
            : undefined;
        const summary = str(a.summary).trim();
        const stem =
          nextName && !summary.includes(`下次从「${nextName}」`)
            ? [summary, `下次从「${nextName}」接着学。`].filter(Boolean).join("\n\n")
            : summary;
        const coversUpTo = await lastMessageAt(ctx.database, ctx.sessionId, ctx.now());
        const preview = previewSettlement(
          ctx.database,
          { id: s.id, title: s.title },
          items,
          ai,
          coversUpTo,
          ctx.now(),
        );
        const widget = await createWidget(
          ctx.database,
          {
            sessionId: ctx.sessionId,
            messageId: ctx.messageId,
            kind: "settle",
            questionId: null,
            payload: {
              stem,
              settle: {
                ...(closing ? { evidence: [...evidence] } : {}),
                items,
                coversUpTo,
                studySeconds:
                  closing?.stats.seconds ??
                  Number(
                    ctx.database.sqlite
                      .prepare(
                        "SELECT coalesce(sum(seconds), 0) AS s FROM study_time WHERE session_id = ?",
                      )
                      .get(ctx.sessionId)?.s,
                  ),
              },
            },
            state: { settle: { ai, results: ai, preview } },
          },
          ctx.now(),
        );
        if (prior)
          ctx.database.sqlite
            .prepare("UPDATE widgets SET status='expired' WHERE id=? AND status='open'")
            .run(prior.id);
        ctx.emit({ type: "widget", widget });
        return {
          output: `结算表已给学生（控件 ${widget.id}）：${items.length} 个考点，确认后拾星 ${preview.before} → ${preview.after}。${dup.length ? `同一个考点写了多条的只保留第一条（${[...new Set(dup)].join("、")}）。` : ""}${lowered.length ? `这些考点这次没有独立做对过计分题，评估降为「勉强」：${lowered.join("、")}。` : ""}学生确认前可以改评估，以学生改的为准；等学生确认。`,
          terminal: true,
        };
      },
    },

    /* ── 判分与记录 ── */
    {
      name: "grade_answer",
      description:
        "只判待判作答。普通题会写进作答记录，答错的自动进错题本。「你来一步」只在卡片上写评判结果。",
      parameters: {
        type: "object",
        properties: {
          widgetId: { type: "string" },
          result: {
            type: "string",
            enum: ANSWER_RESULTS,
            description:
              "correct 独立做对 / hinted 提示后做对 / partial 部分对 / careless 粗心错（方法对、算错或看错题）/ wrong 做错",
          },
          score: { type: "number", description: "普通解答题按步骤给的分" },
          maxScore: { type: "number" },
          feedback: { type: "string", description: "题卡短评，一句点明判据或首错，不复述答案" },
          route: {
            type: "integer",
            minimum: 0,
            description:
              "题目有教学标注时，学生实际写出的是 teaching.parts[].routes 的第几条（从 1 起）。对照学生写出的关键方法和每条路线的方法（例如学生写了洛必达，就选方法里有零比零未定式的那条）。有多条解法时必填；只交了答案、看不出路线，或学生走的路线不在列出的解法里时填 0，不要硬套最接近的一条",
          },
          part: { type: "string", description: "多小问时 route 所在的小问，默认第一问" },
          addRoute: {
            type: "object",
            description:
              "只用于 map_routes 记下的题库外的题：学生走的路线不在已列出的解法里时，把这条补上（识别信号、方法、前置的细知识点 id），会作为新的一条记下并算作学生走的路线，这时不填 route",
            properties: {
              signal: { type: "string" },
              methods: { type: "array", items: { type: "string" } },
              requires: { type: "array", items: { type: "string" } },
            },
            required: ["signal", "methods", "requires"],
          },
        },
        required: ["widgetId", "result", "feedback"],
      },
      summary: () => "判了分",
      run: async (
        ctx,
        a: {
          widgetId: string;
          result: AnswerResult;
          score?: number;
          maxScore?: number;
          feedback: string;
          route?: number;
          part?: string;
          addRoute?: { signal: string; methods: string[]; requires: string[] };
        },
      ) => {
        if (!ANSWER_RESULTS.includes(a.result))
          return { output: `结果只能是 ${ANSWER_RESULTS.join(" / ")}`, isError: true };
        return writeTool(ctx, (ctx) => {
          const widgetId = str(a.widgetId);
          // 补路线也会写入，必须在它之前核对归属和待判状态。
          const target = ctx.database.sqlite
            .prepare(
              "SELECT state->>'$.pending' pending,payload->>'$.step' step,(SELECT score FROM questions WHERE id=widgets.question_id) AS maxScore FROM widgets WHERE id=? AND session_id=?",
            )
            .get(widgetId, ctx.sessionId);
          if (!target) return failure("不允许", "只能判当前会话的作答。请核对控件 id。");
          if (!target.pending)
            return failure("不允许", "这道题不需要判，或者已经判过了。请沿用已有结果。");
          const max = a.maxScore ?? (a.score != null ? (target.maxScore as number | null) : null);
          const problem = scoreProblem(a.result, a.score, max);
          if (problem) return failure("参数错误", problem);
          if (a.addRoute && !a.addRoute.signal.trim())
            return failure("参数错误", "addRoute.signal 期望非空文字，实际为空。");
          const step = target.step === 1;
          let route: ReturnType<typeof usedRoute>;
          // 题库外的题：学生走了没列出的路线，补上这条并记为他走的路线
          if (!step && a.addRoute) {
            const added = appendRoute(ctx.database, widgetId, a.addRoute, a.part);
            if (typeof added === "string") return { output: added, isError: true };
            a.route = added;
          }
          // 有多条解法的题必须表态学生走的是哪条：没用到的那条的方法不能算作证据
          if (!step && a.route === undefined) {
            const routes = teachingPart(ctx.database, widgetId, a.part)?.routes ?? [];
            if (routes.length >= 2)
              return {
                output: `这道题有 ${routes.length} 条教学解法：${routes.map((r, i) => `${i + 1}. ${r.signal}`).join("；")}。对照学生写出的步骤，用 route 填他实际用的是第几条，再调用一次；只交了答案、看不出路线，或他走的路线不在上面时填 route: 0。`,
                isError: true,
              };
          } else if (!step && Number(a.route) !== 0) {
            route = usedRoute(ctx.database, widgetId, Number(a.route), a.part);
            if (!route)
              return {
                output:
                  "这道题没有对应的教学解法，或解法序号不对；核对序号，看不出路线时填 route: 0",
                isError: true,
              };
          }
          const widget = gradeWidgetSync(
            ctx.database,
            widgetId,
            {
              result: a.result,
              score: a.score ?? null,
              maxScore: a.maxScore ?? null,
              feedback: str(a.feedback),
              ...(route ? { route } : {}),
            },
            ctx.now(),
          );
          ctx.emit({ type: "widget", widget });
          if (widget.payload.step)
            return { output: `「你来一步」已评判：${a.result}，不计分、不进错题本。` };
          return {
            output: `已记录：${a.result}${route?.skipped.length ? `；本次未用到的方法保留待验证：${route.skipped.map((id) => id.split("#").pop()).join("、")}` : ""}${a.result === "wrong" || a.result === "careless" ? "，已进错题本，有明确依据才补错因" : ""}`,
          };
        });
      },
    },
    {
      name: "record_question",
      description: "记一道口头问答、没走控件的题。控件题和「你来一步」不要用这个工具补记。",
      parameters: {
        type: "object",
        properties: {
          subject: { type: "string", enum: SUBJECTS },
          topic: { type: "string" },
          question: { type: "string" },
          result: { type: "string", enum: ANSWER_RESULTS },
          difficulty: { type: "integer", minimum: 1, maximum: 5 },
          pointIds: { type: "array", items: { type: "string" } },
          note: { type: "string" },
        },
        required: ["subject", "topic", "question", "result", "difficulty"],
      },
      summary: (a: { topic: string }) => `记了一道口头题 · ${a.topic}`,
      run: async (
        ctx,
        a: {
          subject: string;
          topic: string;
          question: string;
          result: AnswerResult;
          difficulty: number;
          pointIds?: string[];
          note?: string;
        },
      ) => {
        if (!ANSWER_RESULTS.includes(a.result))
          return { output: `结果只能是 ${ANSWER_RESULTS.join(" / ")}`, isError: true };
        if (!a.topic.trim() || !a.question.trim())
          return failure("参数错误", "topic、question 期望非空文字，实际有空白。");
        const arrangement = readArrangement(ctx.database, ctx.sessionId);
        const latest = arrangement
          ? ctx.database.sqlite
              .prepare(
                "SELECT id FROM messages WHERE session_id=? AND role='user' ORDER BY seq DESC LIMIT 1",
              )
              .get(ctx.sessionId)?.id
          : null;
        if (
          arrangement &&
          !tasksFor(ctx.database, arrangement.id)
            .find((t) => t.unitId === arrangement.active)
            ?.responses?.some((r) => r.id === latest && !r.recorded)
        )
          return failure("不允许", "没有新的口头作答。控件、引导和批改表不重复记题。");
        return writeTool(ctx, (ctx) => {
          const at = ctx.now();
          const id = newId(at);
          runSync(
            ctx.database.sqlite,
            ctx.database.db.insert(questions).values({
              id,
              subject: str(a.subject),
              source: "会话",
              type: "解答",
              stem: str(a.question),
              topics: [str(a.topic)],
              sessionId: ctx.sessionId,
              createdAt: new Date(at),
            }),
          );
          const pts = pointsFor(a.pointIds, str(a.subject), `${str(a.topic)} ${str(a.question)}`);
          new AnswersRepo(ctx.database.db).recordSync(ctx.database.sqlite, {
            questionId: id,
            result: a.result,
            context: "session",
            at,
            sessionId: ctx.sessionId,
            messageId: ctx.messageId,
            difficulty: clampD(a.difficulty),
            pointIds: pts.length ? pts : null,
            note: str(a.note) || null,
            sourceLabel: "学习会话",
          });
          if (arrangement)
            updateTask(ctx.database, arrangement, (t) => {
              const response = t.responses?.find((r) => r.id === latest);
              if (response) response.recorded = true;
            });
          return { output: "已记录" };
        });
      },
    },
    {
      name: "log_mistake",
      description: "给一道答错的题补上错因和诊断（错题本身在作答时已经自动进了错题本）。",
      parameters: {
        type: "object",
        properties: {
          widgetId: { type: "string", description: "那道题的控件 id" },
          errorType: { type: "string", enum: ERROR_TYPES },
          diagnosis: { type: "string", description: "引用实际写出的首错并解释，原因不明留待核实" },
          topic: {
            type: "string",
            description: "考点，学生看得懂的说法，比如「定积分换元：上下限没跟着换」",
          },
        },
        required: ["widgetId", "errorType", "diagnosis"],
      },
      summary: (a: { errorType: string }) => `记了错因 · ${a.errorType}`,
      run: async (
        ctx,
        a: { widgetId: string; errorType: string; diagnosis: string; topic?: string },
      ) => {
        const diagnosis = a.diagnosis.trim();
        if (!diagnosis) return failure("参数错误", "diagnosis 期望非空文字，实际为空白。");
        const db = ctx.database.sqlite;
        const w = db
          .prepare(
            "SELECT question_id,payload->>'$.step' step FROM widgets WHERE id=? AND session_id=?",
          )
          .get(a.widgetId, ctx.sessionId);
        if (!w) return failure("不允许", "这个会话里没有这个控件，请核对当前题卡 id。");
        if (w.step === 1) return { output: "这是你来一步，不记录错题。" };
        // 同题合并后 first_event_id 仍指向首错。用写入顺序区分同毫秒的重答，
        // 不能跨过删除重建的首错，也不能用旧卡覆盖后来批卷、练习等来源的错因。
        const changed = db
          .prepare(`UPDATE mistakes SET error_type=?,diagnosis=?,topic=coalesce(?,topic)
 WHERE archived=0 AND question_id=? AND EXISTS (
 SELECT 1 FROM answer_events e JOIN widgets w ON w.event_id=e.id
 WHERE w.id=? AND w.session_id=e.session_id AND w.message_id=e.message_id
 AND w.question_id=e.question_id AND e.question_id=mistakes.question_id AND e.context='session'
 AND w.state->>'$.result'=e.result AND w.state->>'$.pending' IS NOT 1
 AND w.payload->>'$.step' IS NOT 1 AND w.state->>'$.diagnosticUnknown' IS NOT 1
 AND (CASE WHEN mistakes.first_event_id IS NULL THEN e.at>=mistakes.created_at
      ELSE e.rowid >= (SELECT rowid FROM answer_events WHERE id=mistakes.first_event_id
                       AND question_id=mistakes.question_id) END)
 AND e.rowid=(SELECT max(a.rowid) FROM answer_events a
   WHERE a.question_id=e.question_id AND a.result IN ('wrong','careless')
   AND NOT EXISTS (SELECT 1 FROM widgets d WHERE d.event_id=a.id AND d.state->>'$.diagnosticUnknown'=1)))`)
          .run(a.errorType, diagnosis, a.topic || null, w.question_id ?? null, a.widgetId);
        return {
          output: changed.changes ? "已补上错因" : "这张题卡没有对应的当前有效错题，不补错因。",
        };
      },
    },

    /* ── 计划图 ── */
    {
      name: "plan_init",
      description:
        "画出这次的学习路线（计划图）。有路线时，按 scope_report 的「计划优先」安排这次尚未掌握的点；从零学习包括标为压缩讲解的点，节点都要填 pointIds。学生明确要求的点可以加入。重新规划时也用它，旧的计划保留但不再显示。",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string" },
          nodes: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string", description: "节点短 id，比如 n1" },
                label: { type: "string", description: "不超过 16 个字" },
                detail: { type: "string" },
                after: {
                  type: "array",
                  items: { type: "string" },
                  description:
                    "前置节点的 id：不会它就学不了这个节点。只写真正的前置，不要为了从头推起拉长链条；第一个节点不写",
                },
                pointIds: { type: "array", items: { type: "string" } },
                status: { type: "string", enum: ["todo", "doing", "done", "weak"] },
              },
              required: ["id", "label"],
            },
          },
        },
        required: ["title", "nodes"],
      },
      summary: (a: { nodes: unknown[] }) => `画了计划图 · ${a.nodes?.length ?? 0} 个节点`,
      run: async (
        ctx,
        a: {
          title: string;
          nodes: {
            id: string;
            label: string;
            detail?: string;
            after?: string[];
            pointIds?: string[];
            status?: string;
          }[];
        },
      ) => {
        const nodes = a.nodes;
        if (nodes.some((n) => !n.id.trim() || !n.label.trim()))
          return failure("参数错误", "nodes 的 id、label 期望非空文字，实际有空白。");
        if (!nodes.length)
          return { output: "计划为空，请提供至少一个有目标的节点。", isError: true };
        const ids = new Set(nodes.map((n) => n.id));
        if (ids.size !== nodes.length)
          return failure("参数错误", "nodes.id 必须唯一，存在重复 id。");
        const degree = new Map<string, number>();
        const children = new Map<string, string[]>();
        for (const n of nodes) {
          degree.set(n.id, n.after?.length ?? 0);
          for (const parent of n.after ?? []) {
            if (!ids.has(parent))
              return failure("参数错误", `${n.id}.after 期望已有节点，实际为 ${parent}`);
            const list = children.get(parent) ?? [];
            list.push(n.id);
            children.set(parent, list);
          }
        }
        const queue = nodes.filter((n) => !n.after?.length).map((n) => n.id);
        for (const id of queue) {
          for (const next of children.get(id) ?? []) {
            const count = (degree.get(next) ?? 0) - 1;
            degree.set(next, count);
            if (!count) queue.push(next);
          }
        }
        if (queue.length !== nodes.length) return failure("参数错误", "nodes.after 存在循环依赖。");
        // 一条前置都没给，计划图就只是一排散点（真模型试讲时出现过）：退回去重画
        if (
          !studyFlow(ctx.database, ctx.sessionId) &&
          nodes.length >= 3 &&
          !nodes.some((n) => (n.after ?? []).some((f) => ids.has(f)))
        )
          return {
            output:
              "旧计划有三个以上节点但没有有效依赖。请核对 after 的前置短 id。无依赖时合并相关目标后重新调用 plan_init。",
            isError: true,
          };
        const result = writeTool(ctx, (ctx) => {
          const route = currentScope(ctx)?.state?.scope?.route;
          if (route?.later.length) {
            const later = new Set(route.later);
            const requests = ctx.database.sqlite
              .prepare(`SELECT j.value ->> '$.text' AS text
            FROM messages m, json_each(m.parts) j
            WHERE m.session_id=? AND m.role='user' AND j.value ->> '$.type'='text'`)
              .all(ctx.sessionId)
              .map((r) => String(r.text ?? ""));
            const requested = requests.flatMap((request) => request.split(/[，。！？；\n]/));
            const asked = (id: string) =>
              route.pins[id] === "now" ||
              requested.some(
                (request) =>
                  /想学|想练|先学|先讲|加上|也学|(?:这次|本次|今天)(?:要|请)?(?:学|讲|练|补)/.test(
                    request,
                  ) &&
                  !/不要|不想|不必|别学|先不/.test(request) &&
                  (request.includes(id) || request.includes(POINT_BY_ID.get(id)?.name ?? id)),
              );
            const outside = nodes.flatMap((n) => {
              const points = n.pointIds ?? [];
              return points.length && points.every((id) => later.has(id))
                ? points.filter((id) => !asked(id))
                : [];
            });
            if (outside.length)
              return {
                output: {
                  说明: "这次不排这些点，请按路线的「这次」重画计划。",
                  以后: [...new Set(outside)],
                },
                isError: true,
              };
          }
          const at = new Date(ctx.now());
          const active = ctx.database.sqlite
            .prepare("SELECT phase FROM sessions WHERE id=?")
            .get(ctx.sessionId);
          if (active?.phase === "diagnose") {
            const pending = prepareScopePlan(ctx);
            if (pending) return pending;
            enterPhase(ctx, "plan", "摸底收尾，安排后续学习");
          }
          const planId = newId(ctx.now());
          runSync(
            ctx.database.sqlite,
            ctx.database.db
              .update(plans)
              .set({ active: false })
              .where(eq(plans.sessionId, ctx.sessionId)),
          );
          runSync(
            ctx.database.sqlite,
            ctx.database.db.insert(plans).values({
              id: planId,
              sessionId: ctx.sessionId,
              title: str(a.title) || "计划",
              active: true,
              createdAt: at,
              updatedAt: at,
            }),
          );
          const STATUSES = ["todo", "doing", "done", "weak"];
          for (const [ord, n] of nodes.entries())
            runSync(
              ctx.database.sqlite,
              ctx.database.db.insert(planNodes).values({
                id: `${planId}:${n.id}`,
                planId,
                label: str(n.label).slice(0, 24),
                detail: str(n.detail) || null,
                pointIds: n.pointIds ?? null,
                status: (STATUSES.includes(str(n.status)) ? n.status : "todo") as "todo",
                ord,
                messageId: null,
                doneAt: null,
              }),
            );
          for (const n of nodes)
            for (const f of n.after ?? [])
              if (ids.has(f))
                runSync(
                  ctx.database.sqlite,
                  ctx.database.db
                    .insert(planEdges)
                    .values({ planId, fromId: `${planId}:${f}`, toId: `${planId}:${n.id}` })
                    .onConflictDoNothing(),
                );

          return {
            output: `计划图已画好（${nodes.length} 个节点）。之后用 plan_update 改节点状态，节点 id 用你给的短 id。${route?.later[0] ? `收尾时可提醒学生下次从「${POINT_BY_ID.get(route.later[0])?.name ?? route.later[0]}」接上。` : ""}`,
          };
        });
        if (!result.isError) {
          const plan = await loadPlan(ctx.database, ctx.sessionId);
          if (plan) ctx.emit({ type: "plan", plan });
        }
        return result;
      },
    },
    {
      name: "plan_update",
      description: "改计划图里一个节点的状态：开始讲标 doing，学会了标 done，没掌握标 weak。",
      parameters: {
        type: "object",
        properties: {
          nodeId: { type: "string", description: "plan_init 里的短 id" },
          status: { type: "string", enum: ["todo", "doing", "done", "weak"] },
          detail: { type: "string" },
        },
        required: ["nodeId", "status"],
      },
      summary: (a: { status: string }) =>
        `更新了计划图 · ${{ todo: "未开始", doing: "进行中", done: "已完成", weak: "需巩固" }[a.status] ?? a.status}`,
      run: async (
        ctx,
        a: { nodeId: string; status: "todo" | "doing" | "done" | "weak"; detail?: string },
      ) => {
        if (supportsArrangement(ctx.database, ctx.sessionId)) {
          const output = advanceUnit(ctx, str(a.nodeId), a.status, a.detail);
          const view = await loadPlan(ctx.database, ctx.sessionId);
          if (view) ctx.emit({ type: "plan", plan: view });
          ctx.emit({ type: "study_setup", sessionId: ctx.sessionId });
          return { output };
        }
        const plan = await ctx.database.db
          .select()
          .from(plans)
          .where(and(eq(plans.sessionId, ctx.sessionId), eq(plans.active, true)))
          .get();
        if (!plan) return { output: "还没有计划图，先 plan_init", isError: true };
        const id = `${plan.id}:${str(a.nodeId)}`;
        const node = await ctx.database.db
          .select()
          .from(planNodes)
          .where(eq(planNodes.id, id))
          .get();
        if (!node)
          return {
            output: `计划图里没有节点 ${a.nodeId}，请从当前计划选已有短 id。`,
            isError: true,
          };
        await ctx.database.db
          .update(planNodes)
          .set({
            status: a.status,
            messageId: ctx.messageId,
            ...(a.detail ? { detail: a.detail } : {}),
            ...(a.status === "done" ? { doneAt: new Date(ctx.now()) } : {}),
          })
          .where(eq(planNodes.id, id))
          .run();
        await ctx.database.db
          .update(plans)
          .set({ updatedAt: new Date(ctx.now()) })
          .where(eq(plans.id, plan.id))
          .run();
        const view = await loadPlan(ctx.database, ctx.sessionId);
        if (view) ctx.emit({ type: "plan", plan: view });
        return { output: "已更新" };
      },
    },
    ...buildScopeTools(),
    nextProbe,
    nextQuestion,
  ];
  const questionTools = new Set(["open_question", "ask_question", "open_probe"]);
  return tools.map((tool) => {
    return {
      ...tool,
      run: async (ctx, input) => {
        const checked = checkInput(tool, input);
        if (checked.error) return checked.error;
        const args = checked.args;
        if (isNoteTool(tool.name) && !(ctx.allowNotes ?? notesAllowed(ctx.database, ctx.sessionId)))
          return failure("不允许", "本轮不用笔记，按现有材料继续。");
        const denied = studyDenial(ctx, tool.name, args);
        if (denied) return { output: denied, isError: true };
        if (questionTools.has(tool.name) || tool.name === "next_question") {
          const ungraded = unfinishedQuestion(ctx.database, ctx.sessionId, true);
          if (ungraded) return failure("不允许", ungraded);
        }
        if (!questionTools.has(tool.name) && tool.name !== "grade_answer")
          return tool.run(ctx, args);
        const session = scopeSession(ctx.database, ctx.sessionId);
        const diagnosing = session.phase === "diagnose";
        if (
          tool.name === "open_question" &&
          supportsArrangement(ctx.database, ctx.sessionId) &&
          (diagnosing ||
            session.phase === "practice" ||
            (session.phase === "teach" &&
              session.setup?.version === 2 &&
              session.setup.mode !== "explain"))
        ) {
          const reason = bankDenial(ctx, str(args.id), session.subject);
          if (reason) return failure("不允许", reason);
        }
        if (!diagnosing && questionTools.has(tool.name)) {
          const reason = trainingDenial(ctx, tool.name, args);
          if (reason) return failure("不允许", reason);
        }
        if (diagnosing && questionTools.has(tool.name)) {
          const status = await diagnosisProgress(ctx.database, ctx.sessionId, ctx.now());
          if (!status && supportsArrangement(ctx.database, ctx.sessionId))
            return failure("不允许", "没有可用的诊断安排，按当前路线继续。");
          if (status?.widget.status === "answered") {
            const stop = probeStopOutput(ctx, status);
            if (stop) return { output: stop, isError: true };
            if (status.attempts.some((q) => q.status === "open"))
              return { output: "上一道测底题还在等作答，请等学生提交后继续。", isError: true };
            if (status.attempts.some((q) => q.pending))
              return { output: "上一道测底题尚未判分，请先用 grade_answer 批改。", isError: true };
            const { widget } = status;
            const route = widget.state?.scope?.route;
            if (
              widget.payload.arrangementVersion ||
              status.followUp.length ||
              (route?.details && (route.later.length || route.depth === "intro"))
            ) {
              const excluded = new Set(route?.later);
              if (route?.details && route.depth === "intro")
                for (const id of scopePointIds(widget))
                  if (!route.now.includes(id) && !route.details.done.includes(id)) excluded.add(id);
              const targets =
                tool.name === "open_question"
                  ? readQuestionKnowledge(ctx.database.sqlite, { questionId: str(args.id) })[0]
                      ?.tested
                  : tool.name === "open_probe"
                    ? DIAGNOSTIC_DRILLS.filter((drill) => drill.id === args.drillId).map(
                        (drill) => drill.pointId,
                      )
                    : Array.isArray(args.pointIds)
                      ? (args.pointIds as string[])
                      : [];
              if (
                status.followUp.length &&
                (targets?.length !== 1 || !status.followUp.includes(targets[0] ?? ""))
              )
                return failure(
                  "不允许",
                  "多点错题只能补测一道涉及的单点题，按 next_probe 给的细点出题。",
                );
              if (widget.payload.arrangementVersion) {
                if (status.adaptive) {
                  const question =
                    tool.name === "open_question"
                      ? ctx.database.sqlite
                          .prepare(
                            "SELECT q.type,d.level AS difficulty FROM questions q JOIN question_difficulty d ON d.question_id=q.id WHERE q.id=?",
                          )
                          .get(str(args.id))
                      : tool.name === "open_probe"
                        ? drillQuestion
                        : args;
                  if (!question || !status.fits(str(question.type), Number(question.difficulty)))
                    return failure("不允许", "这道题超过剩余测底时间，请用 next_probe 换题。");
                }
                if (arrangedRetest(widget) && targets?.length !== 1)
                  return failure(
                    "不允许",
                    "全面重测每题只考一个细点，按 next_probe 返回的完整 id 填 pointIds。",
                  );
                const pending = probePointIds(widget).filter(
                  (id) => !widget.state?.scope?.marks[id],
                );
                if (
                  args.step ||
                  args.retest ||
                  args.stage === "transfer" ||
                  !targets?.length ||
                  targets.length > 2 ||
                  targets.some((id) => !pending.includes(id))
                )
                  return failure(
                    "不允许",
                    "测底只考本次未测的一到两个细点。按 next_probe 返回的完整 id 填 pointIds，不出引导或复验。",
                  );
              }
              const deferred = targets?.filter((id) => excluded.has(id));
              if (deferred?.length)
                return {
                  output: {
                    说明: "这些点在「以后」，请用 next_probe 选本次要测的点。",
                    以后: deferred,
                  },
                  isError: true,
                };
            }
          }
        }
        const result = await tool.run(ctx, args);
        if (diagnosing && !result.isError) {
          if (tool.name === "grade_answer" && typeof result.output === "string")
            result.output += "。诊断结论随实际解法自动更新，不重复 scope_mark。";
          const widget = await currentScope(ctx);
          if (widget) ctx.emit({ type: "widget", widget, update: true });
        }
        return result;
      },
    };
  }) as ToolDef[];
}

/** 会话当前的计划图（没有就是 null）。节点 id 去掉了计划 id 前缀。 */
export async function loadPlan(database: Database, sessionId: string): Promise<PlanView | null> {
  const plan = await database.db
    .select()
    .from(plans)
    .where(and(eq(plans.sessionId, sessionId), eq(plans.active, true)))
    .get();
  if (!plan) return null;
  // 节点 id 是「计划 id:短 id」；从 LearnHarness 导入的是「会话 id:短 id」，取最后一段
  const strip = (id: string) =>
    id.startsWith(`${plan.id}:`) ? id.slice(plan.id.length + 1) : id.slice(id.lastIndexOf(":") + 1);
  const nodes = await database.db
    .select()
    .from(planNodes)
    .where(eq(planNodes.planId, plan.id))
    .orderBy(asc(planNodes.ord))
    .all();
  const edges = await database.db
    .select()
    .from(planEdges)
    .where(eq(planEdges.planId, plan.id))
    .all();
  return {
    id: plan.id,
    title: plan.title,
    nodes: nodes.map((n) => ({
      id: strip(n.id),
      label: n.label,
      detail: n.detail,
      status: n.status,
      pointIds: n.pointIds ?? [],
      after: edges.filter((e) => e.toId === n.id).map((e) => strip(e.fromId)),
      messageId: n.messageId,
    })),
  };
}
