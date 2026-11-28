/** 练习页接口：选题预览、开一套、存草稿、交卷判分（进度走 WebSocket）、纠正、放弃。 */
import {
  abandonSet,
  correctItem,
  createSet,
  type Draft,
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

function draftOf(d: Partial<Draft> | undefined): Draft {
  return {
    answers: d?.answers && typeof d.answers === "object" ? d.answers : {},
    ink: d?.ink && typeof d.ink === "object" ? d.ink : {},
    ...(d?.inkSize ? { inkSize: d.inkSize } : {}),
    elapsedSec: Number(d?.elapsedSec) || 0,
  };
}

export function practiceRoutes(ctx: Ctx, hub: Hub) {
  const { app, database, models, settings, filesDir } = ctx;
  const sqlite = database.sqlite;
  const grading = new Map<string, AbortController>();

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
      return getSet(sqlite, req.params.id);
    } catch (err) {
      return reply.code(404).send({ error: (err as Error).message });
    }
  });

  app.put<{ Params: { id: string }; Body: { draft?: Partial<Draft> } }>(
    "/api/practice/:id/draft",
    { bodyLimit: 20 * 1024 * 1024 },
    async (req, reply) => {
      try {
        saveDraft(sqlite, req.params.id, draftOf(req.body?.draft));
        return { ok: true };
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
      }
    },
  );

  // 交卷：马上返回，后台判分，进度和结束通过 WebSocket 推
  app.post<{ Params: { id: string }; Body: { draft?: Partial<Draft> } }>(
    "/api/practice/:id/submit",
    { bodyLimit: 20 * 1024 * 1024 },
    async (req, reply) => {
      const id = req.params.id;
      if (grading.has(id)) return { started: true };
      const draft = draftOf(req.body?.draft);
      try {
        saveDraft(sqlite, id, draft);
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
      }
      const abort = new AbortController();
      grading.set(id, abort);
      submitSet(database, { models, settings, filesDir }, id, draft, {
        signal: abort.signal,
        progress: (done, total, label) =>
          hub.broadcast({ type: "practice.progress", setId: id, done, total, label }),
      })
        .then(() => {
          hub.broadcast({ type: "practice.done", setId: id });
          ctx.changed("practice", "mistakes", "score", "bank");
        })
        .catch((err: Error) =>
          hub.broadcast({ type: "practice.done", setId: id, error: err.message }),
        )
        .finally(() => grading.delete(id));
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
        ctx.changed("practice", "mistakes", "score", "bank");
        return r;
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
      }
    },
  );

  app.post<{ Params: { id: string } }>("/api/practice/:id/abandon", async (req) => {
    grading.get(req.params.id)?.abort();
    abandonSet(sqlite, req.params.id);
    ctx.changed("practice");
    return { ok: true };
  });
  app.post<{ Params: { id: string } }>("/api/practice/:id/resume", async (req) => {
    resumeSet(sqlite, req.params.id);
    ctx.changed("practice");
    return { ok: true };
  });
}
