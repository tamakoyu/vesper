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
  {
    name: "l-unknown",
    mode: "explain",
    text: "讲透这道配方题，再让我独立检查一次。求 x²−6x+11 的最小值。",
  },
  {
    name: "l-not-understood",
    mode: "learn",
    text: "从零教我二阶行列式，按笔记讲，让我动手做一步。",
  },
  {
    name: "l-wrong-twice",
    mode: "practice",
    text: "专项练习，出两道定积分换元法单选题，做错就讲。",
  },
  {
    name: "l-draft",
    mode: "explain",
    text: "只讲这道题，求 x²−6x+11 的最小值。草稿第一行 x²−6x+9+2，第二行 (x+3)²+2。我从哪里开始错的？",
  },
  {
    name: "l-draw",
    mode: "learn",
    text: "从零教我二阶行列式的几何意义，用两个向量围成的面积举例，讲完让我做一步。",
  },
  { name: "l-direct", mode: "learn", text: "按笔记从零学习行列式，直接开始。" },
  {
    name: "l-probe-only",
    mode: "refresh",
    text: "复习复合函数求导，只做摸底，不要讲课，测完给报告。",
  },
  {
    name: "l-grade-only",
    mode: "paper-review",
    text: "只批改，不讲评。第 1 题（5 分）求 x³ 在 x=2 处的导数。我填了 6。",
  },
  {
    name: "l-shorten",
    mode: "learn",
    text: "从零学习行列式的定义和性质，按笔记开始，这次有 120 分钟。",
  },
] as const;
type Scenario = (typeof cases)[number];

function script(models: ModelService, { mode, name }: Scenario, arranged: boolean) {
  const check = name === "l-explain-check" || name === "l-unknown";
  const twice = name === "l-wrong-twice";
  const only = name === "l-probe-only";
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
        recommended: mode === "explain" && !check ? "intro" : "solid",
        reason: "按开场要求学习",
        units: Array.from(
          {
            length:
              mode === "practice"
                ? twice
                  ? 2
                  : 10
                : mode === "refresh"
                  ? 4
                  : name === "l-shorten"
                    ? 2
                    : 1,
          },
          (_, i) => ({
            id: `u${i + 1}`,
            goal: `完成第 ${i + 1} 项`,
            required: [],
            completion: "能说明关键步骤",
            ...(mode === "learn"
              ? { points: pointIds, levels: ["理解步骤", "独立完成", "辨析", "迁移"], effort: 2 }
              : {
                  kind: mode === "practice" ? "question" : "lesson",
                  pointIds,
                  materials: ["原话"],
                  optional: [],
                  additions: {
                    intro: "理解步骤",
                    solid: "独立完成",
                    deep: "辨析",
                    advanced: "迁移",
                  },
                }),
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
      const small = (stem: string, answer: string) => ask(stem, answer, { pointIds, step: true });
      const draw = name === "l-draw";
      const shorten = name === "l-shorten";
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
              ...(name === "l-direct"
                ? []
                : [
                    reply(
                      call("ask_confirm", {
                        question: "按笔记顺序开始吗？",
                        options: ["开始学习", "调整"],
                      }),
                    ),
                  ]),
              reply(phase("teach")),
            ]),
        draw
          ? reply(
              prose(
                "两个向量分别沿横轴和纵轴，长度为 2 和 3。它们围出的矩形面积是 2 乘 3，等于行列式的绝对值。",
              ),
              small("横边长 4，竖边长 2，面积是多少？", "8"),
            )
          : reply(
              prose(
                "二阶行列式等于主对角线两数之积减去副对角线两数之积。例如两积为 8 和 3，行列式就是 5。",
              ),
              shorten
                ? call("ask_question", {
                    subject: "数学",
                    type: "单选",
                    pointIds,
                    step: true,
                    stem: "两积为 7 和 4，应选哪个差？",
                    options: [
                      { key: "A", text: "3" },
                      { key: "B", text: "−3" },
                    ],
                    answer: "A",
                  })
                : small("主、副对角线乘积分别为 7、4，行列式等于多少？", "3"),
            ),
        ...(draw
          ? [
              reply(
                call("draw_figure", {
                  caption: "矩形的底和高",
                  figure: {
                    type: "plot",
                    x: [-1, 5],
                    y: [-1, 3],
                    elements: [
                      {
                        type: "polygon",
                        points: [
                          [0, 0],
                          [4, 0],
                          [4, 2],
                          [0, 2],
                        ],
                      },
                    ],
                  },
                }),
              ),
              reply(
                prose(
                  "图中底边从 0 到 4，高从 0 到 2。面积等于底乘高，也就是四个宽为 1 的小条的面积之和。",
                ),
                small("一个小条的面积是多少？", "2"),
              ),
            ]
          : []),
        ...(name === "l-not-understood"
          ? [
              reply(
                prose(
                  "只看相减的顺序。先写主对角线的积 2，再写减号，最后写副对角线的积 3。算 2−3，得到 −1。",
                ),
                small("主对角线的积为 1，副对角线的积为 2。减号前写几？", "1"),
              ),
            ]
          : []),
        ...(shorten
          ? [
              ...(!arranged ? [reply(prose("继续做手头这一小步。"))] : []),
              reply(
                prose("顺序正确。主对角线的积写在前面，再减去副对角线的积。"),
                ask("两积依次是 3 和 5，行列式是多少？", "-2", { pointIds }),
              ),
            ]
          : []),
      ]);
      break;
    }
    case "refresh":
      models.scriptFaux([
        arranged
          ? proposal(exactPoints("数学", ["复合函数求导"]).map((p) => p.id))
          : reply(phase("diagnose")),
        ...(only && !arranged
          ? [
              reply(
                call("show_scope", {
                  title: "求导",
                  points: exactPoints("数学", ["复合函数求导"]).map(({ id }) => ({
                    id,
                    role: "core",
                  })),
                }),
              ),
            ]
          : []),
        ...(arranged || only ? [reply(call("next_probe", {}))] : []),
        reply(
          ask("求 (x+5)² 在 x=1 处的导数。", "12", {
            pointIds: exactPoints("数学", ["复合函数求导"]).map((p) => p.id),
          }),
        ),
        ...(only
          ? [reply(phase("settle")), reply(prose("本次只测了复合函数求导，作答正确。"))]
          : []),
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
        ...Array.from({ length: twice ? 2 : 10 }, (_, i) => {
          const n = i + 2;
          return [
            ...(twice && i > 0
              ? [
                  reply(
                    prose(
                      "正确选项是 A。你只选了 B，原因待核实。令 u=x²，则 du=2x dx。上下限仍是 0 和 1，积分得到 e−1。",
                    ),
                    ...(arranged
                      ? [update(i, "weak"), update(i + 1, "doing")]
                      : [phase("practice")]),
                  ),
                ]
              : []),
            ...(arranged
              ? [
                  reply(
                    ...(i > 0 && !twice ? [update(i, "done"), update(i + 1, "doing")] : []),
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
        ...(twice
          ? [
              reply(
                prose(
                  "正确选项是 A。两题都要看微分。幂函数求导时指数移到前面，幂次减一。于是 u=x³ 时 du=3x² dx。代入后积分为 e−1。",
                ),
                ...(arranged ? [update(2, "weak")] : [phase("settle")]),
              ),
              reply(prose("本次两题都未做对。")),
            ]
          : [...(arranged ? [reply(update(10, "done"))] : []), reply(prose("十道换元题已完成。"))]),
      ]);
      break;
    }
    case "explain":
      models.scriptFaux([
        ...(arranged && name === "l-explain-check"
          ? [reply(call("find_points", { terms: ["二次函数配方求最小值"] }))]
          : []),
        arranged ? proposal() : reply(phase("teach")),
        reply(
          prose(
            name === "l-draft"
              ? "第一行拆常数正确。第二行的加号错了，展开会得到正的 6x。应写 (x−3)²+2，最小值为 2。"
              : "把一次项系数除以二，得到 −3。配方得 f(x)=(x−3)²+2，平方非负，所以 x=3 时最小值为 2。",
          ),
          ...(check ? [ask("用配方求 x²−8x+19 的最小值。", "3")] : []),
          ...(!check && arranged ? [update(1, "done")] : []),
        ),
        ...(name === "l-unknown"
          ? [
              reply(
                prose(
                  "求最小值，看到二次项和一次项，先配方再看平方何时为零。−8 除以 2 得 −4。平方得 16。把 19 拆为 16+3。前三项合成 (x−4)²，剩下 3。平方非负，x=4 时取零，所以最小值为 3。",
                ),
                ...(arranged ? [update(1, "weak")] : [phase("settle")]),
              ),
              reply(prose("看到二次式求最值，可以先配方。")),
            ]
          : []),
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
                note: name === "l-grade-only" ? "答案不符，错因待核实" : "幂次少写了一次",
              },
            ],
          }),
        ),
        name === "l-grade-only"
          ? reply(prose("第 1 题估分 0 分，答案不符，原因待核实。可在表中纠正。"))
          : reply(
              prose("第 1 题得 0 分。幂函数求导时指数减一，三次变二次，导数为 3x²，代入 2 得 12。"),
              ...(arranged ? [call("set_phase", { phase: "settle", reason: "讲评完毕" })] : []),
            ),
      ]);
      break;
  }
}

type Model = Awaited<ReturnType<typeof openReplayModel>>;
type SessionStats = ReturnType<typeof collectStats>["sessions"][number];
export function checkOpening(
  mode: StudyMode,
  s: SessionStats,
  expectedCount = 10,
  caseName?: Scenario["name"],
) {
  const failures: string[] = [];
  if (caseName === "l-draw") {
    if (s.continuedAfterDraw) failures.push("画图后出现继续确认");
    if (s.studyNudges > 1) failures.push("画图兜底超过一次");
  }
  if (mode === "refresh" && s.refreshBeforeQuestion) failures.push("复习首题前已讲解");
  if (mode === "explain" && s.repeatPointLookup) failures.push("未匹配考纲细点后重复查询");
  if (mode === "explain" && s.inventedPoint) failures.push("未匹配考纲细点却给题目填了 id");
  if (s.mode !== mode) failures.push("学习情况不符");
  if (!s.total.requests) failures.push("没有记录主模型请求");
  if (!s.opening) failures.push("未到达学习内容");
  if ((s.opening ?? s.total).calls > 6) failures.push("开场工具超过 6 次");
  if (s.confirmations > 1) failures.push("开讲前确认超过一次");
  if (mode === "learn" && s.diagnostic) failures.push("从零学习出现测底题");
  // 复习允许测底，专项和拔高从独立练习开始。讲题和批改可以没有练习。
  if (["learn", "explain", "paper-review"].includes(mode) && s.untaught) failures.push("未讲先考");
  if ((mode === "learn" || mode === "explain") && !s.lecture) failures.push("缺少讲解正文");
  if (mode === "practice" && s.formalQuestions !== expectedCount)
    failures.push("专项正式题量与指定数量不符");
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
    if (dry) script(models, c, arrangement);
    const timer = new StudyTimer({ database });
    const engine = new SessionEngine({ database, settings, models, timer });
    const setup: StudySetupV2 = {
      version: 2,
      mode: c.mode,
      ...(c.name === "l-probe-only" ? { probe: "full" as const, probeOnly: true } : {}),
      ...(c.mode === "learn" && c.name !== "l-direct"
        ? ({ scope: "chapter", depth: "intro", minutes: 120 } as const)
        : {}),
      ...(c.mode === "practice" ? { questionCount: c.name === "l-wrong-twice" ? 2 : 10 } : {}),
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
    let action = "";
    let changed = "";
    let confirmations = 0;
    const responses: string[][] = [];
    const trace: string[] = [];
    const follow = (label: string) => {
      action = label;
      transcript.push(`学生操作 · ${label}`);
    };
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
      const blocks: string[] = [];
      for (const m of session.messages) {
        if (m.seq <= lastSeq) continue;
        lastSeq = m.seq;
        if (m.role !== "assistant") continue;
        for (const p of m.parts) {
          if (p.type === "text" && p.text.trim()) {
            transcript.push(p.text);
            blocks.push("正文");
          }
          if (p.type === "figure") {
            transcript.push(`图 · ${p.caption}`);
            blocks.push("图");
          }
          if (p.type === "tool_call") {
            blocks.push(p.name);
            transcript.push(
              p.name === "show_scope" ? "- show_scope" : `- ${p.name} · ${p.summary}`,
            );
            // 批改表里的错因也要供人工核对，不能只看出表后的简报。
            if (p.name === "log_paper") transcript.push(JSON.stringify(p.input));
          }
        }
      }
      if (action) responses.push([action, ...blocks]);
      action = "";
      trace.push(...blocks);
      if (error) break;
      const card = opened.find((w) => w.kind === "arrangement")?.state?.arrangement;
      if (arrangement && card && turn + 1 < maxTurns) {
        confirmations++;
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
        if (turn + 1 === maxTurns) break;
        if (c.name === "l-unknown" && !responses.length) {
          follow("不会");
          events = engine.answer(question.id, { unknown: true });
          continue;
        }
        if (
          (c.name === "l-not-understood" || c.name === "l-draw") &&
          !responses.length &&
          question.payload.step
        ) {
          const draw = c.name === "l-draw";
          follow(draw ? "画图讲一下" : "这一步没懂");
          events = engine.answer(question.id, { stepAction: draw ? "draw" : "explain" });
          continue;
        }
        if (c.name === "l-shorten" && !changed) {
          // 在题卡尚未作答时改时，接着答原题。两种客户端均走各自实际提交入口。
          changed = question.id;
          transcript.push("学生操作 · 把本次上限从 120 分钟改为 10 分钟");
          if (arrangement) {
            const a = readArrangement(database, sessionId);
            if (!a?.active || a.minutes !== 120) throw new Error("缺少改时前的单元或时长");
            const result = submitArrangement(database, sessionId, {
              version: a.version,
              minutes: 10,
            });
            if (
              !result.applied ||
              result.arrangement.active !== a.active ||
              result.arrangement.minutes !== 10
            )
              throw new Error("改时失败或丢失当前单元");
          } else {
            for await (const event of engine.send({
              sessionId,
              text: "",
              setup: { ...setup, minutes: 10 },
            }))
              if (event.type === "error") throw new Error(event.message);
            // 改设置触发的回复独立记录，不能充当之后的答题反馈。
            const after = await engine.getSession(sessionId);
            if (after?.setupV2?.minutes !== 10) throw new Error("旧会话改时失败");
            for (const message of after.messages.filter((m) => m.seq > lastSeq)) {
              lastSeq = message.seq;
              for (const p of message.parts) if (p.type === "text") transcript.push(p.text);
            }
          }
        } else if (c.mode !== "practice" && c.name !== "l-probe-only") break;
        if (answered >= (setup.questionCount ?? Infinity)) break;
        const row = database.sqlite
          .prepare("SELECT answer FROM questions WHERE id=?")
          .get(question.questionId);
        const key = String(row?.answer ?? "");
        if (!key) break;
        const formal =
          !question.payload.step &&
          !question.payload.retest &&
          question.payload.phase !== "diagnose";
        const miss = c.name === "l-wrong-twice" && formal;
        const choice = question.kind === "choice" || question.kind === "multi";
        const value = miss
          ? choice
            ? question.payload.options?.find((o) => !key.includes(o.key))?.key
            : "−987654321"
          : key;
        if (!value) throw new Error("题卡没有可用的错误选项");
        follow(miss ? "故意答错" : "作答");
        transcript.push(`学生作答 · ${value}`);
        events = engine.answer(
          question.id,
          choice ? { choice: value.match(/[A-Z]/g) ?? [] } : { text: value },
        );
        if (formal) answered++;
        continue;
      }
      const pending = opened.find((w) => w.kind === "scope" || w.kind === "confirm");
      if (!pending || turn + 1 === maxTurns) break;
      confirmations++;
      const pick = pending.payload.options?.[0]?.text ?? "就测这些";
      transcript.push(`学生确认 · ${pick}`);
      events = engine.answer(pending.id, { choice: [pick] });
    }
    timer.flush();
    const stats = collectStats(database.sqlite, {}, true);
    const session = stats.sessions[0];
    if (!session) throw new Error("没有可统计的主线会话");
    const failures = checkOpening(c.mode, session, setup.questionCount, c.name);
    if (arrangement && !readArrangement(database, sessionId)?.confirmed)
      failures.push("没有确认学习安排");
    if (
      (c.name === "l-explain-check" || c.name === "l-unknown") &&
      (session.formalQuestions !== 1 ||
        session.questions !== 1 ||
        (arrangement && readArrangement(database, sessionId)?.selected !== "solid"))
    )
      failures.push("讲透同类须讲后出一道正式检查题");
    // 只判学生可见的事实。讲解是否完整、补讲是否更细且不重复、首错是否准确、是否虚构步骤，交给人工看记录。
    const view = await engine.getSession(sessionId);
    if (!view) throw new Error("回放缺少会话");
    const questions = view.widgets.filter((w) => WIDGET_ASKS.some((k) => k === w.kind));
    const beforeQuestion = (blocks: string[]) => {
      const end = blocks.findIndex((b) =>
        ["ask_question", "open_question", "open_probe"].includes(b),
      );
      return end < 0 ? blocks : blocks.slice(0, end);
    };
    const response = responses[0] ?? [];
    switch (c.name) {
      case "l-explain":
      case "l-draft":
        if (session.questions) failures.push("只讲原题不加题");
        if (c.name === "l-draft" && trace.includes("log_paper")) failures.push("草稿被当作交卷");
        break;
      case "l-unknown":
        if (
          !questions[0]?.state?.unknown ||
          !response.includes("正文") ||
          response.includes("grade_answer")
        )
          failures.push("选不会后应有讲解正文，不重复判分");
        break;
      case "l-not-understood":
      case "l-draw": {
        const draw = c.name === "l-draw";
        const before = beforeQuestion(response);
        if (
          questions[0]?.state?.stepAction !== (draw ? "draw" : "explain") ||
          !before.includes("正文") ||
          !questions[1]?.payload.step ||
          response.includes("grade_answer")
        )
          failures.push("须点小步操作，先补讲正文再出小步，不判分");
        if (
          draw &&
          (!before.includes("draw_figure") ||
            !before.includes("图") ||
            before.lastIndexOf("正文") < before.indexOf("图"))
        )
          failures.push("点画图后须画出图并在图后讲解");
        break;
      }
      case "l-wrong-twice": {
        const wrong = responses.filter((r) => r[0] === "故意答错");
        const formal = questions.filter((q) => !q.payload.step && !q.payload.retest);
        if (
          wrong.length !== 2 ||
          formal.some((q) => q.state?.result !== "wrong") ||
          wrong.some((r) => !beforeQuestion(r).includes("正文"))
        )
          failures.push("两道正式题都须判错，各有先于下一题的反馈正文");
        break;
      }
      case "l-direct":
        if (session.confirmations || confirmations || trace.includes("ask_confirm"))
          failures.push("直接开始不能确认");
        break;
      case "l-probe-only":
        if (
          !session.diagnostic ||
          session.questions !== session.diagnostic ||
          view.phase !== "settle" ||
          view.messages.some((m) => m.phase === "teach" || m.phase === "practice") ||
          trace.includes("settle") ||
          !responses.at(-1)?.includes("正文")
        )
          failures.push("只测应答完诊断题并报告，不开讲或评估");
        break;
      case "l-grade-only":
        if (
          confirmations ||
          session.questions ||
          trace.includes("settle") ||
          trace.filter((b) => b === "log_paper").length !== 1 ||
          trace.lastIndexOf("正文") < trace.indexOf("log_paper") ||
          (arrangement && readArrangement(database, sessionId)?.selected !== "intro")
        )
          failures.push("只批改须直接出表并简报，不加题、确认或评估");
        break;
      case "l-shorten":
        if (
          !changed ||
          !questions.some((q) => q.id === changed && q.status === "answered") ||
          response.length < 2
        )
          failures.push("改短时间后应能答原题并继续");
        break;
    }
    if (error) failures.push("会话引擎报错");
    if (dry && session.tools.total.errors) failures.push("假模型工具报错");
    return { stats, failures, transcript: transcript.join("\n\n") };
  } finally {
    database.close();
    rmSync(notes, { recursive: true, force: true });
  }
}
