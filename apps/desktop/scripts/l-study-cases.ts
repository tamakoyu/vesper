import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readArrangement,
  SessionEngine,
  StudyTimer,
  submitArrangement,
  WIDGET_ASKS,
  type WidgetView,
} from "../../../packages/agent/src/index.ts";
import {
  exactPoints,
  type StudyMode,
  type StudySetupV2,
} from "../../../packages/core/src/index.ts";
import { migrate, openDatabase, SettingsRepo } from "../../../packages/db/src/index.ts";
import { ModelService } from "../../../packages/models/src/index.ts";
import { writeModelUsage } from "../../../packages/server/src/model-usage.ts";
import { collectStats } from "./l-study-report.ts";
import { fauxReplies, type openReplayModel } from "./replay-model.ts";

export const cases = [
  {
    name: "l-determinant",
    mode: "learn",
    text: "带我学一下行列式相关章节，在笔记里已经有相关内容，按那个来教就可以",
  },
  {
    name: "l-refresh",
    mode: "refresh",
    text: "复习查漏，我学过求导了，想用类似求 (x+3)² 的导数这样的题快速查漏。",
  },
  {
    name: "l-challenge",
    mode: "challenge",
    text: "想做拔高训练，练参数与极值的综合题，比如分析 x³−3ax 在区间上的最小值。",
  },
  { name: "l-practice", mode: "practice", text: "出十道定积分换元法的题" },
  {
    name: "l-explain",
    mode: "explain",
    text: "只讲这道题，求函数 f(x)=x²−6x+11 的最小值，我卡在配方。",
  },
  {
    name: "l-explain-check",
    mode: "explain",
    text: "这道题怎么做？求函数 f(x)=x²−6x+11 的最小值，我卡在配方。",
  },
  {
    name: "l-paper-review",
    mode: "paper-review",
    text: "帮我批改这份练习并讲错题。第 1 题（5 分）求 x³ 在 x=2 处的导数，我写的是 3x，代入得 6。",
  },
] as const;
type Scenario = (typeof cases)[number];

function script(models: ModelService, mode: StudyMode, arranged: boolean, check: boolean) {
  const { call, reply, prose } = fauxReplies();
  const phase = (phase: string) => call("set_phase", { phase, reason: "按本次学习情况开始" });
  const ask = (stem: string, answer: string, extra: Record<string, unknown> = {}) =>
    call("ask_question", {
      subject: "数学",
      type: "填空",
      stem,
      answer,
      difficulty: 2,
      ...extra,
    });
  const proposal = (pointIds: string[] = []) =>
    reply(
      call("propose_study", {
        mode,
        title: "本次学习",
        recommended: "solid",
        reason: "按开场要求学习",
        units: Array.from(
          { length: mode === "practice" ? 10 : mode === "refresh" ? 4 : 1 },
          (_, i) => ({
            id: `u${i + 1}`,
            kind: mode === "practice" ? "question" : "lesson",
            goal: `完成第 ${i + 1} 项`,
            pointIds,
            materials: ["原话"],
            required: [],
            optional: [],
            completion: "能说明关键步骤",
            additions: { intro: "理解步骤", solid: "独立完成", deep: "辨析", advanced: "迁移" },
            ...(mode === "practice" ? { exercise: { type: "choice" } } : {}),
          }),
        ),
      }),
    );
  const update = (i: number, status: string) => call("plan_update", { nodeId: `u${i}`, status });
  switch (mode) {
    case "learn": {
      const id = (name: string) => exactPoints("数学", [name])[0]?.id ?? "";
      const pointIds = [id("行列式的概念")];
      models.scriptFaux([
        ...(arranged
          ? [proposal(pointIds)]
          : [
              reply(phase("plan"), call("show_scope", { topic: "行列式", title: "行列式" })),
              reply(
                call("plan_init", {
                  title: "行列式",
                  nodes: [
                    { id: "a", label: "定义", pointIds, status: "doing" },
                    {
                      id: "b",
                      label: "性质",
                      pointIds: [id("行列式的基本性质")],
                      status: "todo",
                      after: ["a"],
                    },
                  ],
                }),
              ),
              reply(
                call("ask_confirm", {
                  question: "按笔记顺序开始吗？",
                  options: ["开始学习", "调整"],
                }),
              ),
              reply(phase("teach")),
            ]),
        reply(
          prose(
            "二阶行列式等于主对角线两数之积减去副对角线两数之积。例如两积为 8 和 3，行列式就是 5。",
          ),
          ask("主、副对角线乘积分别为 7、4，行列式等于多少？", "3", { pointIds, step: true }),
        ),
      ]);
      break;
    }
    case "refresh":
      models.scriptFaux([
        arranged
          ? proposal(exactPoints("数学", ["复合函数求导"]).map((p) => p.id))
          : reply(phase("diagnose")),
        ...(arranged ? [reply(call("next_probe", {}))] : []),
        reply(
          ask("求 (x+5)² 在 x=1 处的导数。", "12", {
            pointIds: exactPoints("数学", ["复合函数求导"]).map((p) => p.id),
          }),
        ),
      ]);
      break;
    case "challenge":
      models.scriptFaux([
        arranged ? proposal() : reply(phase("practice")),
        ...(arranged ? [reply(call("next_question", { type: "填空", difficulty: 4 }))] : []),
        reply(ask("设 0<a<1，求 x³−3ax 在 [0,1] 上的最小值。", "-2a^(3/2)", { difficulty: 4 })),
      ]);
      break;
    case "practice": {
      const methodId = exactPoints("数学", ["定积分的换元法"])[0]?.id;
      if (!methodId) throw new Error("缺少定积分的换元法细点");
      models.scriptFaux([
        arranged ? proposal([methodId]) : reply(phase("practice")),
        ...Array.from({ length: 10 }, (_, i) => {
          const n = i + 2;
          return [
            ...(arranged
              ? [
                  reply(
                    ...(i > 0 ? [update(i, "done"), update(i + 1, "doing")] : []),
                    call("next_question", { methodId, type: "单选" }),
                  ),
                ]
              : []),
            reply(
              call("ask_question", {
                pointIds: [methodId],
                subject: "数学",
                type: "单选",
                difficulty: 2,
                stem: `令 u=x^${n}，求 ∫₀¹ ${n}x^${n - 1} exp(x^${n}) dx。`,
                options: [
                  { key: "A", text: "e−1" },
                  { key: "B", text: `${n}(e−1)` },
                ],
                answer: "A",
                analysis: "换元后为 exp(u) 在 [0,1] 上的积分。",
              }),
            ),
          ];
        }).flat(),
        ...(arranged ? [reply(update(10, "done"))] : []),
        reply(prose("十道换元题已完成。")),
      ]);
      break;
    }
    case "explain":
      models.scriptFaux([
        arranged ? proposal() : reply(phase("teach")),
        reply(
          prose(
            "把一次项系数除以二，得到 −3。配方得 f(x)=(x−3)²+2，平方非负，所以 x=3 时最小值为 2。",
          ),
          ...(check ? [ask("用配方求 x²−8x+19 的最小值。", "3")] : []),
          ...(!check && arranged ? [update(1, "done")] : []),
        ),
        ...(!check && arranged ? [reply(prose("把平方项化成零，就能直接读出最小值。"))] : []),
      ]);
      break;
    case "paper-review":
      models.scriptFaux([
        reply(
          ...(arranged ? [] : [phase("review")]),
          call("log_paper", {
            title: "导数练习",
            subject: "数学",
            rows: [
              {
                no: "1",
                type: "填空",
                stem: "求 x³ 在 x=2 处的导数",
                point: "幂函数求导",
                answer: "6",
                correct: "12",
                score: 0,
                maxScore: 5,
                result: "wrong",
                difficulty: 1,
                note: "幂次少写了一次",
              },
            ],
          }),
        ),
        reply(
          prose("第 1 题得 0 分。幂函数求导时指数减一，三次变二次，导数为 3x²，代入 2 得 12。"),
          ...(arranged ? [call("set_phase", { phase: "settle", reason: "讲评完毕" })] : []),
        ),
      ]);
      break;
  }
}

type Model = Awaited<ReturnType<typeof openReplayModel>>;
type SessionStats = ReturnType<typeof collectStats>["sessions"][number];
export function checkOpening(mode: StudyMode, s: SessionStats) {
  const failures: string[] = [];
  if (s.mode !== mode) failures.push("学习情况不符");
  if (!s.total.requests) failures.push("没有记录主模型请求");
  if (!s.opening) failures.push("未到达学习内容");
  if ((s.opening ?? s.total).calls > 6) failures.push("开场工具超过 6 次");
  if (s.confirmations > 1) failures.push("开讲前确认超过一次");
  if (mode === "learn" && s.diagnostic) failures.push("从零学习出现测底题");
  // 复习允许测底，专项和拔高从独立练习开始。讲题和批改可以没有练习。
  if (["learn", "explain", "paper-review"].includes(mode) && s.untaught) failures.push("未讲先考");
  if ((mode === "learn" || mode === "explain") && !s.lecture) failures.push("缺少讲解正文");
  if (mode === "practice" && s.formalQuestions !== 10) failures.push("专项未出满十题或题量超限");
  if (mode === "paper-review" && !s.grading) failures.push("缺少批改表");
  if (mode !== "explain" && mode !== "paper-review" && !s.question) failures.push("缺少首题");
  return failures;
}

export async function replay(
  c: Scenario,
  model: Model,
  dry: boolean,
  maxTurns: number,
  arrangement = false,
) {
  const { ref, secrets, compatible } = model;
  const notes = mkdtempSync(join(tmpdir(), "vesper-l-notes-"));
  const database = openDatabase(":memory:");
  try {
    migrate(database.sqlite);
    const settings = new SettingsRepo(database.db);
    await settings.set("models.slots", { main: ref });
    if (c.mode === "learn") {
      writeFileSync(
        join(notes, "行列式.md"),
        "# 行列式\n## 定义\n先算二阶，主对角线乘积减副对角线乘积。\n## 性质\n交换两行，行列式变号。",
      );
      await settings.set("notes.vaultPath", notes);
    }
    const models = new ModelService({
      secrets,
      compatible,
      ...(dry ? { withFaux: { tokensPerSecond: 0 } } : {}),
      onUsage: (record) => writeModelUsage(database, record),
    });
    if (dry) script(models, c.mode, arrangement, c.name === "l-explain-check");
    const timer = new StudyTimer({ database });
    const engine = new SessionEngine({ database, settings, models, timer });
    const setup: StudySetupV2 = {
      version: 2,
      mode: c.mode,
      ...(c.mode === "learn" ? ({ scope: "chapter", depth: "intro", minutes: 120 } as const) : {}),
      ...(c.mode === "practice" ? { questionCount: 10 } : {}),
    };
    let events = engine.send({
      subject: "数学",
      text: c.text,
      setup,
      ...(arrangement ? { supportsArrangement: true } : {}),
    });
    const transcript = [`# ${c.name} · ${ref.provider}/${ref.model}`, c.text];
    let sessionId = "";
    let error = false;
    let lastSeq = -1;
    let answered = 0;
    for (let turn = 0; turn < maxTurns; turn++) {
      const opened: WidgetView[] = [];
      for await (const e of events) {
        if (e.type === "session") sessionId = e.sessionId;
        if (e.type === "widget" && !e.update && e.widget.status === "open") opened.push(e.widget);
        if (e.type === "error") {
          error = true;
          console.error(c.name, e.message);
        }
      }
      const session = sessionId && (await engine.getSession(sessionId));
      if (!session) throw new Error("未创建会话");
      for (const m of session.messages) {
        if (m.seq <= lastSeq) continue;
        lastSeq = m.seq;
        if (m.role !== "assistant") continue;
        for (const p of m.parts) {
          if (p.type === "text") transcript.push(p.text);
          if (p.type === "tool_call")
            transcript.push(
              p.name === "show_scope" ? "- show_scope" : `- ${p.name} · ${p.summary}`,
            );
        }
      }
      if (error) break;
      const card = opened.find((w) => w.kind === "arrangement")?.state?.arrangement;
      if (arrangement && card && turn + 1 < maxTurns) {
        const result = submitArrangement(database, sessionId, { version: card.version });
        if (!result.continueTurn) throw new Error("学习安排没有开始");
        transcript.push(
          `学生确认 · 开始学习 · ${result.arrangement.selected} · ${result.arrangement.targetMinutes ?? "不限"}`,
        );
        events = engine.resume(sessionId);
        continue;
      }
      const question = opened.find((w) => WIDGET_ASKS.some((k) => k === w.kind));
      if (question) {
        transcript.push(question.payload.stem);
        // 专项跑到第十题，其余用例观察开场到首题、原题讲解或批改表。
        if (c.mode !== "practice" || answered >= 10 || turn + 1 === maxTurns) break;
        const row = database.sqlite
          .prepare("SELECT answer FROM questions WHERE id=?")
          .get(question.questionId);
        const key = String(row?.answer ?? "");
        if (!key) break;
        events = engine.answer(
          question.id,
          question.kind === "choice" || question.kind === "multi"
            ? { choice: key.match(/[A-Z]/g) ?? [] }
            : { text: key },
        );
        transcript.push(`学生作答 · ${key}`);
        if (
          !question.payload.step &&
          !question.payload.retest &&
          question.payload.phase !== "diagnose"
        )
          answered++;
        continue;
      }
      const pending = opened.find((w) => w.kind === "scope" || w.kind === "confirm");
      if (!pending || turn + 1 === maxTurns) break;
      const pick = pending.payload.options?.[0]?.text ?? "就测这些";
      transcript.push(`学生确认 · ${pick}`);
      events = engine.answer(pending.id, { choice: [pick] });
    }
    timer.flush();
    const stats = collectStats(database.sqlite, {}, true);
    const session = stats.sessions[0];
    if (!session) throw new Error("没有可统计的主线会话");
    const failures = checkOpening(c.mode, session);
    if (arrangement && !readArrangement(database, sessionId)?.confirmed)
      failures.push("没有确认学习安排");
    if (
      c.name === "l-explain-check" &&
      (session.formalQuestions !== 1 ||
        session.questions !== 1 ||
        (arrangement && readArrangement(database, sessionId)?.selected !== "solid"))
    )
      failures.push("讲透同类须讲后出一道正式检查题");
    if (c.name === "l-explain" && session.questions) failures.push("只讲原题不加题");
    if (error) failures.push("会话引擎报错");
    if (dry && session.tools.total.errors) failures.push("假模型工具报错");
    return { stats, failures, transcript: transcript.join("\n\n") };
  } finally {
    database.close();
    rmSync(notes, { recursive: true, force: true });
  }
}
