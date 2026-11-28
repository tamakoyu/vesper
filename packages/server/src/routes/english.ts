/** 英语专项、生词本、墨墨的接口。墨墨 token 存在系统钥匙串（momo.token）。 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  addWords,
  aiDrill,
  deleteWord,
  englishOverview,
  listVocab,
  MOMO_TOKEN,
  pushWords,
  reviewList,
  reviewSet,
  syncMomo,
  testMomo,
} from "@vesper/agent";
import { learnHarnessPluginData, systemPaths } from "@vesper/core/platform-paths";
import { SCORE_SETTING_KEYS } from "@vesper/db";
import type { Ctx } from "./ctx.ts";

/** LearnHarness 插件设置里填过的墨墨 token（只读） */
export function learnHarnessToken(root = systemPaths().learnHarnessData): string {
  const f = join(learnHarnessPluginData(root), "settings.json");
  try {
    const data = JSON.parse(readFileSync(f, "utf8").replace(/^\uFEFF/, "")) as {
      momoToken?: unknown;
      value?: { momoToken?: unknown };
    } | null;
    const token = data?.momoToken ?? data?.value?.momoToken;
    return typeof token === "string" ? token.trim() : "";
  } catch {
    return "";
  }
}

export function englishRoutes(ctx: Ctx, syncOnStart: boolean, learnHarnessDir?: string) {
  const { app, database, models, settings, filesDir, secrets } = ctx;
  const sqlite = database.sqlite;
  const deps = { models, settings, filesDir };
  const token = async () => (await secrets.get(MOMO_TOKEN))?.trim() || undefined;
  /** 用户选了不用墨墨：不同步、不推送，拾星也不计词汇分 */
  const enabled = async () =>
    (await settings.get<boolean>(SCORE_SETTING_KEYS.momoEnabled)) !== false;
  const fail = (reply: { code: (n: number) => { send: (b: unknown) => unknown } }, err: unknown) =>
    reply.code(400).send({ error: (err as Error).message });

  const shutdown = new AbortController();
  let pending:
    | { forced: boolean; result: Promise<Awaited<ReturnType<typeof syncMomo>> | null> }
    | undefined;
  function sync(force: boolean) {
    const previous = pending;
    if (previous && (!force || previous.forced)) return previous.result;
    const result = (async () => {
      const checked = await previous?.result.catch(() => null);
      if (checked?.refreshed) return checked;
      shutdown.signal.throwIfAborted();
      if (!(await enabled())) return null;
      const t = await token();
      if (!t) return null;
      try {
        return await syncMomo(sqlite, settings, t, { force, signal: shutdown.signal });
      } finally {
        if (!shutdown.signal.aborted) ctx.changed("score", "today", "vocab");
      }
    })();
    pending = { forced: force, result };
    const clear = () => {
      if (pending?.result === result) pending = undefined;
    };
    void result.then(clear, clear);
    return result;
  }
  if (syncOnStart) {
    app.addHook("onListen", async () => {
      void sync(false).catch(() => {
        if (!shutdown.signal.aborted) app.log.warn("墨墨启动同步失败");
      });
    });
  }
  app.addHook("onClose", async () => {
    shutdown.abort();
    await pending?.result.catch(() => {});
  });

  app.get("/api/english", async () => ({
    ...englishOverview(sqlite),
    reviews: reviewList(sqlite),
  }));

  app.post<{ Params: { setId: string } }>("/api/english/review/:setId", async (req, reply) => {
    try {
      const r = await reviewSet(sqlite, deps, req.params.setId);
      ctx.changed("practice");
      return r;
    } catch (err) {
      return fail(reply, err);
    }
  });
  app.post<{ Body: { setId?: string; unitId?: string } }>(
    "/api/english/drill",
    async (req, reply) => {
      try {
        return await aiDrill(
          sqlite,
          deps,
          String(req.body?.setId ?? ""),
          String(req.body?.unitId ?? ""),
        );
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  // 生词本
  app.get("/api/vocab", async () => listVocab(sqlite));
  app.post<{ Body: { words?: { word: string }[]; source?: string; push?: boolean } }>(
    "/api/vocab",
    async (req, reply) => {
      const words = Array.isArray(req.body?.words) ? req.body.words.slice(0, 200) : [];
      const r = addWords(sqlite, words, String(req.body?.source ?? ""));
      ctx.changed("vocab");
      // 填了墨墨 token 就顺手推过去（推不上不影响加进生词本）
      const t = await token();
      if (t && req.body?.push !== false)
        pushWords(
          sqlite,
          t,
          words.map((w) => w.word),
        )
          .then(() => ctx.changed("vocab"))
          .catch(() => {});
      return r;
    },
  );
  app.delete<{ Params: { id: string } }>("/api/vocab/:id", async (req) => {
    deleteWord(sqlite, req.params.id);
    ctx.changed("vocab");
    return { ok: true };
  });
  app.post<{ Body: { words?: string[] } }>("/api/vocab/push", async (req, reply) => {
    try {
      const list = Array.isArray(req.body?.words)
        ? req.body.words.map(String)
        : listVocab(sqlite)
            .filter((w) => !w.pushedAt)
            .map((w) => w.word);
      if (!list.length) return { result: {}, sent: 0, added: 0 };
      if (!(await enabled())) return reply.code(400).send({ error: "没有启用墨墨背单词" });
      const r = await pushWords(sqlite, await token(), list);
      ctx.changed("vocab");
      return r;
    } catch (err) {
      return fail(reply, err);
    }
  });

  // 墨墨
  app.get("/api/momo", async () => {
    let tokenSet = false;
    let secretError: string | undefined;
    try {
      tokenSet = !!(await token());
    } catch (err) {
      secretError = (err as Error).message;
    }
    return {
      enabled: await enabled(),
      tokenSet,
      ...(secretError ? { secretError } : {}),
      learnHarness: !!learnHarnessToken(learnHarnessDir),
      sync: await settings.get(SCORE_SETTING_KEYS.momoSync, null),
      words: (sqlite.prepare("SELECT count(*) n FROM momo_words").get() as { n: number }).n,
    };
  });
  app.put<{ Body: { token?: string; fromLearnHarness?: boolean } }>(
    "/api/momo/token",
    async (req, reply) => {
      const t = req.body?.fromLearnHarness
        ? learnHarnessToken(learnHarnessDir)
        : String(req.body?.token ?? "").trim();
      if (!t) return reply.code(400).send({ error: "token 是空的" });
      try {
        const r = await testMomo(t);
        await secrets.set(MOMO_TOKEN, t);
        return { ok: true, count: r.count };
      } catch (err) {
        return fail(reply, err);
      }
    },
  );
  app.delete("/api/momo/token", async () => {
    await secrets.delete(MOMO_TOKEN);
    return { ok: true };
  });
  app.put<{ Body: { enabled?: unknown } }>("/api/momo/enabled", async (req, reply) => {
    if (typeof req.body?.enabled !== "boolean")
      return reply.code(400).send({ error: "enabled 要是 true 或 false" });
    await settings.set(SCORE_SETTING_KEYS.momoEnabled, req.body.enabled);
    if (req.body.enabled) void sync(false).catch(() => {});
    ctx.changed("score", "today", "vocab");
    return { enabled: req.body.enabled };
  });
  app.post<{ Body: { force?: boolean } }>("/api/momo/sync", async (req, reply) => {
    if (!(await enabled())) return reply.code(400).send({ error: "没有启用墨墨背单词" });
    try {
      const r = await sync(req.body?.force !== false);
      if (!r) return reply.code(400).send({ error: "还没填墨墨 token" });
      if (r.error) return reply.code(400).send({ error: r.error });
      return { words: r.words, at: r.at };
    } catch (err) {
      return fail(reply, err);
    }
  });
}
