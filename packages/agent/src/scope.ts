/**
 * 测底用的知识点分析：细知识点的通用度、一个考点做题要用到的别的知识点、学生在每个细知识点上的作答，
 * 以及「测底范围」思维导图控件（show_scope / scope_mark）和把题目里的概念对到细知识点（find_points）。
 *
 * 思路参考知识空间理论（ALEKS）和认知诊断：每道题对应它考到的细知识点；做对一道综合题可以推断它用到的点都会，
 * 做错了再往它用到的点里一层层测，定位到底哪个点不会。题数不固定，范围里每个点都有结论为止。
 *
 * 题库没有现成的「前置 / 方法」标注，用同一道题里一起考到的细知识点来推：
 * - 通用度：一个细知识点和多少个「别的考点」的知识点在同一道题里出现过。变限积分求导、导数的定义、
 *   等价无穷小、泰勒公式、矩阵的秩这类本身不常单独成题、但到处要用的点，通用度高。
 * - 工具知识点：一个考点的题里经常一起出现的、别的考点的细知识点，就是做这个考点的题要用到的工具和前置。
 */
import { guessPoints, POINT_BY_ID, POINTS_BY_LEAF, SYLLABUS_LEAVES } from "@vesper/core";
import { type Database, widgets } from "@vesper/db";
import { and, desc, eq } from "drizzle-orm";
import type { ScopeGroup, ScopeMark, ToolContext, ToolDef, WidgetView } from "./types.ts";
import { createWidget } from "./widgets.ts";

const str = (v: unknown) => (typeof v === "string" ? v : "");
const leafOf = (pointId: string) => pointId.split("#")[0] ?? pointId;

/** 学生在一组细知识点上的作答：做过几题、对几题 */
export function pointStats(database: Database, ids: string[]) {
  const out = new Map<string, { n: number; ok: number }>();
  if (!ids.length) return out;
  const rows = database.sqlite
    .prepare(
      `SELECT qp.point_id AS id, count(*) AS n, sum(e.result = 'correct') AS ok
         FROM answer_events e JOIN question_points qp ON qp.question_id = e.question_id
        WHERE qp.relation = 'tested' AND qp.point_id IN (${ids.map(() => "?").join(",")})
        GROUP BY qp.point_id`,
    )
    .all(...ids) as { id: string; n: number; ok: number }[];
  for (const r of rows) out.set(r.id, { n: r.n, ok: r.ok ?? 0 });
  return out;
}

export const statText = (s: { n: number; ok: number } | undefined) =>
  s ? `${s.n} 题，对 ${s.ok}` : "没测过";

/** 每个细知识点的通用度（和几个别的考点的知识点同题出现过），只算真题和习题 */
export function toolDegree(database: Database, subject: string): Map<string, number> {
  const rows = database.sqlite
    .prepare(
      `WITH t AS (
         SELECT qp.question_id AS q, qp.point_id AS p
           FROM question_points qp JOIN questions qq ON qq.id = qp.question_id
          WHERE qp.relation = 'tested' AND qq.source IN ('真题', '习题') AND qq.subject = ?)
       SELECT a.p AS id, b.p AS other FROM t a JOIN t b ON a.q = b.q AND a.p <> b.p`,
    )
    .all(subject) as { id: string; other: string }[];
  const leaves = new Map<string, Set<string>>();
  for (const r of rows) {
    const own = leafOf(r.id);
    const other = leafOf(r.other);
    if (other === own) continue;
    const set = leaves.get(r.id) ?? new Set<string>();
    set.add(other);
    leaves.set(r.id, set);
  }
  return new Map([...leaves].map(([id, s]) => [id, s.size]));
}

/** 做这个考点的题要用到的别的考点的细知识点：在这个考点的题里一起出现过几次，多的在前 */
export function toolsOfLeaf(database: Database, leafId: string, limit = 8) {
  const rows = database.sqlite
    .prepare(
      `WITH mine AS (
         SELECT DISTINCT qp.question_id AS q FROM question_points qp
           JOIN questions qq ON qq.id = qp.question_id
          WHERE qp.relation = 'tested' AND qp.point_id LIKE ? AND qq.source IN ('真题', '习题'))
       SELECT qp.point_id AS id, count(DISTINCT qp.question_id) AS n
         FROM question_points qp JOIN mine ON mine.q = qp.question_id
        WHERE qp.relation = 'tested' AND qp.point_id NOT LIKE ?
        GROUP BY qp.point_id ORDER BY n DESC LIMIT 60`,
    )
    .all(`${leafId}#%`, `${leafId}#%`) as { id: string; n: number }[];
  // 一起出现不分方向：只有考纲里排在前面的才算「要用到的」（前置、工具），排在后面的是用到它的后续内容
  const own = LEAF_ORDER.get(leafId) ?? Number.POSITIVE_INFINITY;
  return rows
    .filter((r) => POINT_BY_ID.has(r.id) && (LEAF_ORDER.get(leafOf(r.id)) ?? -1) < own)
    .slice(0, limit);
}

/** 考点在考纲里的先后（同一科目内） */
const LEAF_ORDER = new Map(SYLLABUS_LEAVES.map((l, i) => [l.id, i]));

/** 读会话时给测底范围控件补上「作答记录推出来的结论」：这次会话里做对 / 做错过考到它的题 */
export function withScopeAuto(database: Database, sessionId: string, list: WidgetView[]) {
  if (!list.some((w) => w.kind === "scope")) return list;
  const rows = database.sqlite
    .prepare(
      `SELECT qp.point_id AS id, e.result AS r FROM answer_events e
         JOIN question_points qp ON qp.question_id = e.question_id AND qp.relation = 'tested'
        WHERE e.session_id = ? ORDER BY e.at`,
    )
    .all(sessionId) as { id: string; r: string }[];
  const auto: Record<string, "ok" | "bad"> = {};
  // 同一个点多次作答，以最后一次为准
  for (const x of rows) auto[x.id] = x.r === "correct" ? "ok" : "bad";
  return list.map((w) =>
    w.kind === "scope"
      ? { ...w, state: { ...w.state, scope: { marks: w.state?.scope?.marks ?? {}, auto } } }
      : w,
  );
}

const MARKS: ScopeMark[] = ["known", "weak", "inferred", "skip"];

export function buildScopeTools(): ToolDef[] {
  // biome-ignore lint/suspicious/noExplicitAny: 每个工具的参数类型不同
  const tools: ToolDef<any>[] = [
    {
      name: "find_points",
      description:
        "把一个概念、一道题里用到的方法、或者学生说的「我不会 xx」对到细知识点：返回细知识点 id、所属考点、近年真题考到几次、通用度、学生做过几题对几题。学生拿一道具体的题来问时，先用它把题目涉及的知识点找全。",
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
        required: ["title", "points"],
      },
      summary: (a: { points?: unknown[] }) => `给出测底范围 · ${a.points?.length ?? 0} 个知识点`,
      run: async (
        ctx,
        a: {
          title: string;
          points?: { id: string; role?: string; why?: string }[];
          question?: string;
        },
      ) => {
        const groups = new Map<string, ScopeGroup>();
        const bad: string[] = [];
        for (const it of a.points ?? []) {
          const p = POINT_BY_ID.get(str(it.id));
          if (!p) {
            bad.push(str(it.id));
            continue;
          }
          const leaf = leafOf(p.id);
          const role = it.role === "tool" ? "tool" : "core";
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
        const widget = await createWidget(
          ctx.database,
          {
            sessionId: ctx.sessionId,
            messageId: ctx.messageId,
            kind: "scope",
            questionId: null,
            payload: { stem: str(a.question) || "就测这些吗？", title: str(a.title), scope },
            state: { scope: { marks: {} } },
          },
          ctx.now(),
        );
        ctx.emit({ type: "widget", widget });
        return {
          output: `测底范围已给学生（控件 ${widget.id}，${scope.reduce((n, g) => n + g.points.length, 0)} 个细知识点），等他确认。`,
          terminal: true,
        };
      },
    },
    {
      name: "scope_mark",
      description:
        "给测底范围里的细知识点标结论：known 会（直接测过、做对且思路对）、weak 不会、inferred 推断会（做对了一道用到它的更难的题，不用单独测）、skip 这次不测。做过的题服务端会自动标对错，这里补的是你的判断。",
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
              },
              required: ["id", "mark"],
            },
          },
        },
        required: ["marks"],
      },
      summary: (a: { marks?: { mark: string }[] }) => {
        const n = (m: string) => (a.marks ?? []).filter((x) => x.mark === m).length;
        const parts = [
          n("known") && `会 ${n("known")}`,
          n("inferred") && `推断会 ${n("inferred")}`,
          n("weak") && `不会 ${n("weak")}`,
          n("skip") && `不测 ${n("skip")}`,
        ].filter(Boolean);
        return `标了测底结论 · ${parts.join("、")}`;
      },
      run: async (ctx, a: { marks?: { id: string; mark: string }[] }) => {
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
        const state = (row.state ?? {}) as { scope?: { marks: Record<string, ScopeMark> } };
        const marks = { ...(state.scope?.marks ?? {}) };
        const outside: string[] = [];
        for (const m of a.marks ?? []) {
          if (!inScope.has(str(m.id))) {
            outside.push(str(m.id));
            continue;
          }
          if (MARKS.includes(m.mark as ScopeMark)) marks[m.id] = m.mark as ScopeMark;
        }
        const next = { ...state, scope: { marks } };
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
        const left = [...inScope].filter((id) => !marks[id]);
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
