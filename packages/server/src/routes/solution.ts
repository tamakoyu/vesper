/** 「看答案」后台生成，页面关掉后仍可继续写。 */
import {
  generateSolution,
  readSolutionQuestion,
  SOLUTION_PROMPT_VERSION,
  type SolutionContent,
  type SolutionState,
  solutionBasis,
} from "@vesper/agent";
import type { Ctx } from "./ctx.ts";

export function solutionRoutes(ctx: Ctx) {
  const { app, database, models, settings, filesDir } = ctx;
  const { sqlite } = database;
  const shutdown = new AbortController();
  const running = new Map<string, Promise<void>>();
  const errors = new Map<string, string>();
  const readSaved = sqlite.prepare(
    "SELECT content, basis FROM question_solutions WHERE question_id = ?",
  );
  const write = sqlite.prepare(`
    INSERT INTO question_solutions (question_id, content, basis, prompt_version, model, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (question_id) DO UPDATE SET content = excluded.content, basis = excluded.basis,
      prompt_version = excluded.prompt_version, model = excluded.model, created_at = excluded.created_at`);

  const savedOf = (id: string, basis: string) => {
    const saved = readSaved.get(id) as { content: string; basis: string } | undefined;
    return saved
      ? { content: JSON.parse(saved.content) as SolutionContent, stale: saved.basis !== basis }
      : {};
  };
  const stateOf = (id: string, saved: ReturnType<typeof savedOf>): SolutionState => {
    if (running.has(id)) return { status: "running", ...saved };
    const error = errors.get(id);
    if (error) return { status: "failed", ...saved, error };
    return saved.content ? { status: "ready", ...saved } : { status: "none" };
  };

  app.addHook("preClose", async () => shutdown.abort());
  app.addHook("onClose", async () => {
    await Promise.allSettled(running.values());
  });

  const path = "/api/questions/:id/solution";
  app.get<{ Params: { id: string } }>(path, async (req, reply) => {
    const { id } = req.params;
    const q = readSolutionQuestion(sqlite, id);
    if (!q) return reply.code(404).send({ error: "找不到这道题" });
    return stateOf(id, savedOf(id, solutionBasis(q)));
  });

  app.post<{ Params: { id: string }; Body: { again?: boolean } }>(path, async (req, reply) => {
    const { id } = req.params;
    const q = readSolutionQuestion(sqlite, id);
    if (!q) return reply.code(404).send({ error: "找不到这道题" });
    const basis = solutionBasis(q);
    const saved = savedOf(id, basis);
    if (running.has(id)) return stateOf(id, saved);
    if (req.body?.again !== true && saved.content && !saved.stale) {
      if (errors.delete(id)) ctx.changed("solution");
      return stateOf(id, saved);
    }
    if (shutdown.signal.aborted) return reply.code(503).send({ error: "服务正在关闭" });

    errors.delete(id);
    const task = (async () => {
      try {
        const { content, model } = await generateSolution(
          { models, settings, filesDir },
          sqlite,
          q,
          shutdown.signal,
        );
        shutdown.signal.throwIfAborted();
        const current = readSolutionQuestion(sqlite, id);
        if (!current) return;
        if (solutionBasis(current) !== basis) throw new Error("题目在生成期间已修改，请重试");
        write.run(id, JSON.stringify(content), basis, SOLUTION_PROMPT_VERSION, model, Date.now());
      } catch (error) {
        if (!shutdown.signal.aborted) {
          errors.set(
            id,
            error instanceof Error && error.message ? error.message : "标准答案生成失败",
          );
        }
      } finally {
        running.delete(id);
        if (!shutdown.signal.aborted) ctx.changed("solution");
      }
    })();
    running.set(id, task);
    return stateOf(id, saved);
  });
}
