/** 英语专项、生词本、墨墨的接口。墨墨 token 存在系统钥匙串（momo.token）。 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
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
import { SCORE_SETTING_KEYS } from "@vesper/db";
import type { Ctx } from "./ctx.ts";

/** LearnHarness 插件设置里填过的墨墨 token（只读） */
function learnHarnessToken(): string {
  const f = join(
    homedir(),
    "Library/Application Support/LearnHarness/data/plugins/kaoyan/data/settings.json",
  );
  if (!existsSync(f)) return "";
  try {
    return String(
      (JSON.parse(readFileSync(f, "utf8")) as { momoToken?: string }).momoToken ?? "",
    ).trim();
  } catch {
    return "";
  }
}

export function englishRoutes(ctx: Ctx, syncOnStart: boolean) {
  const { app, database, models, settings, filesDir, secrets } = ctx;
  const sqlite = database.sqlite;
  const deps = { models, settings, filesDir };
  const token = async () => (await secrets.get(MOMO_TOKEN))?.trim() || undefined;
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
      const r = await pushWords(sqlite, await token(), list);
      ctx.changed("vocab");
      return r;
    } catch (err) {
      return fail(reply, err);
    }
  });

  // 墨墨
  app.get("/api/momo", async () => ({
    tokenSet: !!(await token()),
    learnHarness: !!learnHarnessToken(),
    sync: await settings.get(SCORE_SETTING_KEYS.momoSync, null),
    words: (sqlite.prepare("SELECT count(*) n FROM momo_words").get() as { n: number }).n,
  }));
  app.put<{ Body: { token?: string; fromLearnHarness?: boolean } }>(
    "/api/momo/token",
    async (req, reply) => {
      const t = req.body?.fromLearnHarness
        ? learnHarnessToken()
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
  app.post<{ Body: { force?: boolean } }>("/api/momo/sync", async (req, reply) => {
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
