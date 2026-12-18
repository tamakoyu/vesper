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
  mistakes,
  planEdges,
  planNodes,
  plans,
  questionCounts,
  questionDifficulty,
  questionPoints,
  questions,
  questionTags,
  readQuestionKnowledge,
  ScoreRepo,
  SettingsRepo,
  sessionPhases,
  sessions,
} from "@vesper/db";
import { and, asc, eq } from "drizzle-orm";
import { bankReference, matchReference } from "./bank-reference.ts";
import { checkVault, type NoteSelection, notePage, readNote, searchNotes } from "./notes.ts";
import { nextProbe } from "./probe.ts";
import { bankDenial, nextQuestion, trainingDenial } from "./question-selection.ts";
import {
  buildScopeTools,
  currentScope,
  diagnosisProgress,
  diagnosisStop,
  pointDiagnostics,
  pointStats,
  prepareScopePlan,
  probePointIds,
  scopePointIds,
  scopeSession,
  statText,
  toolDegree,
  toolsOfLeaf,
} from "./scope.ts";
import { pointPriors } from "./scope-evidence.ts";
import {
  lastMessageAt,
  leafCatalog,
  levelsOf,
  previewSettlement,
  provenLeaves,
  resolveLeaf,
} from "./settle.ts";
import {
  advanceUnit,
  arrangeGrading,
  proposeStudy,
  supportsArrangement,
} from "./study-arrangement.ts";
import { studyDenial, studyFlow } from "./study-flow.ts";
import {
  type GradingRow,
  type GradingRowState,
  PHASE_NAMES,
  type Phase,
  type PlanView,
  SETTLE_LEVELS,
  type SettleItem,
  type SettleLevel,
  type ToolContext,
  type ToolDef,
  type WidgetKind,
} from "./types.ts";
import { createWidget, getWidget, gradeWidget, record } from "./widgets.ts";

const PHASE_IDS = Object.keys(PHASE_NAMES) as Phase[];
const ERROR_TYPES = ["概念不清", "方法选择", "计算失误", "审题错误", "知识盲区", "其他"] as const;
const SUBJECTS = ["数学", "408", "英语", "政治"] as const;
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

/** 学生的笔记库位置（设置 notes.vaultPath），没设或不存在返回 null */
async function vaultOf(ctx: ToolContext) {
  try {
    return checkVault(await new SettingsRepo(ctx.database.db).get<string>("notes.vaultPath"));
  } catch {
    return null;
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

const kindOfType = (type: string): WidgetKind =>
  type === "单选" ? "choice" : type === "多选" ? "multi" : type === "填空" ? "blank" : "essay";

type Row = Record<string, unknown>;

/** 一回合里的所有工具。 */
/** 切换阶段：改会话、记一条阶段记录、推给界面（消息流里的「进入 X · 理由」） */
async function enterPhase(ctx: ToolContext, phase: Phase, reason: string) {
  const at = new Date(ctx.now());
  await ctx.database.db
    .update(sessions)
    .set({ phase, updatedAt: at })
    .where(eq(sessions.id, ctx.sessionId))
    .run();
  await ctx.database.db
    .insert(sessionPhases)
    .values({
      id: newId(ctx.now()),
      sessionId: ctx.sessionId,
      phase,
      messageId: ctx.messageId,
      reason,
      at,
    })
    .run();
  ctx.emit({ type: "phase", phase, reason });
}

/** 选择题答案（只有 A–E 字母时）规范成「AC」这样；不是选择题答案返回空 */
function choiceKey(v: unknown): string {
  const t = String(v ?? "")
    .replace(/[\s,，、]/g, "")
    .toUpperCase();
  return /^[A-E]{1,5}$/.test(t) ? [...new Set(t)].sort().join("") : "";
}

/** 两个答案写法不同但其实一样（空格、$、\pi 和 π、\frac 的大括号这类差别） */
/** 考点名对不上时告诉模型怎么改：传的是章或专题就列出下面的考点，让它挑一个重查 */
function pointMissing(subject: string | null | undefined, point: string): string {
  const scope = topicScope(subject || "数学", point);
  if (scope.leaves.length > 1)
    return `「${point}」是一章或一个专题，这个工具一次只看一个考点。从下面挑一个（写名称或 id）再查：${scope.leaves
      .map((l) => `${l.name}（${l.id}）`)
      .join("、")}`;
  if (scope.choices.length) return `找不到考点「${point}」，可能是：${scope.choices.join("、")}`;
  return `找不到考点「${point}」，换个说法或写考点 id`;
}

export function sameAnswer(a: string, b: string): boolean {
  const norm = (s: string) =>
    s
      .replace(/\\pi/g, "π")
      .replace(/\\(cdot|times)/g, "·")
      .replace(/\\(left|right|displaystyle|,|;|!)/g, "")
      .replace(/\\[dt]?frac\{([^{}]*)\}\{([^{}]*)\}/g, "($1)/($2)")
      .replace(/[−–]/g, "-")
      .replace(/[\s${}]/g, "")
      .replace(/[（(]([^()（）]*)[)）]/g, "$1")
      .toLowerCase();
  // 学生答案常带着过程（「…=2π·4=8π」「…，结果 8π」）：看最后是不是落在这个结果上
  const last = (s: string) => s.split("=").at(-1) ?? s;
  const y = norm(last(b));
  if (!y) return false;
  const x = norm(a);
  if (x === norm(b) || norm(last(a)) === y) return true;
  // 结尾一样，且前面不是还连着数字、字母、正负号（18π、-8π 不算 8π）
  return x.endsWith(y) && !/[0-9a-zπ.+\-^_/·]$/.test(x.slice(0, -y.length));
}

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
    drill?: { id: string; stage: "probe" | "transfer" };
    originalId?: string;
    change?: string;
  },
) {
  const step = a.step === true;
  if (!step && !Number.isFinite(a.difficulty))
    return { output: "请填写难度档 difficulty（1–5）", isError: true };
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
  let provenance: { id: string; source: string; change: string } | undefined;
  if (a.originalId) {
    const [original] = readQuestionKnowledge(ctx.database.sqlite, {
      questionId: a.originalId,
    });
    if (!original || original.subject !== a.subject || !str(a.change).trim())
      return { output: "核对原题 id、科目，并写明保留考法与改动条件", isError: true };
    provenance = {
      id: original.id,
      source: [original.paper, original.number].filter(Boolean).join(" 第"),
      change: str(a.change).trim(),
    };
  }
  const at = new Date(ctx.now());
  const id = newId(ctx.now());
  await ctx.database.db
    .insert(questions)
    .values({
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
    })
    .run();
  const difficulty = step ? null : clampD(a.difficulty);
  if (difficulty !== null) {
    await ctx.database.db
      .insert(questionDifficulty)
      .values({ questionId: id, level: difficulty, standard: 2, by: "ai", at })
      .run();
    const pts = pointsFor(a.pointIds, str(a.subject), `${str(a.topic)} ${str(a.stem)}`);
    for (const p of pts)
      await ctx.database.db
        .insert(questionPoints)
        .values({ questionId: id, pointId: p, relation: "tested", at, by: "ai" })
        .onConflictDoNothing()
        .run();
  }
  const widget = await createWidget(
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
              "diagnose 测底 / plan 计划 / teach 讲解 / practice 练习 / review 讲题 / settle 结算",
          },
          reason: {
            type: "string",
            description: "一句话理由，给学生看，比如「推导看懂了，先用一道填空检验」",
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
        return { output: `已进入${PHASE_NAMES[a.phase]}阶段` };
      },
    },

    /* ── 题库 ── */
    {
      name: "bank_search",
      description:
        "仅查出处或研究题库，query 不得为空，仅按有效细点或方法 id 查可省略 query。练习用 next_question，测底用 next_probe，不重复检索。返回题目 id、出处、题型和标签，以及学生做过几次。题干和答案用 bank_get 看。知道出处时直接写出处，比如「2006 数一 第8题」。",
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
            "query 不能空，请填具体关键词或出处，如「定积分换元」。按 pointId、methodId 或 patternId 查时省略 query。练习用 next_question。",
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
          return failure(
            "没有结果",
            year || no
              ? "没找到对应出处。核对卷别和题号，有题面可直接讲解，出处待确认。"
              : "没有匹配题，不再重复查询。练习可用 ask_question 自编，填答案、难度和主考细点，不填出处。",
          );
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
        if (!q) return { output: "没有这道题", isError: true };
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
      description:
        "把题库里的一道题出给学生（单选 / 多选 / 填空 / 解答控件）。学生作答后服务端自动记录。调用后这一回合结束。",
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
        if (!q) return { output: "没有这道题", isError: true };
        const d = await ctx.database.db
          .select()
          .from(questionDifficulty)
          .where(eq(questionDifficulty.questionId, q.id))
          .get();
        const source =
          `${q.source} · ${q.paper ?? ""}${q.number ? ` 第 ${q.number} 题` : ""}`.trim();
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
      description:
        "自己出一道题给学生（单选 / 多选 / 填空 / 解答控件）。必须先自己完整解一遍，写清标准答案；普通题还要写难度档。调用后这一回合结束。",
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
            description: "标准答案：选择题写字母（多选写 AC），填空写结果，解答写关键步骤和结果",
          },
          analysis: { type: "string", description: "解析，按「解题过程怎么写」" },
          difficulty: { type: "number", description: "难度档 1–5，普通题必填" },
          retest: { type: "boolean", description: "无提示复验填 true，专项不占正式题数" },
          step: {
            type: "boolean",
            description:
              "「你来一步」：讲解中让学生做一小步，不计分、不进错题本；只用于讲解途中，检查题不要用。",
          },
          topic: { type: "string", description: "考点，学生看得懂的说法" },
          pointIds: {
            type: "array",
            items: { type: "string" },
            description: "细知识点 id（只用见过的）",
          },
          originalId: { type: "string", description: "改编自题库题时填原题 id" },
          change: { type: "string", description: "改动的条件和保留的考法" },
          adaptedFrom: { type: "string", description: "改编自哪道题，比如「2023 数一 T11」" },
        },
        required: ["type", "subject", "stem", "answer"],
      },
      summary: (a: { type: string }) => `出了一道${a.type}题`,
      run: issueQuestion,
    },
    {
      name: "map_routes",
      description:
        "学生给了题库里没有的题（文字或照片）时用。先自己把题完整解一遍，再把小问、每问的主考细点和每条合理解法（识别信号、关键方法、必要前置）对到目录里的细知识点 id（用 find_points 查）。解法要列全：除了你自己用的，学生常走的替代路线（例如数列极限换成函数极限用洛必达、用泰勒展开、反解出显式函数）也各列一条。存成一道本会话的题，返回题目 id；之后用 open_question 出给学生作答。判分时 grade_answer 的 route 按这里的解法序号填，范围图只把学生实际走的那条解法用到的方法算作证据。对不上目录的方法不要硬写，留空。",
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
        const bad = (a.parts ?? [])
          .flatMap((p) => [
            ...(p.targets ?? []),
            ...(p.routes ?? []).flatMap((r) => [...(r.methods ?? []), ...(r.requires ?? [])]),
          ])
          .filter((id) => POINT_BY_ID.get(id)?.subject !== subject);
        if (bad.length)
          return {
            output: `这些不是${subject}目录里的细知识点 id：${[...new Set(bad)].join("、")}。先用 find_points 查到正确的 id`,
            isError: true,
          };
        const parts = (a.parts ?? []).filter((p) => p.targets?.length && p.routes?.length);
        if (!parts.length || parts.some((p) => p.targets.length > 2))
          return {
            output: "每个小问写 1–2 个主考细点和至少一条解法",
            isError: true,
          };
        const at = new Date(ctx.now());
        const id = newId(ctx.now());
        await ctx.database.db
          .insert(questions)
          .values({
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
          })
          .run();
        for (const t of new Set(parts.flatMap((p) => p.targets)))
          await ctx.database.db
            .insert(questionPoints)
            .values({ questionId: id, pointId: t, relation: "tested", at, by: "ai" })
            .onConflictDoNothing()
            .run();
        await ctx.database.db
          .insert(questionTags)
          .values({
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
          })
          .run();
        const name = (x: string) => POINT_BY_ID.get(x)?.name ?? x;
        return {
          output: {
            题目id: id,
            解法: parts.map((p) => ({
              小问: p.part,
              主考: p.targets.map(name),
              路线: p.routes.map(
                (r, i) => `${i + 1}. ${r.signal}（方法：${r.methods.map(name).join("、") || "—"}）`,
              ),
            })),
            下一步: studyFlow(ctx.database, ctx.sessionId)
              ? "先讲清主考细点，讲过后才可用 open_question 检查。判分时 route 填学生走的第几条。"
              : "用 open_question 出给学生；判分时 route 填学生走的第几条",
          },
        };
      },
    },
    {
      name: "open_probe",
      description:
        "针对 bank_get 教学标注中已定位的错因，用预先验算的单步题或无提示新题直接测试。stage=probe 隔离错因，掌握后 stage=transfer 验证迁移。摸底时缺主考题的细点，按 exam_focus 给的单步诊断（originalId、drillId）直接出；题库里没有题的细点是自编练习，originalId 不填。同一题前面答错、讲解后再出，做对会记为提示后做对。",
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
                "这道单步题学生还没做对。先讲清卡点并确认看懂，再用 stage=probe 出同一单步题；做对后再出迁移题。",
              isError: true,
            };
        }
        return issueQuestion(ctx, {
          ...drill[a.stage],
          type: "填空",
          subject: q?.subject ?? (drill as { subject?: string }).subject ?? "数学",
          pointIds: [drill.pointId],
          topic: drill.point,
          difficulty: a.stage === "probe" ? 2 : 3,
          ...(q ? { originalId: q.id, change: drill[a.stage].change } : {}),
          drill: { id: drill.id, stage: a.stage },
        });
      },
    },
    {
      name: DRAW_FIGURE,
      description:
        "画一张图帮学生看懂：函数图像、积分区域、几何意义、数列趋势、概率区域，或 408 的树、图、链表。只写图形描述，不写 SVG。画完在正文里告诉他看图上哪里。不是终止工具。",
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
          const figure = validateFigure(a.figure);
          return { output: `已画出：${caption}`, figure: { type: "figure", figure, caption } };
        } catch (error) {
          return { output: (error as Error).message, isError: true };
        }
      },
    },
    {
      name: "ask_confirm",
      description:
        "问学生一个问题，让他点选回答（计划要不要调整、接下来做什么；讲解懂没懂用 ask_question 带 step 的「你来一步」检查）。给 1–3 个具体选项，第一个是你推荐的，会显示成主按钮；界面下面还有一个输入框，他可以不选、直接打字问。调用后这一回合结束。",
      parameters: {
        type: "object",
        properties: {
          question: { type: "string" },
          options: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 3 },
          explain: { type: "boolean", description: "讲完一段内容后问学生看懂了没有时为 true。" },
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

    /* ── 讲题：判卷 ── */
    {
      name: "log_paper",
      description:
        "讲题阶段判完学生发来的卷子 / 练习照片后调用：每道题一行，服务端逐题记作答、错题带错因进错题本，并给学生一张批改表（每行能纠正、能点「讲这道」）。不结束这一回合：调用后接着简短说结果，问从哪道讲起。",
      parameters: {
        type: "object",
        properties: {
          title: {
            type: "string",
            description: "批改表标题，比如「2024 数学一 · 选择填空」「模拟卷第一部分」",
          },
          subject: { type: "string", enum: SUBJECTS },
          paper: {
            type: "string",
            description: "认出是哪套真题就写，比如「2024 数学一」；认不出不填",
          },
          rows: {
            type: "array",
            description: "卷面上的每道题，按题号顺序",
            items: {
              type: "object",
              properties: {
                no: { type: "string", description: "卷面题号" },
                type: { type: "string", enum: ["单选", "多选", "填空", "解答"] },
                stem: {
                  type: "string",
                  description: "题目原文（看不全就写看得见的部分），公式用 LaTeX",
                },
                point: { type: "string", description: "考点，写具体" },
                answer: {
                  type: "string",
                  description: "学生写的答案（照片里认出来的）；空着没做写空字符串",
                },
                correct: { type: "string", description: "你自己独立解出的正确答案" },
                result: {
                  type: "string",
                  enum: ANSWER_RESULTS,
                  description:
                    "correct 对 / partial 部分对 / careless 粗心错 / wrong 错（这里不用 hinted）",
                },
                score: { type: "number", description: "这道题得的分（卷面分值已知时）" },
                maxScore: { type: "number", description: "这道题的卷面分值" },
                note: {
                  type: "string",
                  description: "一句话：错在哪，或者为什么给这个分；全对可以不写",
                },
                errorType: { type: "string", enum: ERROR_TYPES, description: "错了才写" },
                diagnosis: { type: "string", description: "错了才写：第一处出错的步骤" },
                difficulty: { type: "number", description: "难度档 1–5" },
                questionId: { type: "string", description: "在题库里找到了原题就写它的 id" },
                pointIds: { type: "array", items: { type: "string" } },
              },
              required: [
                "no",
                "type",
                "stem",
                "point",
                "answer",
                "correct",
                "result",
                "difficulty",
              ],
            },
          },
        },
        required: ["title", "subject", "rows"],
      },
      summary: (a: { title: string; rows: unknown[] }) =>
        `判完卷 · ${str(a.title)} · ${a.rows?.length ?? 0} 道题`,
      run: async (
        ctx,
        a: {
          title: string;
          subject: string;
          paper?: string;
          rows: {
            no: string;
            type: string;
            stem: string;
            point: string;
            answer: string;
            correct: string;
            result: AnswerResult;
            score?: number;
            maxScore?: number;
            note?: string;
            errorType?: string;
            diagnosis?: string;
            difficulty: number;
            questionId?: string;
            pointIds?: string[];
          }[];
        },
      ) => {
        const rows = (a.rows ?? []).filter((r) => r && str(r.no));
        if (!rows.length) return { output: "至少一道题", isError: true };
        if (rows.length > 80) return { output: "一次最多 80 道题，分几次判", isError: true };
        const bad = rows.find((r) => !ANSWER_RESULTS.includes(r.result));
        if (bad)
          return {
            output: `第 ${bad.no} 题的结果只能是 ${ANSWER_RESULTS.join(" / ")}`,
            isError: true,
          };
        const nos = rows.map((r) => str(r.no));
        if (new Set(nos).size !== nos.length) return { output: "题号有重复", isError: true };
        // 判卷前先自查两种明显的错（真模型试讲时都出现过），有就退回重判，什么都不写
        const problems: string[] = [];
        for (const r of rows) {
          const qid = str(r.questionId);
          const bank = qid
            ? await ctx.database.db
                .select({ answer: questions.answer })
                .from(questions)
                .where(eq(questions.id, qid))
                .get()
            : undefined;
          const key = choiceKey(bank?.answer);
          const mine = choiceKey(r.correct);
          if (key && mine && key !== mine)
            problems.push(`第 ${str(r.no)} 题：题库里这道题的答案是 ${key}，你写的是 ${mine}`);
          if (
            (r.result === "wrong" || r.result === "careless") &&
            str(r.answer) &&
            sameAnswer(str(r.answer), str(r.correct))
          )
            problems.push(
              `第 ${str(r.no)} 题：学生的答案和你写的正确答案一样，却判了错。重新核对；结果对但过程有错判 partial`,
            );
        }
        if (problems.length)
          return {
            output: `没记下，先改这些再调用 log_paper：\n${problems.join("\n")}`,
            isError: true,
          };
        const arranged = supportsArrangement(ctx.database, ctx.sessionId);
        if (arranged && scopeSession(ctx.database, ctx.sessionId).phase !== "review")
          await enterPhase(ctx, "review", "批改提交的作答");
        const subject = str(a.subject) || "其他";
        const paper = str(a.paper) || null;
        const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

        const out: { row: GradingRow; state: GradingRowState }[] = [];
        for (const r of rows) {
          const at = ctx.now();
          let qid = str(r.questionId);
          if (qid) {
            const hit = await ctx.database.db
              .select({ id: questions.id })
              .from(questions)
              .where(eq(questions.id, qid))
              .get();
            if (!hit) qid = "";
          }
          if (!qid) {
            qid = newId(at);
            await ctx.database.db
              .insert(questions)
              .values({
                id: qid,
                subject,
                source: "会话",
                paper: paper ?? str(a.title),
                number: str(r.no),
                type: str(r.type) || "解答",
                stem: str(r.stem) || `第 ${str(r.no)} 题`,
                answer: str(r.correct) || null,
                answerSource: "AI",
                score: num(r.maxScore),
                topics: r.point ? [str(r.point)] : [],
                sessionId: ctx.sessionId,
                createdAt: new Date(at),
              })
              .run();
            await ctx.database.db
              .insert(questionDifficulty)
              .values({
                questionId: qid,
                level: clampD(r.difficulty),
                standard: 2,
                by: "ai",
                at: new Date(at),
              })
              .run();
            for (const p of pointsFor(r.pointIds, subject, `${str(r.point)} ${str(r.stem)}`))
              await ctx.database.db
                .insert(questionPoints)
                .values({
                  questionId: qid,
                  pointId: p,
                  relation: "tested",
                  at: new Date(at),
                  by: "ai",
                })
                .onConflictDoNothing()
                .run();
          }
          const eventId = await record(
            ctx.database,
            { questionId: qid, messageId: ctx.messageId },
            ctx.sessionId,
            {
              result: r.result,
              at,
              text: str(r.answer),
              score: num(r.score),
              maxScore: num(r.maxScore),
              feedback: str(r.note),
              difficulty: clampD(r.difficulty),
              mistake: {
                errorType: str(r.errorType) || null,
                diagnosis: str(r.diagnosis) || null,
                topic: str(r.point) || null,
              },
            },
          );
          out.push({
            row: {
              no: str(r.no),
              point: str(r.point),
              answer: str(r.answer),
              correct: str(r.correct),
              note: str(r.note),
              maxScore: num(r.maxScore),
              questionId: qid,
            },
            state: { result: r.result, score: num(r.score), eventId },
          });
        }
        const widget = await createWidget(
          ctx.database,
          {
            sessionId: ctx.sessionId,
            messageId: ctx.messageId,
            kind: "grading",
            questionId: null,
            payload: {
              stem: str(a.title) || "批改表",
              source: paper ?? "学生的卷子",
              rows: out.map((x) => x.row),
            },
            state: { rows: out.map((x) => x.state) },
          },
          ctx.now(),
        );
        ctx.emit({ type: "widget", widget });
        if (arranged) return arrangeGrading(ctx, widget, rows);
        const count = (f: (r: AnswerResult) => boolean) => rows.filter((r) => f(r.result)).length;
        const wrong = rows.filter((r) => r.result !== "correct").map((r) => r.no);
        return {
          output: `批改表已给学生（控件 ${widget.id}）：对 ${count((x) => x === "correct")} 道，部分对 ${count((x) => x === "partial" || x === "hinted")} 道，错 ${count((x) => x === "wrong" || x === "careless")} 道；已逐题记作答，错题已进错题本。没全对的：${wrong.join("、") || "无"}。接下来简短说结果，提醒判得不对可以直接在表里纠正，问从哪道讲起（学生点「讲这道」会发来「【讲题】」消息）。`,
        };
      },
    },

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
          if (!leaf)
            return failure("没有结果", "请用考纲章名或完整计分考点 id，细点请用 find_points。");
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
        "记下这次会话讲到了某个考点（讲完一个考点时调用；练过写 practiced，决定跳过写 skipped）。「你来一步」的作答不计为 practiced。下次会话和今日页据此知道讲到哪了。",
      parameters: {
        type: "object",
        properties: {
          point: { type: "string", description: "考点名或考点 id" },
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
        if (!leaf) return { output: pointMissing(subject, str(a.point)), isError: true };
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
      description: "开场资料缺笔记时按关键词补查，返回路径、版本、命中标题和摘录。",
      parameters: {
        type: "object",
        properties: { query: { type: "string", description: "关键词，空格分开" } },
        required: ["query"],
      },
      summary: (a: { query: string }) => `在笔记里找「${a.query}」`,
      run: async (ctx, a: { query: string }) => {
        if (!str(a.query).trim()) return failure("参数错误", "请给笔记关键词。");
        const root = await vaultOf(ctx);
        if (!root)
          return failure(
            "证据不足",
            "未设置或无法访问笔记库。先按考纲或附件讲，需笔记时请学生在设置里选库。",
          );
        let hits: ReturnType<typeof searchNotes>;
        try {
          hits = searchNotes(root, str(a.query), 10);
        } catch {
          return failure("不允许", "无法读取笔记目录，请检查权限或按考纲继续。");
        }
        return hits.length
          ? {
              output: hits.map(({ path, snippet, version, 命中 }) => ({
                path,
                version,
                命中: 命中.slice(0, 2),
                snippet: snippet.slice(0, 160),
              })),
            }
          : failure("没有结果", "换章节名搜索，或直接用考纲。");
      },
    },
    {
      name: "notes_read",
      description:
        "按路径看笔记。长文先给目录、重点和摘录。按标题或位置续读，带上 version，nextOffset 是下一页位置。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          query: { type: "string", description: "摘录关键词" },
          heading: { type: "string", description: "完整标题，不含 # 前缀" },
          offset: { type: "integer", minimum: 0 },
          version: { type: "string" },
          index: { type: "boolean", description: "分页查全部标题和标记位置" },
        },
        required: ["path"],
      },
      summary: (a: { path: string }) => `读了笔记 · ${str(a.path).replace(/\.md$/, "")}`,
      run: async (ctx, a: NoteSelection & { path: string }) => {
        if (!str(a.path).trim()) return failure("参数错误", "传 notes_search 给出的路径。");
        const root = await vaultOf(ctx);
        if (!root)
          return failure(
            "证据不足",
            "笔记库不可用。按考纲或附件继续，需笔记时请学生在设置里选库。",
          );
        let text: string | null;
        try {
          text = readNote(root, /\.md$/i.test(a.path) ? a.path : `${a.path}.md`);
        } catch {
          return failure(
            "不允许",
            "只能读取库内可访问的 Markdown 文件，使用 notes_search 给出的路径。",
          );
        }
        if (text === null) return failure("没有结果", "没有这篇笔记，用 notes_search 更新路径。");
        return notePage(text, a);
      },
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
            description: "一两句话：这次学了什么、哪里还弱、下次先做什么",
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
            n: kind === "practice" ? Math.max(1, Math.min(30, Math.round(Number(it.n) || 1))) : 0,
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
        if (!items.length)
          return { output: "至少一个考点；这次会话没有可结算的内容就直接告诉学生", isError: true };
        // 模型计划走完直接给结算表、没先 set_phase 时，阶段条也要走到「结算」
        if (s.phase === "diagnose") {
          const pending = await prepareScopePlan(ctx);
          if (pending) return pending;
        }
        if (s.phase !== "settle") await enterPhase(ctx, "settle", "这次的内容走完了，结算一下");
        const route = (await currentScope(ctx))?.state?.scope?.route;
        const nextPoint =
          route?.now.find((id) => !route.details?.completed.includes(id)) ?? route?.later[0];
        const nextName = nextPoint ? POINT_BY_ID.get(nextPoint)?.name : undefined;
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
                items,
                coversUpTo,
                studySeconds: Number(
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
        "判学生在填空 / 解答控件里的作答（收到「【作答】」后先调用这个，再讲评）。普通题会写进作答记录，答错的自动进错题本。「你来一步」只在卡片上写评判结果。",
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
          feedback: { type: "string", description: "一句判分说明，学生会看到" },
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
        const widgetId = str(a.widgetId);
        const step = (await getWidget(ctx.database, widgetId))?.payload.step === true;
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
              output: "这道题没有对应的教学解法，或解法序号不对；看不出路线时不填 route",
              isError: true,
            };
        }
        try {
          const widget = await gradeWidget(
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
            output: `已记录：${a.result}${route?.skipped.length ? `；本次未用到的方法保留待验证：${route.skipped.map((id) => id.split("#").pop()).join("、")}` : ""}${a.result === "wrong" || a.result === "careless" ? "，已进错题本，可以用 log_mistake 补错因" : ""}`,
          };
        } catch (err) {
          return { output: (err as Error).message, isError: true };
        }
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
          difficulty: { type: "number" },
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
        const at = ctx.now();
        const id = newId(at);
        await ctx.database.db
          .insert(questions)
          .values({
            id,
            subject: str(a.subject),
            source: "会话",
            type: "解答",
            stem: str(a.question),
            topics: [str(a.topic)],
            sessionId: ctx.sessionId,
            createdAt: new Date(at),
          })
          .run();
        const pts = pointsFor(a.pointIds, str(a.subject), `${str(a.topic)} ${str(a.question)}`);
        await new AnswersRepo(ctx.database.db).record({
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
        return { output: "已记录" };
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
          diagnosis: { type: "string", description: "错在哪一步、学生写的是什么、为什么错" },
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
        const w = ctx.database.sqlite
          .prepare(
            "SELECT question_id, json_extract(payload, '$.step') AS step FROM widgets WHERE id = ? AND session_id = ?",
          )
          .get(str(a.widgetId), ctx.sessionId) as Row | undefined;
        if (!w?.question_id) return { output: "这个会话里没有这个控件", isError: true };
        if (w.step === 1) return { output: "这是你来一步，不记录错题。" };
        const m = await ctx.database.db
          .select()
          .from(mistakes)
          .where(eq(mistakes.questionId, String(w.question_id)))
          .get();
        if (!m) return { output: "这道题不在错题本里（学生答对了？）", isError: true };
        await ctx.database.db
          .update(mistakes)
          .set({
            errorType: str(a.errorType),
            diagnosis: str(a.diagnosis),
            ...(a.topic ? { topic: a.topic } : {}),
          })
          .where(eq(mistakes.id, m.id))
          .run();
        return { output: "已补上错因" };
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
        const nodes = (a.nodes ?? []).filter((n) => n && str(n.id) && str(n.label));
        if (!nodes.length) return { output: "至少一个节点", isError: true };
        const ids = new Set(nodes.map((n) => n.id));
        // 一条前置都没给，计划图就只是一排散点（真模型试讲时出现过）：退回去重画
        if (
          !studyFlow(ctx.database, ctx.sessionId) &&
          nodes.length >= 3 &&
          !nodes.some((n) => (n.after ?? []).some((f) => ids.has(f)))
        )
          return {
            output:
              "每个节点（第一个除外）都要用 after 写前置节点 id。并列的节点挂在同一个前置下面，画成有分叉的图，最后几支汇到「真题综合」。重新调用 plan_init。",
            isError: true,
          };
        const route = (await currentScope(ctx))?.state?.scope?.route;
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
          const pending = await prepareScopePlan(ctx);
          if (pending) return pending;
          await enterPhase(ctx, "plan", "摸底收尾，安排后续学习");
        }
        const planId = newId(ctx.now());
        await ctx.database.db
          .update(plans)
          .set({ active: false })
          .where(eq(plans.sessionId, ctx.sessionId))
          .run();
        await ctx.database.db
          .insert(plans)
          .values({
            id: planId,
            sessionId: ctx.sessionId,
            title: str(a.title) || "计划",
            active: true,
            createdAt: at,
            updatedAt: at,
          })
          .run();
        const STATUSES = ["todo", "doing", "done", "weak"];
        for (const [ord, n] of nodes.entries())
          await ctx.database.db
            .insert(planNodes)
            .values({
              id: `${planId}:${n.id}`,
              planId,
              label: str(n.label).slice(0, 24),
              detail: str(n.detail) || null,
              pointIds: n.pointIds ?? null,
              status: (STATUSES.includes(str(n.status)) ? n.status : "todo") as "todo",
              ord,
              messageId: null,
              doneAt: null,
            })
            .run();
        for (const n of nodes)
          for (const f of n.after ?? [])
            if (ids.has(f))
              await ctx.database.db
                .insert(planEdges)
                .values({ planId, fromId: `${planId}:${f}`, toId: `${planId}:${n.id}` })
                .onConflictDoNothing()
                .run();
        const plan = await loadPlan(ctx.database, ctx.sessionId);
        if (plan) ctx.emit({ type: "plan", plan });
        return {
          output: `计划图已画好（${nodes.length} 个节点）。之后用 plan_update 改节点状态，节点 id 用你给的短 id。${route?.later[0] ? `收尾时可提醒学生下次从「${POINT_BY_ID.get(route.later[0])?.name ?? route.later[0]}」接上。` : ""}`,
        };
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
        if (!node) return { output: `计划图里没有节点 ${a.nodeId}`, isError: true };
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
      run: async (ctx, args) => {
        const denied = studyDenial(ctx, tool.name, args);
        if (denied) return { output: denied, isError: true };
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
          const status = await diagnosisProgress(ctx.database, ctx.sessionId);
          if (!status && supportsArrangement(ctx.database, ctx.sessionId))
            return failure("不允许", "没有可用的诊断安排，按当前路线继续。");
          if (status?.widget.status === "answered") {
            const stop = diagnosisStop(status);
            if (stop) return { output: { 收尾: stop }, isError: true };
            if (status.attempts.some((q) => q.status === "open" || q.pending))
              return { output: "请先完成上一道测底题。", isError: true };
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
