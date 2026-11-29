import {
  type AnswerResult,
  GAP_PATTERN,
  gapReview,
  guessPoints,
  POINT_BY_ID,
  POINTS_BY_LEAF,
  type QuestionKnowledge,
  requestedTopic,
  teachingUse,
  topicMethods,
  topicScope,
} from "@vesper/core";
import {
  type Database,
  messages,
  questionCounts,
  readQuestionKnowledge,
  widgets,
} from "@vesper/db";
import { and, desc, eq } from "drizzle-orm";
import type { ScopeGroup, ScopeMark, ToolContext, ToolDef, WidgetView } from "./types.ts";
import { createWidget } from "./widgets.ts";

const str = (v: unknown) => (typeof v === "string" ? v : "");
const leafOf = (pointId: string) => pointId.split("#")[0] ?? pointId;

/** 学生作答证据保留原题结果。未观察到使用的可选方法不产生证据。 */
function answerEvidence(database: Database, sessionId?: string) {
  const filter = sessionId === undefined ? "" : " WHERE e.session_id = ?";
  const rows = database.sqlite
    .prepare(
      `SELECT e.id, e.question_id, e.result, e.at, e.point_ids, e.answer_text, e.answer_choice, e.session_id, e.photo_path, e.ink_id, q.type,
              (SELECT w.state FROM widgets w WHERE w.event_id = e.id LIMIT 1) AS widget_state
         FROM answer_events e JOIN questions q ON q.id=e.question_id${filter} ORDER BY e.at, e.rowid`,
    )
    .all(...(sessionId === undefined ? [] : [sessionId])) as {
    id: string;
    question_id: string;
    result: AnswerResult;
    at: number;
    point_ids: string | null;
    answer_text: string | null;
    answer_choice: string | null;
    session_id: string | null;
    photo_path: string | null;
    ink_id: string | null;
    type: string;
    widget_state: string | null;
  }[];
  const questionIds = [...new Set(rows.map((r) => r.question_id))];
  const points = new Map(
    readQuestionKnowledge(database.sqlite, { questionIds }).map((q) => [q.id, q.tested]),
  );
  return rows.map(({ widget_state, ...r }) => {
    const observed: string[] = JSON.parse(r.point_ids ?? "[]") ?? [];
    const route = (JSON.parse(widget_state ?? "null") as WidgetView["state"])?.route;
    const ids = observed.length ? observed : (points.get(r.question_id) ?? []);
    // 记录了实际解法时，该解法的方法算本次观察到的细点；被这条解法绕开的目标不算
    return {
      ...r,
      route,
      ids: route
        ? [...new Set([...ids.filter((id) => !route.skipped.includes(id)), ...route.methods])]
        : ids,
    };
  });
}

export function pointStats(database: Database, ids: string[]) {
  const requested = new Set(ids);
  const out = new Map<string, { n: number; ok: number }>();
  for (const e of answerEvidence(database))
    for (const id of e.ids) {
      if (!requested.has(id)) continue;
      const stat = out.get(id) ?? { n: 0, ok: 0 };
      stat.n++;
      if (e.result === "correct") stat.ok++;
      out.set(id, stat);
    }
  return out;
}

export const statText = (s: { n: number; ok: number } | undefined) =>
  s ? `${s.n} 次作答，整题独立答对 ${s.ok} 次` : "没测过";

/** 缺主考题的细点可用的取证办法：教学草稿里的单步诊断（绑定原题）和缺口核查结论。 */
export function pointDiagnostics(
  bank: readonly {
    id: string;
    paper: string | null;
    number: string | null;
    teaching?: { id: string } | undefined;
  }[],
  pointId: string,
) {
  const use = teachingUse(pointId);
  const review = gapReview(pointId);
  type Diagnostic = { drillId: string; originalId: string | null; 原题: string; 针对: string };
  const drills = use.drills.flatMap((d): Diagnostic[] => {
    if (d.patternId === GAP_PATTERN)
      return [
        {
          drillId: d.id,
          originalId: null,
          原题: "自编（题库里没有考它的题）",
          针对: d.observation,
        },
      ];
    const original = bank.find((q) => q.teaching?.id === d.patternId);
    return original
      ? [
          {
            drillId: d.id,
            originalId: original.id,
            原题: `${original.paper ?? ""} 第${original.number ?? "?"}题`,
            针对: d.observation,
          },
        ]
      : [];
  });
  return {
    drills,
    roles: use.roles,
    ...(review ? { review: `${review.verdict}：${review.action}` } : {}),
  };
}

export function toolDegree(
  database: Database,
  subject: string,
  bank: readonly QuestionKnowledge[] = readQuestionKnowledge(database.sqlite, { subject }),
) {
  const related = new Map<string, Set<string>>();
  for (const q of bank) {
    for (const id of [...q.tested, ...q.methods]) {
      const set = related.get(id) ?? new Set<string>();
      for (const target of q.tested) if (leafOf(target) !== leafOf(id)) set.add(leafOf(target));
      related.set(id, set);
    }
  }
  return new Map([...related].map(([id, s]) => [id, s.size]));
}

/** 标注的方法只在对应解法中使用，同题共现只作为候选。 */
export function toolsOfLeaf(database: Database, leafId: string) {
  const counts = new Map<string, { id: string; n: number; method: number }>();
  for (const q of readQuestionKnowledge(database.sqlite, { subject: leafId.split("/")[0] ?? "" })) {
    if (!q.tested.some((id) => leafOf(id) === leafId)) continue;
    for (const id of new Set([...q.methods, ...q.tested])) {
      if (leafOf(id) === leafId) continue;
      const entry = counts.get(id) ?? { id, n: 0, method: 0 };
      entry.n++;
      if (q.methods.includes(id)) entry.method++;
      counts.set(id, entry);
    }
  }
  return [...counts.values()].sort((a, b) => b.method - a.method || b.n - a.n);
}

export function withScopeAuto(database: Database, sessionId: string, list: WidgetView[]) {
  if (!list.some((w) => w.kind === "scope")) return list;
  const evidence = answerEvidence(database, sessionId);
  return list.map((w) => {
    if (w.kind !== "scope") return w;
    const scope = w.state?.scope;
    const marks = { ...scope?.marks };
    const reasons = { ...scope?.reasons };
    const inScope = new Set(w.payload.scope?.flatMap((g) => g.points.map((p) => p.id)));
    const auto: Record<string, AnswerResult> = {};
    for (const e of evidence) for (const id of e.ids) if (inScope.has(id)) auto[id] = e.result;
    const carried = Object.values(reasons).some((r) => r.session && r.session !== sessionId);
    // 上次摸底带入的结论按原会话的作答核对，原作答改判后同样撤回
    const all = carried ? answerEvidence(database) : evidence;
    for (const [id, reason] of Object.entries(reasons)) {
      if (!reason.eventId) continue;
      const pool = reason.session && reason.session !== sessionId ? all : evidence;
      if (!pool.some((e) => e.id === reason.eventId && e.result === reason.result)) {
        delete marks[id];
        delete reasons[id];
      }
    }
    return { ...w, state: { ...w.state, scope: { ...scope, marks, reasons, auto } } };
  });
}

export async function currentScope(ctx: ToolContext) {
  const row = await ctx.database.db
    .select()
    .from(widgets)
    .where(and(eq(widgets.sessionId, ctx.sessionId), eq(widgets.kind, "scope")))
    .orderBy(desc(widgets.createdAt))
    .get();
  if (!row) return undefined;
  const [w] = withScopeAuto(ctx.database, ctx.sessionId, [
    {
      ...row,
      kind: "scope",
      payload: row.payload as WidgetView["payload"],
      state: row.state as WidgetView["state"],
      status: row.status as WidgetView["status"],
    },
  ]);
  return w;
}

/** 提前收尾时，真实作答待验证，未测点留到下次。只有学生的最新回复明确收尾才批量处理。 */
export async function prepareScopePlan(ctx: ToolContext) {
  const scope = await currentScope(ctx);
  if (!scope) return;
  const marks = { ...scope.state?.scope?.marks };
  const reasons = { ...scope.state?.scope?.reasons };
  const remaining = scope.payload.scope?.flatMap((g) => g.points.filter((p) => !marks[p.id])) ?? [];
  if (!remaining.length) return;
  const latest = await ctx.database.db
    .select({ parts: messages.parts })
    .from(messages)
    .where(and(eq(messages.sessionId, ctx.sessionId), eq(messages.role, "user")))
    .orderBy(desc(messages.seq))
    .get();
  const student =
    latest?.parts
      .flatMap((p) => {
        if (p.type === "text") return [p.text];
        if (p.type !== "answer") return [];
        // 控件作答说明还含题面和正确选项，直接读学生填写的原文。
        const row = ctx.database.sqlite
          .prepare("SELECT state FROM widgets WHERE session_id=? AND id=?")
          .get(ctx.sessionId, p.widgetId);
        const state = JSON.parse(String(row?.state ?? "{}")) as WidgetView["state"];
        return [state?.text ?? "", ...(state?.choice ?? [])];
      })
      .join("\n") ?? "";
  if (
    !/今天到这里|先到这里|到此为止|提前结束|时间到了|直接给(?:我)?(?:摸底|现状)?报告/.test(student)
  )
    return {
      output: {
        待交代: remaining.map((p) => p.id),
        说明: "逐项标明有证据的判断或未测原因，再进入计划。",
      },
      isError: true,
    };
  // 提前结束只替没作答的点记“本次未测”；本次有作答的点要按作答证据给出判断，不能替模型记成待验证
  const attemptedOpen = remaining.filter((p) => scope.state?.scope?.auto?.[p.id]);
  if (attemptedOpen.length)
    return {
      output: {
        待判断: attemptedOpen.map((p) => p.id),
        说明: "这些点本次有作答。按作答里的步骤用 scope_mark 标出判断（引用作答原文和 eventId）；证据不够就标 uncertain 并写明缺什么。没作答的点会自动记为本次未测。",
      },
      isError: true,
    };
  for (const p of remaining) {
    const attempted = !!scope.state?.scope?.auto?.[p.id];
    marks[p.id] = attempted ? "uncertain" : "skip";
    reasons[p.id] = {
      text: attempted ? "本次有整题作答，细点仍需单测。" : "学生提前结束，本次未测。",
    };
  }
  const carried = scope.state?.scope?.carried;
  const state = { ...scope.state, scope: { ...(carried ? { carried } : {}), marks, reasons } };
  await ctx.database.db.update(widgets).set({ state }).where(eq(widgets.id, scope.id)).run();
  ctx.emit({
    type: "widget",
    widget: { ...scope, state: { ...state, scope: { ...scope.state?.scope, marks, reasons } } },
  });
}

/** 同一专题上一次摸底里有作答依据、且作答没被改判的结论，带到新会话；待验证和未测的留作余项。 */
function priorScope(ctx: ToolContext, subject: string, topic: string, scope: ScopeGroup[]) {
  const rows = ctx.database.sqlite
    .prepare(
      `SELECT w.id, w.session_id, w.payload, w.state, w.created_at FROM widgets w JOIN sessions s ON s.id = w.session_id
        WHERE w.kind = 'scope' AND w.session_id != ? AND s.subject = ? ORDER BY w.created_at DESC, w.rowid DESC`,
    )
    .all(ctx.sessionId, subject) as {
    id: string;
    session_id: string;
    payload: string;
    state: string | null;
    created_at: number;
  }[];
  const prior = rows.find((r) => {
    const payload = JSON.parse(r.payload) as WidgetView["payload"];
    return payload.topic === topic || (!payload.topic && payload.title === topic);
  });
  if (!prior) return undefined;
  const [checked] = withScopeAuto(ctx.database, prior.session_id, [
    {
      id: prior.id,
      kind: "scope",
      messageId: "",
      questionId: null,
      payload: JSON.parse(prior.payload),
      state: JSON.parse(prior.state ?? "{}"),
      status: "answered",
      eventId: null,
    },
  ]);
  const inScope = new Set(scope.flatMap((g) => g.points.map((p) => p.id)));
  const marks: Record<string, ScopeMark> = {};
  const reasons: NonNullable<NonNullable<WidgetView["state"]>["scope"]>["reasons"] = {};
  for (const [id, mark] of Object.entries(checked?.state?.scope?.marks ?? {})) {
    const reason = checked?.state?.scope?.reasons?.[id];
    if (!inScope.has(id) || mark === "skip" || mark === "uncertain" || !reason?.eventId) continue;
    marks[id] = mark;
    reasons[id] = {
      ...reason,
      text: `上次摸底：${reason.text}`,
      session: reason.session ?? prior.session_id,
    };
  }
  const points = Object.keys(marks);
  if (!points.length) return undefined;
  return {
    at: new Date(prior.created_at).toISOString().slice(0, 10),
    scope: { marks, reasons, carried: { sessionId: prior.session_id, points } },
  };
}

const MARKS: ScopeMark[] = ["known", "weak", "inferred", "skip", "hinted", "partial", "uncertain"];

export function buildScopeTools(): ToolDef[] {
  // biome-ignore lint/suspicious/noExplicitAny: 每个工具的参数类型不同
  const tools: ToolDef<any>[] = [
    {
      name: "find_points",
      description:
        "把一个概念、一道题里用到的方法、或者学生说的「我不会 xx」对到细知识点：返回细知识点 id、所属考点、通用度、学生做过几题对几题。学生拿一道具体的题来问时，先用它把题目涉及的知识点找全。",
      parameters: {
        type: "object",
        properties: {
          terms: {
            type: "array",
            items: { type: "string" },
            description: '要找的概念，一个一项，比如 ["极坐标", "二重积分 对称性", "变限积分求导"]',
          },
          subject: { type: "string" },
        },
        required: ["terms"],
      },
      summary: (a: { terms?: string[] }) => `找知识点 · ${(a.terms ?? []).join("、")}`,
      run: async (ctx, a: { terms?: string[]; subject?: string }) => {
        const subject = str(a.subject) || (await sessionSubjectOf(ctx)) || "数学";
        const found = new Map<string, string>();
        for (const t of (a.terms ?? []).map(str).filter(Boolean).slice(0, 10)) {
          const words = t.split(/\s+/).filter(Boolean);
          // 名字或别名里同时含有这一项的所有词
          for (const p of [...POINT_BY_ID.values()]) {
            if (p.subject !== subject) continue;
            const names = [p.name, ...p.aliases];
            if (names.some((n) => words.every((w) => n.includes(w)))) found.set(p.id, t);
          }
          for (const p of guessPoints(subject, t)) found.set(p.id, t);
        }
        if (!found.size) return { output: "没找到对应的细知识点，换个说法（用教材里的叫法）" };
        const ids = [...found.keys()].slice(0, 30);
        const stats = pointStats(ctx.database, ids);
        const degree = toolDegree(ctx.database, subject);
        return {
          output: ids.map((id) => {
            const p = POINT_BY_ID.get(id);
            return {
              细知识点: p?.name,
              id,
              考点: leafOf(id).split("/").slice(-2).join(" · "),
              对应: found.get(id),
              通用度: degree.get(id) ?? 0,
              学生做过: statText(stats.get(id)),
            };
          }),
        };
      },
    },
    {
      name: "show_scope",
      description:
        "测底前把这次要测的范围画成思维导图给学生看：按考点分组列出细知识点，包括这个主题本身的考点（core）和做题要用到的别的考点的工具知识点（tool）。学生可以确认或者说要调整。调用后这一回合结束。测底过程中用 scope_mark 给每个点标结论，导图会跟着变。",
      parameters: {
        type: "object",
        properties: {
          title: {
            type: "string",
            description: "这次测底的主题，比如「二重积分」「这道题：2016 数一 T15」",
          },
          topic: { type: "string", description: "整章或专题填 exam_focus 已确认的范围；单题留空" },
          points: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string", description: "细知识点 id" },
                role: { type: "string", enum: ["core", "tool"] },
                why: {
                  type: "string",
                  description: "为什么要测它，一句话（「高频」「到处要用」「你上次错过」）",
                },
              },
              required: ["id"],
            },
          },
          question: { type: "string", description: "问学生的话，比如「就测这些吗？」" },
        },
        required: ["title"],
      },
      summary: (a: { points?: unknown[] }) => `给出测底范围 · ${a.points?.length ?? 0} 个知识点`,
      run: async (
        ctx,
        a: {
          title: string;
          topic?: string;
          points?: { id: string; role?: string; why?: string }[];
          question?: string;
        },
      ) => {
        const groups = new Map<string, ScopeGroup>();
        const bad: string[] = [];
        const candidates = [...(a.points ?? [])];
        const subject = (await sessionSubjectOf(ctx)) || "数学";
        const lastUser = await ctx.database.db
          .select({ parts: messages.parts })
          .from(messages)
          .where(and(eq(messages.sessionId, ctx.sessionId), eq(messages.role, "user")))
          .orderBy(desc(messages.seq))
          .get();
        const request =
          lastUser?.parts
            .flatMap((p) => (p.type === "text" || p.type === "answer" ? [p.text] : []))
            .join("\n") ?? "";
        const named = requestedTopic(subject, request);
        const catalog = topicScope(subject, named || a.topic || a.title);
        const coreIds = new Set(catalog.points.map((p) => p.id));
        if (a.topic || catalog.points.length) {
          if (!catalog.points.length)
            return {
              output: `请先确认范围：${catalog.choices.join("、") || a.topic}`,
              isError: true,
            };
          const bank = readQuestionKnowledge(ctx.database.sqlite, { subject });
          const counts = questionCounts(bank);
          const required = [];
          for (const p of catalog.points) {
            const count = counts.tested.get(p.id) ?? 0;
            const diag = count ? undefined : pointDiagnostics(bank, p.id);
            const extra = diag?.drills.length
              ? `，可用单步诊断 ${diag.drills.map((d) => d.drillId).join("、")}`
              : diag?.review
                ? `，${diag.review.split("：")[0]}`
                : "";
            required.push({
              id: p.id,
              role: "core",
              why: count ? `主考题 ${count} 道` : `缺主考标注题${extra}`,
            });
          }
          candidates.unshift(...required);
          for (const item of topicMethods(catalog.points.map((p) => p.id))) {
            candidates.push({
              id: item.id,
              role: "tool",
              why: `相关解法：${item.适用考法.join("、")}`,
            });
          }
        }
        for (const it of candidates) {
          const p = POINT_BY_ID.get(str(it.id));
          if (!p) {
            bad.push(str(it.id));
            continue;
          }
          const leaf = leafOf(p.id);
          const role = coreIds.size
            ? coreIds.has(p.id)
              ? "core"
              : "tool"
            : it.role === "tool"
              ? "tool"
              : "core";
          if (role === "tool" && groups.get(`core|${leaf}`)?.points.some((x) => x.id === p.id))
            continue;
          const key = `${role}|${leaf}`;
          const g = groups.get(key) ?? {
            leaf,
            name: leaf.split("/").pop() ?? leaf,
            role,
            points: [],
          };
          if (!g.points.some((x) => x.id === p.id))
            g.points.push({ id: p.id, name: p.name, ...(str(it.why) ? { why: str(it.why) } : {}) });
          groups.set(key, g);
        }
        if (bad.length)
          return {
            output: `这些不是细知识点 id：${bad.join("、")}。用 exam_focus 或 find_points 给的 id。`,
            isError: true,
          };
        if (!groups.size) return { output: "至少一个细知识点", isError: true };
        // 本身的考点在前；同一考点里按考纲顺序
        const order = (id: string) =>
          (POINTS_BY_LEAF.get(leafOf(id)) ?? []).findIndex((p) => p.id === id);
        const scope = [...groups.values()]
          .map((g) => ({ ...g, points: g.points.sort((x, y) => order(x.id) - order(y.id)) }))
          .sort((x, y) => (x.role === y.role ? 0 : x.role === "core" ? -1 : 1));
        const topic = catalog.points.length ? named || str(a.topic) || str(a.title) : undefined;
        const carry = topic ? priorScope(ctx, subject, topic, scope) : undefined;
        const widget = await createWidget(
          ctx.database,
          {
            sessionId: ctx.sessionId,
            messageId: ctx.messageId,
            kind: "scope",
            questionId: null,
            payload: {
              stem: str(a.question) || "就测这些吗？",
              title: named || str(a.title),
              ...(topic ? { topic } : {}),
              scope,
            },
            state: { scope: carry?.scope ?? { marks: {} } },
          },
          ctx.now(),
        );
        ctx.emit({ type: "widget", widget });
        const total = scope.reduce((n, g) => n + g.points.length, 0);
        const resumed = carry
          ? `已接着 ${carry.at} 的同一专题摸底，带入 ${carry.scope.carried.points.length} 项有作答依据的结论；余 ${total - carry.scope.carried.points.length} 项待测，优先测这些。`
          : "";
        return {
          output: `测底范围已给学生（控件 ${widget.id}，${total} 个细知识点），等他确认。${resumed}`,
          terminal: true,
        };
      },
    },
    {
      name: "scope_report",
      description:
        "读本会话最近一次确认或提出的摸底范围、逐点判断、依据和作答 ID。收尾和继续上次摸底时查。",
      parameters: { type: "object", properties: {} },
      summary: () => "核对摸底证据",
      run: async (ctx) => {
        const w = await currentScope(ctx);
        if (!w) return { output: "还没有摸底范围" };
        const evidence = answerEvidence(ctx.database, ctx.sessionId);
        return {
          output: {
            专题: w?.payload.title,
            ...(w.state?.scope?.carried
              ? {
                  接着上次: `带入会话 ${w.state.scope.carried.sessionId} 的 ${w.state.scope.carried.points.length} 项结论`,
                }
              : {}),
            细点: w?.payload.scope?.flatMap((g) =>
              g.points.map((p) => ({
                id: p.id,
                名称: p.name,
                结论: w.state?.scope?.marks[p.id] ?? "待验证",
                判断依据: w.state?.scope?.reasons?.[p.id]?.text,
                关联作答: w.state?.scope?.reasons?.[p.id]?.eventId,
                引用步骤: w.state?.scope?.reasons?.[p.id]?.quote,
                近期作答: evidence
                  .filter((e) => e.ids.includes(p.id))
                  .slice(-3)
                  .map((e) => ({
                    eventId: e.id,
                    questionId: e.question_id,
                    result: e.result,
                    学生文字: e.answer_text?.slice(0, 600),
                    ...(e.route ? { 采用解法: e.route.signal } : {}),
                    选项: e.answer_choice,
                    at: e.at,
                  })),
              })),
            ),
            最近作答: evidence
              .slice(-3)
              .map((e) => ({ eventId: e.id, questionId: e.question_id, result: e.result })),
          },
        };
      },
    },
    {
      name: "scope_mark",
      description:
        "依据 scope_report 的作答记录逐点标记。known/weak 用于已单测的点，综合或选择题须引用学生实际步骤才可标 inferred/partial。其余可标 hinted、uncertain 或 skip，并说明依据。",
      parameters: {
        type: "object",
        properties: {
          marks: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                mark: { type: "string", enum: MARKS },
                reason: { type: "string", description: "具体到学生哪一步，或说明跳过原因" },
                quote: {
                  type: "string",
                  description: "综合题或选择题，引用学生实际写出的步骤以支持细点判断",
                },
                eventId: { type: "string", description: "scope_report 提供的作答 ID，可关联改判" },
              },
              required: ["id", "mark", "reason"],
            },
          },
        },
        required: ["marks"],
      },
      summary: (a: { marks?: { mark: string }[] }) => {
        const n = (m: string) => (a.marks ?? []).filter((x) => x.mark === m).length;
        const parts = [
          n("partial") && `部分掌握 ${n("partial")}`,
          n("hinted") && `提示后会 ${n("hinted")}`,
          n("uncertain") && `待验证 ${n("uncertain")}`,
          n("known") && `会 ${n("known")}`,
          n("inferred") && `推断会 ${n("inferred")}`,
          n("weak") && `不会 ${n("weak")}`,
          n("skip") && `不测 ${n("skip")}`,
        ].filter(Boolean);
        return `标了测底结论 · ${parts.join("、")}`;
      },
      run: async (
        ctx,
        a: {
          marks?: { id: string; mark: string; reason?: string; quote?: string; eventId?: string }[];
        },
      ) => {
        const row = await ctx.database.db
          .select()
          .from(widgets)
          .where(and(eq(widgets.sessionId, ctx.sessionId), eq(widgets.kind, "scope")))
          .orderBy(desc(widgets.createdAt))
          .get();
        if (!row) return { output: "这次会话还没有测底范围，先用 show_scope", isError: true };
        const inScope = new Set(
          ((row.payload as { scope?: ScopeGroup[] }).scope ?? []).flatMap((g) =>
            g.points.map((p) => p.id),
          ),
        );
        const state = (row.state ?? {}) as NonNullable<WidgetView["state"]>;
        const marks = { ...state.scope?.marks };
        const reasons = { ...state.scope?.reasons };
        const evidence = answerEvidence(ctx.database, ctx.sessionId);
        const outside: string[] = [];
        for (const m of a.marks ?? []) {
          if (!inScope.has(str(m.id))) {
            outside.push(str(m.id));
            continue;
          }
          if (!MARKS.includes(m.mark as ScopeMark) || !str(m.reason).trim())
            return { output: "请给出有效结论和具体依据", isError: true };
          const applicable = evidence.filter((e) => e.ids.includes(m.id));
          const event = m.eventId ? evidence.find((e) => e.id === m.eventId) : applicable.at(-1);
          if (m.eventId && !event) return { output: "作答 ID 不属于本会话", isError: true };
          const assessed = m.mark !== "uncertain" && m.mark !== "skip";
          if (assessed && !event)
            return {
              output: "尚无可关联的作答。请选择 uncertain 或 skip 并说明原因。",
              isError: true,
            };
          if (event && assessed) {
            if (event.route?.skipped.includes(m.id) && m.mark !== "hinted")
              return {
                output: `这次作答用的是「${event.route.signal}」这条解法，没有用到这个方法。保留待验证，或另出单点题。`,
                isError: true,
              };
            if (
              (m.mark === "known" && event.result !== "correct") ||
              (m.mark === "weak" && event.result !== "wrong") ||
              (m.mark === "hinted" && event.result !== "hinted")
            )
              return {
                output: "细点判断与关联作答的判分不符，请核对作答或保留待验证。",
                isError: true,
              };
            const indirect =
              event.ids.length !== 1 ||
              !event.ids.includes(m.id) ||
              ["单选", "多选"].includes(event.type);
            if (indirect && (m.mark === "weak" || m.mark === "known"))
              return {
                output:
                  "综合、可选方法或选择题的一个结果不足以单独定为会或不会。可凭实际步骤标 partial/inferred，或先标 uncertain，再出单点题。",
                isError: true,
              };
            // 手写 / 拍照的作答，步骤在图里，服务端核对不了原文：写出引用就行（模型看得到图）；
            // 打字的作答照旧要逐字出现在作答里
            const quote = m.quote?.trim() ?? "";
            const pictured = !!(event.photo_path || event.ink_id);
            if (indirect && (!quote || (!pictured && !event.answer_text?.includes(quote))))
              return {
                output: pictured
                  ? "请在 quote 里写出图上实际写的那一步。仅有选项或推测的错因先标 uncertain。"
                  : "请引用该次作答确实写出的步骤（quote 要逐字出现在他打的字里）。仅有选项或推测的错因先标 uncertain。",
                isError: true,
              };
          }
          marks[m.id] = m.mark as ScopeMark;
          reasons[m.id] = {
            text: str(m.reason),
            ...(m.quote ? { quote: m.quote } : {}),
            ...(event ? { eventId: event.id, result: event.result } : {}),
          };
        }
        const carried = state.scope?.carried;
        const next = { ...state, scope: { ...(carried ? { carried } : {}), marks, reasons } };
        await ctx.database.db
          .update(widgets)
          .set({ state: next })
          .where(eq(widgets.id, row.id))
          .run();
        const list = withScopeAuto(ctx.database, ctx.sessionId, [
          {
            id: row.id,
            kind: "scope",
            messageId: row.messageId,
            questionId: null,
            payload: row.payload as WidgetView["payload"],
            state: next,
            status: row.status as WidgetView["status"],
            eventId: row.eventId,
          },
        ]);
        if (list[0]) ctx.emit({ type: "widget", widget: list[0] });
        const left = [...inScope].filter((id) => !list[0]?.state?.scope?.marks[id]);
        return {
          output: `已标。${outside.length ? `不在范围里的没标：${outside.join("、")}。` : ""}还没结论的 ${left.length} 个${left.length ? `：${left.map((id) => POINT_BY_ID.get(id)?.name ?? id).join("、")}` : ""}。`,
        };
      },
    },
  ];
  return tools as ToolDef[];
}

async function sessionSubjectOf(ctx: ToolContext): Promise<string | null> {
  const r = ctx.database.sqlite
    .prepare("SELECT subject FROM sessions WHERE id = ?")
    .get(ctx.sessionId) as { subject: string | null } | undefined;
  return r?.subject ?? null;
}
