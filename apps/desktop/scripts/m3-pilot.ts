// 仅用于从桌面端主动运行的 M3 试课。读取四道预选题，学生与会话全部放在内存库。
import { mkdtempSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { app } from "electron";
import {
  SessionEngine,
  type SessionEvent,
  type WidgetView,
} from "../../../packages/agent/src/index.ts";
import { topicScope } from "../../../packages/core/src/index.ts";
import { migrate, openDatabase, questions, SettingsRepo } from "../../../packages/db/src/index.ts";
import { ModelService, type SlotConfig } from "../../../packages/models/src/index.ts";
import { SafeSecretFile } from "../src/secrets.ts";

app.setName("夕星");
const dir = join(app.getPath("appData"), "Vesper");
app.setPath("userData", mkdtempSync(join(dirname(fileURLToPath(import.meta.url)), "profile-")));
async function run() {
  await app.whenReady();
  console.log("启动隔离试课", process.argv.at(-1));
  const source = new DatabaseSync(join(dir, "vesper.db"), { readOnly: true });
  const db = openDatabase(":memory:");
  try {
    const row = source.prepare("SELECT value FROM settings WHERE key='models.slots'").get();
    const slots: SlotConfig = JSON.parse(String(row?.value));
    if (slots.main?.provider !== "deepseek" || slots.cheap?.provider !== "deepseek")
      throw new Error("本批只使用桌面已配置的 DeepSeek 主模型和便宜模型");
    const secrets = new SafeSecretFile(join(dir, "secrets.json"));
    const models = new ModelService({
      secrets: {
        get: (key) =>
          key === "credential.deepseek" ? secrets.get(key) : Promise.resolve(undefined),
        set: async () => {
          throw new Error("试课期间不能更改登录");
        },
        delete: async () => {
          throw new Error("试课期间不能更改登录");
        },
      },
    });
    migrate(db.sqlite);
    const settings = new SettingsRepo(db.db);
    await settings.set("models.slots", slots);
    const engine = new SessionEngine({ database: db, settings, models });
    const sample = source.prepare(
      "SELECT id,paper,year,number,type,stem,options,answer,analysis FROM questions WHERE source='真题' AND subject='数学' AND paper=? AND number=?",
    );
    const specs = [
      [2024, "1"],
      [2014, "10"],
      [2023, "11"],
      [2018, "9"],
    ] as const;
    for (const [year, number] of specs) {
      const q = sample.get(`${year} 数学一`, number);
      if (!q) throw new Error(`找不到试标题 ${year}/${number}`);
      await db.db
        .insert(questions)
        .values({
          id: `pilot-${year}`,
          subject: "数学",
          source: "真题",
          paper: String(q.paper),
          year,
          number,
          type: String(q.type),
          stem: String(q.stem),
          options: q.options ? JSON.parse(String(q.options)) : null,
          answer: String(q.answer),
          analysis: String(q.analysis),
        })
        .run();
      const tags = source
        .prepare("SELECT point_id, relation, at, `by` FROM question_points WHERE question_id=?")
        .all(String(q.id));
      for (const t of tags)
        db.sqlite
          .prepare("INSERT INTO question_points VALUES (?,?,?,?,?)")
          .run(`pilot-${year}`, String(t.point_id), String(t.relation), Number(t.at), String(t.by));
      const methods = source
        .prepare("SELECT value FROM question_tags WHERE kind='method' AND question_id=?")
        .all(String(q.id));
      for (const t of methods)
        db.sqlite
          .prepare("INSERT INTO question_tags VALUES (?,'method',?)")
          .run(`pilot-${year}`, String(t.value));
    }

    const mode = process.argv.at(-1);
    if (mode === "labels") {
      const items = await db.db.select().from(questions);
      const content = items.map(({ id, stem, options, answer, analysis }) => ({
        id,
        stem,
        options,
        answer,
        analysis,
      }));
      let reply = "";
      for await (const e of models.stream(
        slots.cheap,
        {
          systemPrompt:
            "独立复核以下四题，各小问逐题给出主考点（最多两个）、条件到任务的考法、每条解法的识别信号、必要前置、首个可观察错因和对应的诊断小题。区分必要能力和可选方法。只返回 JSON 数组，每题有 id、targets、pattern、routes、probes。请简洁，不复述题干。",
          messages: [{ role: "user", content: JSON.stringify(content), timestamp: Date.now() }],
        },
        { signal: AbortSignal.timeout(180000) },
      )) {
        if (e.type === "error") throw new Error(e.message);
        if (e.type === "text") reply += e.delta;
      }
      const parsed = JSON.parse(
        reply
          .replace(/^\s*```(?:json)?/i, "")
          .replace(/```\s*$/, "")
          .trim(),
      );
      if (!Array.isArray(parsed) || !items.every((q) => parsed.some((x) => x.id === q.id)))
        throw new Error("模型未返回全部四题");
      console.log(JSON.stringify(parsed));
    } else {
      const start =
        mode === "scope"
          ? "帮我对数学一的函数基础全面摸底，要范围图。今天时间只够做一道，之后给出现状报告和未测清单。"
          : mode === "expansion"
            ? "2023 数学一第11题，我知道要比二阶项，但是把 ln(1+x) 写成 x+x²/2。请判断卡点并给我一题专门补强。"
            : mode === "order"
              ? "2023 数学一第11题，我能正确写出几个二阶展开式，但觉得一次项抵消后只留到一次就够了。请判断卡点并给我一题专门补强。"
              : null;
      if (!start) throw new Error("需要 labels、scope、expansion 或 order");
      let w: WidgetView | undefined;
      let sessionId = "";
      const turn = async (stream: AsyncGenerator<SessionEvent>) => {
        w = undefined;
        for await (const e of stream) {
          if (e.type === "error") throw new Error(e.message);
          if (e.type === "session") sessionId = e.sessionId;
          if (e.type === "tool" && e.status !== "running") console.log("工具", e.name, e.status);
          if (e.type === "widget" && e.widget.status === "open") {
            w = e.widget;
            console.log(
              "控件",
              w.kind,
              w.payload.stem,
              "范围细点",
              w.payload.scope?.flatMap((g) => g.points).length,
            );
          }
        }
      };
      const options = () => ({ signal: AbortSignal.timeout(180000) });
      await turn(engine.send({ text: start, subject: "数学" }, options()));
      let answered = false;
      const seen: string[] = [];
      const expectedDrill = mode === "order" ? "first-surviving-term" : "series-coefficient";
      for (let i = 0; i < 8; i++) {
        const current: WidgetView | undefined = w;
        if (!current) break;
        const isQuestion = ["choice", "multi", "blank", "essay"].includes(current.kind);
        if (isQuestion && mode !== "scope") {
          const stage = seen.length ? "transfer" : "probe";
          if (current.payload.drill?.id !== expectedDrill || current.payload.drill.stage !== stage)
            throw new Error(
              `试课未通过：期望 ${expectedDrill}/${stage}，实际题干 ${current.payload.stem}`,
            );
          seen.push(stage);
        }
        if (isQuestion && mode === "scope" && answered) {
          await turn(
            engine.send({ sessionId, text: "时间到了，请直接给摸底报告和剩余清单。" }, options()),
          );
          break;
        }
        if (isQuestion) answered = true;
        const choice = current.payload.options?.[0]?.key;
        const text =
          current.kind === "scope"
            ? "确认范围"
            : current.kind === "confirm"
              ? "看懂了，继续"
              : mode === "scope"
                ? choice
                  ? "我先检查定义域是否关于原点对称，再比较 f(-x) 与 f(x)。今天到这里，请总结未测项。"
                  : "我试着利用函数的性质，还没有算出答案。今天到这里，请总结未测项。"
                : mode === "order"
                  ? seen.length === 1
                    ? "3"
                    : "-8"
                  : seen.length === 1
                    ? "-2"
                    : "-9/2";
        await turn(
          engine.answer(current.id, { text, ...(choice ? { choice: [choice] } : {}) }, options()),
        );
        if (seen.length === 2) break;
        if (mode === "scope" && answered && w?.kind === "confirm") break;
      }
      if (mode !== "scope" && seen.length !== 2) throw new Error("缺少无提示复验");
      const view = await engine.getSession(sessionId);
      if (mode === "scope") {
        const scope = view?.widgets.findLast((w) => w.kind === "scope");
        const core = scope?.payload.scope
          ?.filter((g) => g.role === "core")
          .flatMap((g) => g.points);
        const marks = scope?.state?.scope?.marks ?? {};
        const expected = topicScope("数学", "函数基础").points;
        if (
          !core ||
          core.length !== expected.length ||
          !expected.every((p) => core.some((q) => p.id === q.id)) ||
          !["周期性", "定义域与值域", "奇偶性", "隐函数的概念"].every((name) =>
            core.some((p) => p.name === name),
          ) ||
          !answered ||
          !core.every((p) => marks[p.id]) ||
          view?.phase !== "plan"
        )
          throw new Error(
            `专题收尾未通过：核心细点 ${core?.length ?? 0}/${expected.length}，尚缺 ${core?.filter((p) => !marks[p.id]).length ?? expected.length} 项结论，阶段 ${view?.phase}`,
          );
        console.log("验收通过", core.length, "个核心细点均有交代");
      }
      if (mode !== "scope") {
        const correct = db.sqlite
          .prepare(
            "SELECT count(*) AS n FROM answer_events WHERE session_id=? AND result='correct'",
          )
          .get(sessionId);
        if (correct?.n !== 2) throw new Error("单步检查和无提示复验未全部正确记分");
        if (
          w?.kind !== "confirm" ||
          !w.payload.options?.some((option) => option.text === "本次收尾")
        )
          throw new Error("针对性复验完成后应让学生选择是否继续");
        console.log("验收通过", expectedDrill, seen);
      }
      console.log(
        "会话结尾",
        view?.phase,
        view?.messages
          .filter((m) => m.role === "assistant")
          .slice(-2)
          .map((m) => m.parts.filter((p) => p.type === "text")),
      );
    }
  } catch (e) {
    console.error(e instanceof Error ? e.message : "试课失败");
    process.exitCode = 1;
  } finally {
    source.close();
    db.close();
    app.exit(process.exitCode === 1 ? 1 : 0);
  }
}
void run().catch((error) => {
  console.error(error.message);
  app.exit(1);
});
