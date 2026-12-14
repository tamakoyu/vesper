/** 练习页接口：选题预览、开一套、存草稿、交卷判分（进度走 WebSocket）、纠正、放弃。 */
import { isDeepStrictEqual } from "node:util";
import {
  abandonSet,
  checkVault,
  correctItem,
  createSet,
  type Draft,
  editWeek,
  getSet,
  paperList,
  paperQuestions,
  type QuickRule,
  recentSets,
  resumeSet,
  saveDraft,
  selectQuestions,
  submitSet,
} from "@vesper/agent";
import { ANSWER_RESULTS, type AnswerResult } from "@vesper/core";
import type { Hub } from "../hub.ts";
import type { Ctx } from "./ctx.ts";
import { planBackup } from "./plan.ts";
import { quizTask } from "./weekly-plan.ts";

/** 用试卷所属周和开卷时的版本。周一补做也不碰新一周。 */
async function finishQuizTask(ctx: Ctx, id: string) {
  try {
    const row = ctx.database.sqlite
      .prepare(`SELECT w.week_start, s.rule FROM weekly_reviews w
      JOIN practice_sets s ON w.set_id=s.id WHERE s.id=? AND s.status='submitted'`)
      .get(id);
    if (!row) return;
    const path = await ctx.settings.get<string>("notes.vaultPath");
    if (!path) return;
    const root = checkVault(path);
    const found = quizTask(root, String(row.week_start));
    if (!found || found.w.version !== JSON.parse(String(row.rule)).planVersion) return;
    const {
      w,
      task: { line, raw },
    } = found;
    const now = new Date();
    editWeek(
      root,
      w.path,
      [{ op: "update", line, raw, done: true }],
      now,
      planBackup(ctx, w.path, now),
      w.version,
    );
  } catch {
    // 文件变更、找不到或备份失败都不影响成绩。
  }
}

const PICKS = ["prefer", "only", "wrong", "random"] as const;

function ruleOf(b: Partial<QuickRule> | undefined): QuickRule {
  return {
    subject: String(b?.subject || "数学"),
    types: Array.isArray(b?.types) ? b.types.map(String) : [],
    count: Math.max(1, Math.min(60, Number(b?.count) || 10)),
    ...(b?.point ? { point: String(b.point) } : {}),
    ...(b?.pattern ? { pattern: String(b.pattern) } : {}),
    years: b?.years === "recent10" || b?.years === "before2015" ? b.years : "all",
    ...(Array.isArray(b?.sources) && b.sources.length ? { sources: b.sources.map(String) } : {}),
    pick: PICKS.includes(b?.pick as (typeof PICKS)[number])
      ? (b?.pick as QuickRule["pick"])
      : "prefer",
  };
}

export interface PracticeDraft extends Draft {
  revision: number;
  questionUpdatedAt: Record<string, number>;
}

interface DraftRequest {
  draft?: Partial<Draft>;
  expectedRevision?: number;
}

const emptyDraft: PracticeDraft = {
  answers: {},
  ink: {},
  elapsedSec: 0,
  revision: 0,
  questionUpdatedAt: {},
};

export function practiceRoutes(ctx: Ctx, hub: Hub) {
  const { app, database, models, settings, filesDir } = ctx;
  const sqlite = database.sqlite;
  const grading = new Set<string>();
  const draftRow = sqlite.prepare(
    `SELECT status, CASE WHEN json_valid(result) THEN json_extract(result, '$.draft') END AS draft
       FROM practice_sets WHERE id = ?`,
  );
  const questionIds = sqlite.prepare("SELECT question_id FROM practice_set_items WHERE set_id = ?");

  // 读取、合并、写入在同一个同步调用里完成。两个 HTTP 请求不会在这段之间交错。
  function mergeDraft(id: string, body: DraftRequest | undefined) {
    const row = draftRow.get(id);
    if (!row) throw new Error("找不到这套题");
    if (row.status !== "doing") throw new Error("这套题已经结束了");
    const stored = typeof row.draft === "string" ? JSON.parse(row.draft) : null;
    const prev: PracticeDraft = { ...emptyDraft, ...stored };
    if (body?.expectedRevision !== undefined && body.expectedRevision !== prev.revision)
      return null;
    const patch = body?.draft;
    const answers = new Map(Object.entries(prev.answers ?? {}));
    const ink = new Map(Object.entries(prev.ink ?? {}));
    const updatedAt = new Map(Object.entries(prev.questionUpdatedAt));
    const answerPatch = new Map(Object.entries(patch?.answers ?? {}));
    const inkPatch = new Map(Object.entries(patch?.ink ?? {}));
    const draft = { ...prev };
    if (Number.isFinite(patch?.elapsedSec))
      draft.elapsedSec = Math.max(prev.elapsedSec, Number(patch?.elapsedSec));
    const revision = Math.max(Date.now(), prev.revision + 1);
    let inkChanged = false;
    for (const qid of new Set(questionIds.all(id).map((row) => String(row.question_id)))) {
      const answer = answerPatch.get(qid);
      const strokes = inkPatch.get(qid);
      if (answer !== undefined && (!answer || typeof answer !== "object" || Array.isArray(answer)))
        throw new Error("答案格式不对");
      if (answer?.confident !== undefined && typeof answer.confident !== "boolean")
        throw new Error("把握格式不对");
      if (strokes !== undefined && !Array.isArray(strokes)) throw new Error("笔迹格式不对");
      if (answer !== undefined && !isDeepStrictEqual(answers.get(qid), answer)) {
        // 显式空对象也要保留，表示清除该题答案。
        answers.set(qid, answer);
        updatedAt.set(qid, revision);
        draft.revision = revision;
      }
      if (strokes !== undefined && !isDeepStrictEqual(ink.get(qid), strokes)) {
        ink.set(qid, strokes);
        updatedAt.set(qid, revision);
        draft.revision = revision;
        inkChanged = true;
      }
    }
    if (
      patch?.inkSize &&
      (inkChanged || !prev.inkSize) &&
      !isDeepStrictEqual(prev.inkSize, patch.inkSize)
    ) {
      draft.inkSize = patch.inkSize;
      draft.revision = revision;
    }
    return {
      ...draft,
      answers: Object.fromEntries(answers),
      ink: Object.fromEntries(ink),
      questionUpdatedAt: Object.fromEntries(updatedAt),
    };
  }

  app.get("/api/practice", async () => recentSets(sqlite));

  app.post<{ Body: Partial<QuickRule> }>("/api/practice/plan", async (req) => {
    const r = selectQuestions(sqlite, ruleOf(req.body));
    return {
      count: r.ids.length,
      pool: r.pool,
      fresh: r.fresh,
      wrong: r.wrong,
      right: r.right,
      recent: r.recent,
    };
  });

  app.get<{ Querystring: { subject?: string } }>("/api/practice/papers", async (req) =>
    paperList(sqlite, req.query.subject || "数学"),
  );

  app.post<{
    Body: {
      mode?: "quick" | "exam" | "drill";
      rule?: Partial<QuickRule>;
      paper?: string;
      ids?: string[];
      title?: string;
      subject?: string;
      minutes?: number;
    };
  }>("/api/practice", async (req, reply) => {
    const b = req.body ?? {};
    try {
      let ids: string[];
      let title = String(b.title ?? "").slice(0, 100);
      let subject = String(b.subject ?? "");
      if (["weekly", "check", "kickoff"].includes(String(b.mode)))
        throw new Error("请从今日页开始这套题");
      const mode = b.mode === "exam" || b.mode === "drill" ? b.mode : "quick";
      if (Array.isArray(b.ids) && b.ids.length) {
        const requested = b.ids.map(String);
        ids = mode === "drill" ? [...new Set(requested)].slice(0, 1000) : requested.slice(0, 100);
      } else if (mode === "exam" && b.paper) {
        ids = paperQuestions(sqlite, b.paper);
        title ||= b.paper;
      } else {
        const rule = ruleOf(b.rule);
        ids = selectQuestions(sqlite, rule).ids;
        subject ||= rule.subject;
      }
      if (!ids.length)
        return reply.code(400).send({ error: "没有符合条件的题，换个范围或改成「没做过的优先」" });
      if (!subject)
        subject =
          (
            sqlite.prepare("SELECT subject FROM questions WHERE id = ?").get(ids[0] as string) as
              | { subject: string }
              | undefined
          )?.subject ?? "数学";
      const id = createSet(sqlite, {
        mode,
        subject,
        paper: mode === "exam" ? (b.paper ?? null) : null,
        title:
          title || `${mode === "drill" ? "专项" : mode === "exam" ? "模考" : "快练"} · ${subject}`,
        minutes: Math.max(0, Math.min(300, Number(b.minutes) || 0)),
        rule: b.rule ?? null,
        ids,
      });
      ctx.changed("practice");
      return { id };
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  });

  app.get<{ Params: { id: string } }>("/api/practice/:id", async (req, reply) => {
    try {
      const set = getSet(sqlite, req.params.id);
      return {
        ...set,
        draft: set.draft && { ...emptyDraft, ...set.draft },
        grading: grading.has(set.id),
      };
    } catch (err) {
      return reply.code(404).send({ error: (err as Error).message });
    }
  });

  app.put<{ Params: { id: string }; Body: DraftRequest }>(
    "/api/practice/:id/draft",
    { bodyLimit: 20 * 1024 * 1024 },
    async (req, reply) => {
      const setId = req.params.id;
      if (grading.has(setId)) return reply.code(409).send({ error: "这套题正在判分" });
      try {
        const draft = mergeDraft(setId, req.body);
        if (!draft) return reply.code(409).send({ error: "草稿已更新，请重新读取" });
        saveDraft(sqlite, setId, draft);
        const by = hub.clientId(req.headers["x-vesper-client"], req.ipadDeviceId);
        hub.broadcast({ type: "practice.draft", setId, by });
        return { ok: true, revision: draft.revision };
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
      }
    },
  );

  // 交卷：马上返回，后台判分，进度和结束通过 WebSocket 推
  app.post<{ Params: { id: string }; Body: DraftRequest }>(
    "/api/practice/:id/submit",
    { bodyLimit: 20 * 1024 * 1024 },
    async (req, reply) => {
      const id = req.params.id;
      if (grading.has(id)) return { started: true };
      let draft: PracticeDraft | null;
      try {
        draft = mergeDraft(id, req.body);
        if (!draft) return reply.code(409).send({ error: "草稿已更新，请重新读取" });
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
      }
      grading.add(id);
      const by = hub.clientId(req.headers["x-vesper-client"], req.ipadDeviceId);
      hub.broadcast({ type: "practice.state", setId: id, status: "grading", by });
      submitSet(database, { models, settings, filesDir }, id, draft, {
        progress: (done, total, label) =>
          hub.broadcast({ type: "practice.progress", setId: id, done, total, label }),
      })
        .then(async () => {
          await finishQuizTask(ctx, id);
          grading.delete(id);
          hub.broadcast({ type: "practice.done", setId: id });
          ctx.changed("practice", "mistakes", "score", "bank", "today");
        })
        .catch((err: Error) => {
          grading.delete(id);
          hub.broadcast({ type: "practice.done", setId: id, error: err.message });
        });
      return { started: true };
    },
  );

  app.post<{ Params: { id: string }; Body: { questionId?: string; result?: string } }>(
    "/api/practice/:id/correct",
    async (req, reply) => {
      const result = req.body?.result as AnswerResult;
      if (!ANSWER_RESULTS.includes(result) || !req.body?.questionId)
        return reply.code(400).send({ error: "结果不对" });
      try {
        const r = await correctItem(database, req.params.id, req.body.questionId, result);
        ctx.changed("practice", "mistakes", "score", "bank", "today");
        return r;
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
      }
    },
  );

  app.post<{ Params: { id: string } }>("/api/practice/:id/abandon", async (req, reply) => {
    const setId = req.params.id;
    const row = draftRow.get(setId);
    if (!row) return reply.code(404).send({ error: "找不到这套题" });
    if (grading.has(setId)) return reply.code(409).send({ error: "这套题正在判分" });
    if (row.status === "abandoned") return { ok: true };
    if (row.status !== "doing") return reply.code(409).send({ error: "这套题已经交卷了" });
    abandonSet(sqlite, setId);
    const by = hub.clientId(req.headers["x-vesper-client"], req.ipadDeviceId);
    hub.broadcast({ type: "practice.state", setId, status: "abandoned", by });
    ctx.changed("practice", "today");
    return { ok: true };
  });
  app.post<{ Params: { id: string } }>("/api/practice/:id/resume", async (req, reply) => {
    const setId = req.params.id;
    const row = draftRow.get(setId);
    if (!row) return reply.code(404).send({ error: "找不到这套题" });
    if (grading.has(setId)) return reply.code(409).send({ error: "这套题正在判分" });
    if (row.status === "doing") return { ok: true };
    if (row.status !== "abandoned") return reply.code(409).send({ error: "这套题已经交卷了" });
    resumeSet(sqlite, setId);
    const by = hub.clientId(req.headers["x-vesper-client"], req.ipadDeviceId);
    hub.broadcast({ type: "practice.state", setId, status: "doing", by });
    ctx.changed("practice", "today");
    return { ok: true };
  });
}
