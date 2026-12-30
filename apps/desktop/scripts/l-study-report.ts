import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { questionCalls, teachingBeforeCard } from "../../../packages/agent/src/teaching.ts";
import {
  type StudyArrangement,
  type StudyTaskRecord,
  WIDGET_ASKS,
} from "../../../packages/agent/src/types.ts";
import { normalizeStudySetup, STUDY_MODES } from "../../../packages/core/src/study-setup.ts";
import type { MessagePart } from "../../../packages/db/src/schema.ts";

interface Message {
  id: string;
  seq: number;
  role: string;
  phase: string | null;
  created_at: number;
  input_tokens: number | null;
  output_tokens: number | null;
  parts: MessagePart[];
}
interface Widget {
  id: string;
  kind: string;
  message_id: string;
  seq: number;
  created_at: number;
  payload: {
    continueStudy?: boolean;
    options?: { text: string }[];
    phase?: string;
    step?: boolean;
    retest?: boolean;
    arrangement?: StudyArrangement;
  };
  state: { stepAction?: string; tasks?: StudyTaskRecord[]; arrangement?: StudyArrangement };
}
interface Usage {
  at: number;
  ms: number | null;
  cached_tokens: number | null;
  context_tokens: number | null;
  cache_write_tokens: number | null;
  breakdown: { system: number; tools: number; toolResults: number } | null;
}
interface Call {
  name: string;
  seq: number;
  input: unknown;
  id: string;
  output?: string;
  failure?: string;
  sameTurn: boolean;
  adjacent: boolean;
  identical: boolean;
}

function failureType(output: string) {
  const tagged = /^【(参数错误|没有结果|证据不足|不允许|版本过期)】/.exec(output)?.[1];
  if (tagged) return tagged;
  if (/证据不足|请引用|不足以单独/.test(output)) return "证据不足";
  if (/不在错题本|没有这道题|不存在/.test(output)) return "记录不存在";
  if (/找不到考点|一章或一个专题|参数|Invalid arguments/.test(output)) return "参数错误";
  if (/过期|版本不符/.test(output)) return "版本过期";
  if (/不允许|尚不能|未讲|没讲过|只确认一次/.test(output)) return "流程拒绝";
  return "其他";
}

// 以调用所在消息为截止依据。结果通常在题卡创建之后才落库，仍归到对应调用。
function pairCalls(messages: Message[]) {
  const calls: Call[] = [];
  const pending = new Map<string, Call>();
  let previous: Call[] = [];
  let current: Call[] = [];
  for (const m of messages) {
    if (m.role === "user") {
      previous = current;
      current = [];
    }
    for (const part of m.parts) {
      if (part.type === "tool_call") {
        const matches = (c: Call) => c.name === part.name && isDeepStrictEqual(c.input, part.input);
        const call: Call = {
          name: part.name,
          seq: m.seq,
          id: part.id,
          input: part.input,
          sameTurn: current.some(matches),
          adjacent: previous.some(matches),
          identical: false,
        };
        current.push(call);
        calls.push(call);
        pending.set(part.id, call);
      } else if (part.type === "tool_result") {
        const call = pending.get(part.id);
        if (!call) continue;
        pending.delete(part.id);
        call.output =
          typeof part.output === "string" ? part.output : JSON.stringify(part.output ?? null);
        if (part.isError) call.failure = failureType(call.output);
        call.identical =
          call.adjacent &&
          previous.some(
            (c) =>
              c.name === call.name &&
              isDeepStrictEqual(c.input, call.input) &&
              c.output === call.output,
          );
      }
    }
  }
  return calls;
}

const sum = (items: number[]) => items.reduce((a, b) => a + b, 0);
function complete(items: (number | null | undefined)[]) {
  return items.length && items.every((v): v is number => typeof v === "number") ? sum(items) : null;
}
function toolSummary(calls: Call[]) {
  const lengths = calls
    .flatMap((c) => (c.output === undefined ? [] : [[...c.output].length]))
    .sort((a, b) => a - b);
  const failures: Record<string, number> = {};
  for (const c of calls) if (c.failure) failures[c.failure] = (failures[c.failure] ?? 0) + 1;
  const mid = lengths.length / 2;
  return {
    calls: calls.length,
    missing: calls.length - lengths.length,
    errors: sum(Object.values(failures)),
    failures,
    empty: calls.filter(
      (c) => !c.failure && /^(没找到|没有结果|未找到|无结果)/.test(c.output ?? ""),
    ).length,
    medianChars: lengths.length
      ? ((lengths[Math.ceil(mid) - 1] ?? 0) + (lengths[Math.floor(mid)] ?? 0)) / 2
      : null,
    maxChars: lengths.at(-1) ?? null,
    chars: sum(lengths),
    sameTurn: calls.filter((c) => c.sameTurn).length,
    adjacent: calls.filter((c) => c.adjacent).length,
    identical: calls.filter((c) => c.identical).length,
  };
}
function tools(calls: Call[]) {
  const groups = new Map<string, Call[]>();
  for (const c of calls) {
    const group = groups.get(c.name) ?? [];
    group.push(c);
    groups.set(c.name, group);
  }
  return {
    total: toolSummary(calls),
    byTool: Array.from(groups, ([name, group]) => ({ name, ...toolSummary(group) })).sort(
      (a, b) => b.chars - a.chars,
    ),
  };
}

const isQuestion = (w: Widget) => WIDGET_ASKS.some((k) => k === w.kind);
function arrangement(w: Widget) {
  return w.state.arrangement ?? w.payload.arrangement;
}
function isArrangement(w: Widget) {
  return !!arrangement(w) || w.kind === "arrangement";
}

// 只用确认时的预计和已结束任务，时间上限不是工作量，进行中或跳过不能当作提前完成。
function estimates(widgets: Widget[], actual: number | null) {
  const initial = widgets.map(arrangement).find((a) => a?.selected);
  const minutes = initial?.selected
    ? (initial.initialMinutes ?? initial.levels[initial.selected]?.nowMinutes)
    : undefined;
  const estimatedMs = minutes == null ? null : minutes * 60000;
  const tasks = widgets
    .flatMap((w) => w.state.tasks ?? [])
    .filter((t) => t.status === "done" || t.status === "weak")
    .map((t) => ({
      unitId: t.unitId,
      version: t.arrangementVersion,
      baseSeconds: t.baseSeconds,
      actualSeconds: t.actualSeconds,
      deltaSeconds: t.actualSeconds - t.baseSeconds,
    }));
  return {
    estimatedMs,
    actualMs: actual,
    deltaMs: estimatedMs == null || actual == null ? null : actual - estimatedMs,
    tasks,
  };
}

function teaching(m: Message) {
  return (
    m.role === "assistant" &&
    (m.phase === "teach" || m.phase === "review") &&
    teachingBeforeCard(m.parts).visible
  );
}

// 首题前允许一两句任务说明。只抓明确的讲解信号，不按是否出现某个知识点名称判。
export function lessonBeforeQuestion(
  messages: readonly {
    seq: number;
    role: string;
    parts: readonly { type: string; name?: string; input?: unknown; text?: string }[];
  }[],
  start: number,
  end: number,
) {
  let intro = "";
  for (const m of messages) {
    if (m.role !== "assistant" || m.seq <= start || m.seq > end) continue;
    for (const p of m.parts) {
      if (p.type === "tool_call") {
        if (m.seq === end && questionCalls.has(p.name ?? "")) break;
        if (p.name === "mark_taught" && (p.input as { status?: string })?.status === "taught")
          return true;
      }
      if (p.type === "text") intro += `${p.text}\n`;
    }
  }
  const sentences = intro.split(/[。！？!?]+/u).filter((s) => s.trim());
  const task =
    /^(?:第\s*\d+\s*题|先(?:做|算(?=(?:一|这|那|下|第|道|个|[0-9]))|来|试|回忆|独立|看一|测|写|用(?:你|这道))|请|试|独立|自己|你来|你独立|(?:交卷|测完|做完|答完)后|我们|这次|本题|这道|直接|只需|不用|不必|写出|算出|做一|回忆|查漏|摸底|测底)/u;
  const explanation = sentences.some(
    (s) =>
      !task.test(s.trim().replace(/^\*+/, "")) &&
      teachingBeforeCard([{ type: "text", text: `${s}。` }]).visible,
  );
  return (
    explanation ||
    sentences.length > 2 ||
    (intro.match(/(?:^|\n)\s*\d+[.、)]\s*/g) ?? []).length >= 2 ||
    (intro.match(/[=＝]/g) ?? []).length >= 2
  );
}

interface Session {
  id: string;
  date: string;
  setup: string | null;
  created_at: number;
}
export interface Filter {
  session?: string;
  date?: string;
  mode?: string;
}

function readSession(db: DatabaseSync, s: Session, filter: Filter) {
  const read = (sql: string) => db.prepare(sql).all(s.id);
  const messages = read(`SELECT id,seq,role,phase,created_at,input_tokens,output_tokens,parts
    FROM messages WHERE session_id=? ORDER BY seq`).map((m) => ({
    ...m,
    parts: JSON.parse(String(m.parts)),
  })) as Message[];
  const widgets =
    read(`SELECT w.id,w.kind,w.message_id,w.created_at,m.seq,w.payload,w.state FROM widgets w
    JOIN messages m ON w.message_id=m.id WHERE w.session_id=? ORDER BY m.seq,w.created_at,w.rowid`).map(
      (w) => ({
        ...w,
        payload: JSON.parse(String(w.payload)),
        state: JSON.parse(String(w.state ?? "{}")),
      }),
    ) as Widget[];
  const first = messages.find((m) => m.role === "user");
  const openingText = first?.parts.find((p) => p.type === "text")?.text;
  const grading = widgets.find((w) => w.kind === "grading");
  const mode = normalizeStudySetup(JSON.parse(s.setup ?? "null"), openingText, !!grading).mode;
  if (filter.mode && filter.mode !== mode && !(mode && STUDY_MODES[mode] === filter.mode)) return;
  const usage =
    read(`SELECT at,ms,cached_tokens,context_tokens,cache_write_tokens,breakdown FROM model_usage
    WHERE session_id=? AND purpose='session' AND slot='main' ORDER BY at,rowid`).map((u) => ({
      ...u,
      breakdown: JSON.parse(String(u.breakdown)),
    })) as Usage[];
  const segments = read("SELECT started_at,ended_at,seconds FROM study_time WHERE session_id=?");
  const phases = read(
    "SELECT phase, message_id, at FROM session_phases WHERE session_id=? ORDER BY at,rowid",
  );
  for (const m of messages) {
    if (!m.phase) {
      const phase = phases.findLast((p) => Number(p.at) <= m.created_at && p.message_id !== m.id);
      if (phase) m.phase = String(phase.phase);
    }
  }
  const start = first?.created_at ?? s.created_at;
  const calls = pairCalls(messages);
  const questions = widgets.filter(isQuestion);
  const question = questions[0];
  const formalQuestions = questions.filter(
    (w) => !w.payload.step && !w.payload.retest && w.payload.phase !== "diagnose",
  ).length;
  const lecture = messages.find(teaching);
  const card = widgets.find(isArrangement);
  const scope = widgets.find((w) => w.kind === "scope");
  const draw = questions.find((w) => w.state.stepAction === "draw");
  const afterDraw = draw && questions.find((w) => w.seq > draw.seq);
  const continuedAfterDraw =
    !!draw &&
    widgets.some(
      (w) =>
        w.seq > draw.seq &&
        w.seq < (afterDraw?.seq ?? Infinity) &&
        w.kind === "confirm" &&
        (w.payload.continueStudy || w.payload.options?.some((o) => o.text === "继续")),
    );
  // 以实际返回为准，确认后第一次补查若落空，只检查它之后的请求。
  const miss = calls.find(
    (c) => c.name === "find_points" && !c.failure && c.output?.includes('"pointLookupMiss":true'),
  );
  const match = card && arrangement(card);
  const noPoints =
    mode === "explain" &&
    card &&
    !match?.units?.some((u) => u.pointIds.length) &&
    (match?.pointLookupMiss || miss);
  const afterMiss =
    noPoints && card ? calls.filter((c) => c.seq > Math.max(card.seq, miss?.seq ?? -1)) : [];
  const repeatPointLookup = afterMiss.some((c) => ["find_points", "exam_focus"].includes(c.name));
  const inventedPoint = afterMiss.some(
    (c) => c.name === "ask_question" && !!(c.input as { pointIds?: unknown[] })?.pointIds?.length,
  );
  const refreshBeforeQuestion =
    mode === "refresh" &&
    !!question &&
    lessonBeforeQuestion(messages, card?.seq ?? -1, question.seq);
  const end = {
    seq: Infinity,
    created_at: Math.max(messages.at(-1)?.created_at ?? start, widgets.at(-1)?.created_at ?? start),
  };
  type Cut = { seq: number; created_at: number };
  function cacheRate(requests: Usage[]) {
    const context = complete(requests.map((u) => u.context_tokens));
    const cached = complete(requests.map((u) => u.cached_tokens));
    return context && cached != null ? cached / context : null;
  }
  function measure(cut: Cut) {
    const included = messages.filter((m) => m.seq <= cut.seq);
    const replies = included.filter((m) => m.role === "assistant");
    // at 是请求开始。假模型的下一请求可能同毫秒开始，以已保存回复数消除边界并列。
    const requests = usage.filter(
      (u, i) =>
        cut === end || u.at < cut.created_at || (u.at === cut.created_at && i < replies.length),
    );
    const toolCalls = calls.filter((c) => c.seq <= cut.seq);
    const students = included.filter((m) => m.role === "user");
    const until = cut.created_at;
    const active = segments.filter(
      (t) => Number(t.started_at) < until && Number(t.ended_at) > start,
    );
    const studyMs = active.length
      ? sum(
          active.map((t) => {
            const a = Number(t.started_at),
              b = Number(t.ended_at);
            if (a >= start && b <= until) return Number(t.seconds) * 1000;
            return Math.max(0, Math.min(b, until) - Math.max(a, start));
          }),
        )
      : null;
    return {
      elapsedMs: cut.created_at - start,
      modelMs: complete(requests.map((u) => u.ms)),
      studyMs,
      waitMs: sum(
        included.map((m, i) =>
          m.role === "user" && i > 0
            ? m.created_at - (included[i - 1]?.created_at ?? m.created_at)
            : 0,
        ),
      ),
      students: students.length,
      requests: requests.length,
      calls: toolCalls.length,
      input: complete(replies.flatMap((m) => m.input_tokens ?? [])),
      output: complete(replies.flatMap((m) => m.output_tokens ?? [])),
      cacheRead: complete(requests.map((u) => u.cached_tokens)),
      cacheWrite: complete(requests.map((u) => u.cache_write_tokens)),
      system: complete(requests.map((u) => u.breakdown?.system)),
      definitions: complete(requests.map((u) => u.breakdown?.tools)),
      toolResults: complete(requests.map((u) => u.breakdown?.toolResults)),
      returnChars: sum(toolCalls.map((c) => [...(c.output ?? "")].length)),
    };
  }
  const at = (cut?: Cut) => (cut ? measure(cut) : null);
  const total = measure(end);
  const firstContent = [lecture, question, grading]
    .filter((c) => !!c)
    .sort((a, b) => a.seq - b.seq)[0];
  const opening = at(firstContent);
  const firstContext = usage[0]?.breakdown;
  const diagnostic = questions.filter(
    (w) => (w.payload.phase ?? messages.find((m) => m.id === w.message_id)?.phase) === "diagnose",
  );
  const beforeTeach = messages.filter(
    (m) => m.role === "user" && m !== first && m.seq < (lecture?.seq ?? Infinity),
  );
  const confirmations = beforeTeach.filter((m) =>
    m.parts.some(
      (p) =>
        (p.type === "command" &&
          p.name === "arrangement" &&
          p.text.startsWith("【学习安排】开始学习")) ||
        (p.type === "answer" &&
          widgets.some(
            (w) =>
              w.id === p.widgetId &&
              (w.kind === "confirm" || w.kind === "scope" || isArrangement(w)),
          )),
    ),
  );

  // 以学生看到的卡片计数。被拦下的尝试只计工具错误。讲解与出题同条时按块顺序核对。
  const taught = new Set<string>();
  let untaught = 0;
  for (const m of messages) {
    const cards = questions.filter((w) => w.message_id === m.id);
    if (cards.length && (!lecture || m.seq < lecture.seq)) {
      untaught += cards.length;
      continue;
    }
    for (const p of m.parts) {
      if (
        p.type === "text" &&
        m.role === "assistant" &&
        (m.phase === "teach" || m.phase === "review")
      ) {
        for (const id of p.taught ?? []) taught.add(id);
      }
      if (!cards.length || p.type !== "tool_call" || !questionCalls.has(p.name)) continue;
      const call = calls.find((c) => c.seq === m.seq && c.id === p.id);
      if (call?.failure) continue;
      const ids = (p.input as { pointIds?: string[] } | null)?.pointIds;
      if (taught.size && Array.isArray(ids) && ids.some((id) => !taught.has(id))) untaught++;
    }
  }
  return {
    calls,
    report: {
      id: s.id,
      date: s.date,
      mode: mode ?? null,
      firstContext: firstContext
        ? { ...firstContext, systemAndTools: firstContext.system + firstContext.tools }
        : null,
      firstCacheRate: cacheRate(usage.slice(0, 1)),
      openingCacheRate: opening ? cacheRate(usage.slice(0, opening.requests)) : null,
      cacheRate: cacheRate(usage),
      scope: at(scope),
      arrangement: at(card),
      lecture: at(lecture),
      question: at(question),
      grading: at(grading),
      opening,
      total,
      estimates: estimates(widgets, complete(segments.map((t) => Number(t.seconds) * 1000))),
      untaught: mode === "learn" || mode === "explain" || mode === "paper-review" ? untaught : null,
      studyNudges: messages.filter(
        (m) =>
          m.role === "assistant" &&
          m.parts.some((p) => p.type === "provider_message" && p.studyNudge),
      ).length,
      diagnostic: diagnostic.length,
      questions: questions.length,
      formalQuestions,
      confirmations: confirmations.length,
      continuedAfterDraw,
      repeatPointLookup,
      inventedPoint,
      refreshBeforeQuestion,
      tools: tools(calls),
    },
  };
}

export function collectStats(db: DatabaseSync, filter: Filter = {}, replay = false) {
  const rows = db
    .prepare(`SELECT id,created_at,setup,date(created_at/1000,'unixepoch','localtime') AS date
    FROM sessions WHERE parent_id IS NULL AND archived_from IS NULL ORDER BY created_at DESC`)
    .all() as unknown as Session[];
  const found = rows
    .filter(
      (s) =>
        (!filter.session || s.id === filter.session) && (!filter.date || s.date === filter.date),
    )
    .map((s) => readSession(db, s, filter))
    .filter((s) => !!s);
  const sessions = found.map((s) => s.report);
  const firstQuestions = sessions.map((s) => s.question).filter((q) => !!q);
  const totals = Object.fromEntries(
    Object.keys(firstQuestions[0] ?? {}).map((k) => [
      k,
      complete(firstQuestions.map((q) => q[k as keyof typeof q])),
    ]),
  );
  const mean = (values: number[]) => (values.length ? sum(values) / values.length : null);
  return {
    sessions,
    // 只在合成回放输出原文，常规统计不导出会话内容。
    toolErrors: replay
      ? found.flatMap((s) =>
          s.calls
            .filter((c) => c.failure)
            .map((c) => ({
              seq: c.seq,
              id: c.id,
              name: c.name,
              input: [...JSON.stringify(c.input ?? null)].slice(0, 1600).join(""),
              error: c.output ?? "",
            })),
        )
      : undefined,
    firstQuestions: {
      count: firstQuestions.length,
      totals,
      averages: {
        scopeMs: mean(sessions.flatMap((s) => (s.scope ? [s.scope.elapsedMs] : []))),
        elapsedMs: mean(firstQuestions.map((q) => q.elapsedMs)),
        modelMs: mean(firstQuestions.flatMap((q) => (q.modelMs === null ? [] : [q.modelMs]))),
        waitMs: mean(firstQuestions.map((q) => q.waitMs)),
      },
    },
    tools: tools(found.flatMap((s) => s.calls)),
  };
}

export function markdown(report: ReturnType<typeof collectStats>) {
  const lines = [
    "# 学习会话统计",
    "",
    "时间单位为秒。系统、定义、工具上下文为估算 token，按请求累加。输入、输出、缓存读写单列。缺失记为 —。",
  ];
  const row = (...cells: unknown[]) =>
    lines.push(
      `| ${cells
        .map((c) =>
          String(c ?? "—")
            .replaceAll("|", "\\|")
            .replaceAll("\n", " "),
        )
        .join(" | ")} |`,
    );
  const table = (...labels: string[]) => {
    lines.push("");
    row(...labels);
    row(...labels.map(() => "---"));
  };
  const seconds = (ms?: number | null) => (ms == null ? null : (ms / 1000).toFixed(1));
  table(
    "日期",
    "情况",
    "会话",
    "范围",
    "安排",
    "首次讲课",
    "首题",
    "题卡",
    "测底题",
    "未讲先考",
    "讲解兜底次数",
    "开讲前确认",
    "本次初估",
    "累计有效用时",
    "偏差",
  );
  for (const s of report.sessions)
    row(
      s.date,
      s.mode && STUDY_MODES[s.mode],
      s.id,
      seconds(s.scope?.elapsedMs),
      seconds(s.arrangement?.elapsedMs),
      seconds(s.lecture?.elapsedMs),
      seconds(s.question?.elapsedMs),
      s.questions,
      s.diagnostic,
      s.untaught,
      s.studyNudges,
      s.confirmations,
      seconds(s.estimates.estimatedMs),
      seconds(s.estimates.actualMs),
      seconds(s.estimates.deltaMs),
    );
  table(
    "会话",
    "截止",
    "经过",
    "模型",
    "学生等待",
    "有效学习",
    "学生操作",
    "请求",
    "调用",
    "输入",
    "输出",
    "缓存读",
    "缓存写",
    "系统",
    "定义",
    "工具上下文",
    "返回字符",
  );
  const metrics = (id: string, label: string, v: Record<string, number | null>) =>
    row(
      id,
      label,
      seconds(v.elapsedMs),
      seconds(v.modelMs),
      seconds(v.waitMs),
      seconds(v.studyMs),
      v.students,
      v.requests,
      v.calls,
      v.input,
      v.output,
      v.cacheRead,
      v.cacheWrite,
      v.system,
      v.definitions,
      v.toolResults,
      v.returnChars,
    );
  for (const s of report.sessions) {
    const id = s.id.slice(0, 8);
    for (const [key, label] of [
      ["scope", "范围"],
      ["arrangement", "安排"],
      ["lecture", "首次讲课"],
      ["question", "首题"],
      ["grading", "批改表"],
      ["total", "全程"],
    ] as const) {
      if (s[key]) metrics(id, label, s[key]);
    }
  }
  if (report.firstQuestions.count) metrics("合计", "首题", report.firstQuestions.totals);
  const avg = report.firstQuestions.averages;
  if (report.firstQuestions.count)
    lines.push(
      "",
      `平均到范围卡 ${seconds(avg.scopeMs) ?? "—"} 秒，到首题 ${seconds(avg.elapsedMs)} 秒，其中模型 ${seconds(avg.modelMs) ?? "—"} 秒，学生等待 ${seconds(avg.waitMs)} 秒。`,
    );
  lines.push(
    "",
    "缓存命中率按缓存读取 token 除以供应商输入总量计算。开场截止到首次讲解、首题或批改表。",
  );
  const rate = (ratio: number | null) => (ratio == null ? null : `${(ratio * 100).toFixed(1)}%`);
  table(
    "会话",
    "首请求系统",
    "首请求工具定义",
    "两项合计",
    "首请求命中率",
    "开场命中率",
    "全程命中率",
  );
  for (const s of report.sessions) {
    const c = s.firstContext;
    row(
      s.id.slice(0, 8),
      c?.system,
      c?.tools,
      c?.systemAndTools,
      rate(s.firstCacheRate),
      rate(s.openingCacheRate),
      rate(s.cacheRate),
    );
  }
  const tasks = report.sessions.flatMap((s) => s.estimates.tasks.map((t) => ({ ...t, id: s.id })));
  if (tasks.length) {
    table("会话", "版本", "单元", "初估", "实际", "偏差");
    for (const t of tasks)
      row(t.id, t.version, t.unitId, t.baseSeconds, t.actualSeconds, t.deltaSeconds);
  }
  table(
    "工具",
    "调用",
    "缺返回",
    "报错",
    "分类",
    "未命中",
    "中位字符",
    "最长",
    "累计字符",
    "同轮重复",
    "相邻轮重复",
    "其中返回相同",
  );
  for (const t of [...report.tools.byTool, { name: "合计", ...report.tools.total }]) {
    row(
      t.name,
      t.calls,
      t.missing,
      t.errors,
      Object.entries(t.failures)
        .map(([k, v]) => k + v)
        .join("、") || "—",
      t.empty,
      t.medianChars,
      t.maxChars,
      t.chars,
      t.sameTurn,
      t.adjacent,
      t.identical,
    );
  }
  if (report.toolErrors?.length) {
    table("消息序号", "调用 ID", "工具", "报错原文（前 300 字）");
    for (const e of report.toolErrors)
      row(e.seq, e.id, e.name, [...e.error].slice(0, 300).join(""));
  }
  return lines.join("\n");
}
