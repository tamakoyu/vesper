import {
  DIAGNOSTIC_DRILLS,
  exactPoints,
  GAP_PATTERN,
  POINTS,
  type StudyMode,
  type StudySetupV2,
  type StudyUnitDraft,
} from "@vesper/core";
import { type Database, migrate, openDatabase } from "@vesper/db";
import { afterEach, expect, it } from "vitest";
import { diagnosisProgress } from "./scope.ts";
import { DAY_MS } from "./scope-evidence.ts";
import {
  arrangementCommand,
  arrangementSummary,
  previewArrangement,
  proposeStudy,
  readArrangement,
  reflowArrangement,
  studyContinuation,
  submitArrangement,
} from "./study-arrangement.ts";
import { studyPermissions } from "./study-load.ts";
import { studySummary } from "./study-summary.ts";
import { practiceCounts } from "./study-tasks.ts";
import { StudyTimer } from "./study-time.ts";
import { buildTools } from "./tools.ts";
import type { ToolContext, WidgetView } from "./types.ts";
import { answerWidget, gradeWidget } from "./widgets.ts";

let d: Database;
let ctx: ToolContext;
let last: WidgetView;
const tools = new Map(buildTools().map((t) => [t.name, t]));
const points = POINTS.filter((p) => p.subject === "数学").map((p) => p.id);
const method = exactPoints("数学", ["定积分的换元法"])[0]?.id ?? "";
const now = 1700000000000;
afterEach(() => d?.close());
function setup(mode: StudyMode, choice: Partial<StudySetupV2> = {}, text = "按安排学习") {
  d = openDatabase(":memory:");
  migrate(d.sqlite);
  d.sqlite
    .prepare(
      "INSERT INTO sessions(id,title,subject,setup,updated_at) VALUES('s','合成','数学',?,0)",
    )
    .run(JSON.stringify({ version: 2, mode, ...choice }));
  d.sqlite
    .prepare("INSERT INTO messages(id,session_id,seq,role,parts) VALUES('m','s',0,'user',?)")
    .run(
      JSON.stringify([
        { type: "text", text },
        { type: "command", name: arrangementCommand, text: "" },
      ]),
    );
  ctx = {
    database: d,
    sessionId: "s",
    messageId: "m",
    now: () => now,
    emit: (e) => {
      if (e.type === "widget" && !e.update) last = e.widget;
    },
  };
  return (units: StudyUnitDraft[]) =>
    proposeStudy.run(ctx, { mode, title: "合成", reason: "按原话", recommended: "solid", units });
}
function unit(i: number, point = method): StudyUnitDraft {
  return {
    id: `u${i}`,
    kind: "lesson",
    goal: `目标${i}`,
    pointIds: [point],
    leaves: [point.split("#")[0] ?? ""],
    required: [],
    optional: [],
    materials: ["原话"],
    completion: "独立解答",
    additions: { intro: "识别", solid: "计算", deep: "变式", advanced: "综合" },
  };
}
async function call(name: string, args: Record<string, unknown> = {}) {
  const tool = tools.get(name);
  if (!tool) throw new Error(name);
  return tool.run(ctx, args);
}
function bank(id: string, level: number, point = method, type = "填空") {
  d.sqlite
    .prepare(
      "INSERT INTO questions(id,subject,source,type,stem,answer,analysis) VALUES (?,'数学','习题',?,?,'1','合成解析')",
    )
    .run(id, type, `题面${id}`);
  d.sqlite.prepare("INSERT INTO question_points VALUES (?,?,'tested',0,'ai')").run(id, point);
  d.sqlite
    .prepare(
      "INSERT INTO question_difficulty(question_id,level,standard,by,at) VALUES (?,?,1,'ai',1)",
    )
    .run(id, level);
}
const start = () => submitArrangement(d, "s", { version: 1 }, now).arrangement;
const ask = (point: string, extra: Record<string, unknown> = {}) =>
  call("ask_question", {
    subject: "数学",
    type: "填空",
    stem: "合成题",
    answer: "1",
    difficulty: 2,
    pointIds: [point],
    ...extra,
  });
const answer = () => answerWidget(d, last.id, { text: "1" }, now + 1);
const definitions = () =>
  studyPermissions(d, "s", [...tools.values()], {
    branch: false,
    manualDraw: false,
    directLesson: false,
    firstTurn: false,
    selected: false,
  }).tools;
const offered = () => definitions().map((t) => t.name);

async function intro(point = method) {
  const propose = setup("learn", { depth: "intro" });
  await propose([unit(0, point)]);
  const a = start();
  d.sqlite
    .prepare("UPDATE widgets SET state=json_set(state,'$.tasks[0].resumeMessageId','m') WHERE id=?")
    .run(a.id);
}

it("矩阵入门复验在同档补选，课中习题优先，保留复验与主考限制", async () => {
  const point = exactPoints("数学", ["初等矩阵"])[0]?.id ?? "";
  await intro(point);
  bank("real", 2, point);
  d.sqlite.exec("UPDATE questions SET source='真题' WHERE id='real'");
  bank("book", 2, point);
  bank("hard", 3, point);
  bank("outside", 1);
  const result = await call("next_question", { pointId: point, difficulty: 1, retest: true });
  expect(result.output).toMatchObject({
    候选题: [{ id: "book", 难度: 2, 调整: "难度" }, { id: "real" }],
  });
  expect((await call("open_question", { id: "book", retest: true })).terminal).toBe(true);
  expect(last.payload).toMatchObject({ retest: true, difficulty: 2 });
});

it("首选精确匹配，补选保持同方法，近期、需复核、缺图、其他主考都不能拿来改编", async () => {
  await intro();
  bank("preferred", 2, method, "解答");
  bank("a", 2);
  bank("b", 1);
  bank("other", 1, points[0]);
  expect(
    (await call("next_question", { pointId: method, difficulty: 2, type: "解答" })).output,
  ).toMatchObject({ 候选题: [{ id: "preferred" }, { id: "a" }, { id: "b" }] });
  expect(
    (await call("next_question", { pointId: method, methodId: points[0] })).output,
  ).toMatchObject({ 候选题: [] });
  d.sqlite.exec(`UPDATE questions SET figure_missing=1 WHERE id='preferred';
    INSERT INTO question_labels(question_id,part,ord,tested,methods,pattern,status,version,at) VALUES ('a','整题',0,'[]','[]','测试','需复核',3,1);
    INSERT INTO answer_events(id,question_id,at,result,context) VALUES ('e','b',${now - 1},'correct','quick')`);
  const result = await call("next_question", { pointId: method });
  expect(result.output).toMatchObject({ 候选题: [] });
  expect(result.output).not.toHaveProperty("改编素材");
  expect((await ask(method)).terminal).toBe(true);
  expect(last.payload.source).toBe("AI 出题");
});

it("求逆想看过程也先给填空原题，不能跳过核对，改编保存真实书名、题号和改动", async () => {
  const point = exactPoints("数学", ["用初等变换求逆"])[0]?.id ?? "";
  await intro(point);
  bank("blank", 2, point);
  d.sqlite.exec("UPDATE questions SET book='合成练习册',number='6' WHERE id='blank'");
  const result = await call("next_question", { pointId: point, difficulty: 2, type: "解答" });
  expect(result.output).toMatchObject({ 候选题: [{ id: "blank", 类型: "填空", 调整: "题型" }] });
  const extra = { type: "解答", stem: "合成求逆，写出每步行变换并验算" };
  for (const args of [
    extra,
    { ...extra, adaptedFrom: "无依据的出处" },
    { ...extra, originalId: "wrong", change: "增加验算" },
  ]) {
    expect((await ask(point, args)).terminal).not.toBe(true);
  }
  expect(d.sqlite.prepare("SELECT count(*) n FROM questions").get()?.n).toBe(1);
  expect(
    d.sqlite.prepare("SELECT count(*) n FROM widgets WHERE question_id IS NOT NULL").get()?.n,
  ).toBe(0);
  const change = "原题只填结果，保留行变换求逆，增加记录每步变换和验算";
  expect((await ask(point, { ...extra, originalId: "blank", change })).terminal).toBe(true);
  expect(last.payload).toMatchObject({
    source: expect.stringContaining("合成练习册"),
    adaptation: { id: "blank", change },
  });
  expect(
    d.sqlite
      .prepare("SELECT adapted_from->>'$.originalId' AS id FROM questions WHERE source='会话'")
      .get()?.id,
  ).toBe("blank");
  await answer();
  await gradeWidget(d, last.id, { result: "correct", feedback: "过程正确" }, now + 1);
  expect((await call("next_question", { pointId: point, retest: true })).output).toMatchObject({
    候选题: [],
  });
});

it("跳过选题直接自编时自动查库，未逐题说明无法改编前不发题，小步保持独立", async () => {
  await intro();
  bank("a", 2);
  bank("b", 1);
  expect((await ask(method, { step: true })).terminal).toBe(true);
  await answer();
  await gradeWidget(d, last.id, { result: "correct", feedback: "对" }, now + 1);
  const result = await ask(method);
  expect(result.isError).toBeFalsy();
  expect(result.terminal).toBeFalsy();
  expect(result.output).toMatchObject({ 未发题: true, 候选题: [{ id: "a" }, { id: "b" }] });
  const bankSkip = [
    { id: "a", reason: "依赖未讲的另一种运算，去掉就变成原例" },
    { id: "b", reason: "整题条件直接给出本次要独立判断的结论" },
  ];
  expect((await ask(method, { bankSkip: bankSkip.slice(0, 1) })).terminal).toBeFalsy();
  expect((await ask(method, { bankSkip })).terminal).toBe(true);
  expect(last.payload.source).toBe("AI 出题");
});

it("同一单元先查空再换点，不能沿用空结果跳过原题", async () => {
  const propose = setup("refresh", { probe: "none" });
  const other = points[0] ?? "";
  await propose([
    {
      ...unit(0),
      pointIds: [method, other],
      leaves: [method.split("#")[0] ?? "", other.split("#")[0] ?? ""],
    },
  ]);
  start();
  bank("fit", 2);
  expect((await call("next_question", { pointId: other })).output).toMatchObject({ 候选题: [] });
  expect((await ask(method)).output).toMatchObject({ 未发题: true, 候选题: [{ id: "fit" }] });
  expect((await call("open_question", { id: "fit" })).terminal).toBe(true);
});

it("入门只有相邻难度素材时，不能改复验标记发原题或用原难度改编", async () => {
  await intro();
  bank("hard", 3);
  expect((await call("next_question", { pointId: method, retest: true })).output).toMatchObject({
    候选题: [],
    改编素材: [{ id: "hard", 仅供改编: true }],
  });
  expect((await call("open_question", { id: "hard" })).isError).toBe(true);
  const adaptation = { originalId: "hard", change: "保留换元，删去额外的分段判断", retest: true };
  expect((await ask(method, { ...adaptation, difficulty: 3 })).isError).toBe(true);
  expect((await ask(method, { ...adaptation, difficulty: 2 })).terminal).toBe(true);
  expect(last.payload).toMatchObject({ difficulty: 2, retest: true, adaptation: { id: "hard" } });
});

it("专项保留指定题型与难度，其他题型只供改编，发题时复核原题是否仍可用", async () => {
  const propose = setup("practice", { minutes: null, questionCount: 1 });
  await propose([{ ...unit(0), kind: "question", exercise: { type: "essay", difficulty: 2 } }]);
  start();
  bank("material", 2);
  bank("near", 3, method, "解答");
  bank("far", 5, method, "解答");
  const result = await call("next_question", { type: "填空", difficulty: 1 });
  expect(result.output).toMatchObject({
    候选题: [],
    改编素材: [{ id: "material" }, { id: "near" }],
  });
  expect((await call("open_question", { id: "material" })).isError).toBe(true);
  expect((await call("open_question", { id: "near" })).isError).toBe(true);
  d.sqlite.exec("UPDATE questions SET figure_missing=1 WHERE id='material'");
  expect(
    (await ask(method, { type: "解答", originalId: "material", change: "保留考法，补充过程" }))
      .terminal,
  ).toBeFalsy();
  expect(
    (await ask(method, { type: "解答", originalId: "near", change: "保留方法，简化计算" }))
      .terminal,
  ).toBe(true);
});

it("从零学习未讲时指定或省略细点都不会误报缺题，不能用旧权限跨单元选题", async () => {
  const propose = setup("learn");
  await propose([unit(0), unit(1, points[0])]);
  const a = start();
  bank("learn", 2);
  expect(offered()).not.toContain("next_question");
  for (const args of [{ pointId: method }, {}])
    expect(await call("next_question", args)).toMatchObject({
      isError: true,
      output: expect.stringContaining("讲解"),
    });
  d.sqlite
    .prepare("UPDATE widgets SET state=json_set(state,'$.tasks[0].resumeMessageId','m') WHERE id=?")
    .run(a.id);
  expect(offered()).toContain("next_question");
  expect((await call("next_question", {})).output).toMatchObject({ 候选题: [{ id: "learn" }] });
  await call("plan_update", { nodeId: "u0", status: "done" });
  await call("plan_update", { nodeId: "u1", status: "doing" });
  expect(readArrangement(d, "s")?.active).toBe("u1");
  expect(offered()).not.toContain("next_question");
  expect((await call("next_question", {})).isError).toBe(true);
});

it("拔高先按目标难度、题型和单元选，排除近期题、缺图、待复核和范围外，禁止降档开题", async () => {
  const propose = setup("challenge", { depth: "advanced" });
  expect(method).toContain("#");
  await propose([unit(0)]);
  start();
  for (const key of ["fit", "recent", "missing", "review"]) bank(key, 5);
  bank("low", 2);
  bank("essay", 5, method, "解答");
  bank("outside", 5, points[0]);
  d.sqlite.exec(`UPDATE questions SET figure_missing=1 WHERE id='missing';
    INSERT INTO question_labels(question_id,part,ord,tested,methods,pattern,status,version,at) VALUES ('review','整题',0,'[]','[]','测试','需复核',3,1);
    INSERT INTO answer_events(id,question_id,at,result,context) VALUES ('a','recent',${now - 1000},'correct','quick')`);
  expect((await call("next_question", { type: "填空", methodId: method })).output).toMatchObject({
    目标难度: 5,
    候选题: [{ id: "fit", 题干: "题面fit", 标准答案: "1", 解析: "合成解析" }],
  });
  expect((await call("open_question", { id: "recent" })).isError).toBe(true);
  expect((await ask(method)).isError).toBe(true);
  expect((await call("open_question", { id: "low" })).isError).toBe(true);
  expect((await call("open_question", { id: "fit" })).terminal).toBe(true);
  await answer();
  expect(
    (await call("next_question", { type: "填空", difficulty: 5, retest: true })).output,
  ).toMatchObject({ 候选题: [], 说明: expect.stringContaining("AI 出题") });
});

it.each([true, false])("专项最后一个单元完成后不再提供选题，含复验 %s", async (retest) => {
  const propose = setup("practice", { minutes: null, questionCount: 1 });
  await propose([
    {
      ...unit(0),
      kind: "question",
      exercise: { type: "blank", ...(retest ? { retest: "blank" as const } : {}) },
    },
  ]);
  const a = start();
  expect(a.levels.solid.now).toHaveLength(1);
  await ask(method);
  await answer();
  if (retest) {
    expect(offered()).toContain("next_question");
    expect((await ask(method, { retest: true })).terminal).toBe(true);
    await answer();
  }
  expect(offered()).not.toContain("next_question");
  expect(offered()).not.toContain("open_question");
  expect(offered()).toContain("plan_update");
  expect((await call("next_question", {})).isError).toBe(true);
  expect((await call("next_question", { retest: true })).isError).toBe(true);
});

it("十道换元同法，按控件计正式题、跳过、引导和复验，满额不再出", async () => {
  const propose = setup("practice", { minutes: null }, "出十道定积分换元法的题");
  await propose([{ ...unit(0), kind: "question", exercise: { type: "blank", retest: "blank" } }]);
  const a = start();
  expect(a.levels.solid.now).toHaveLength(10);
  let end = "";
  for (const [i, nodeId] of a.levels.solid.now.entries()) {
    if (i) expect((await call("plan_update", { nodeId, status: "doing" })).isError).toBeFalsy();
    expect((await call("plan_update", { nodeId, status: "done" })).isError).toBe(true);
    expect((await call("next_question", { methodId: method })).output).toMatchObject({
      细点: [method],
      题型: "填空",
    });
    expect(offered()).toContain("next_question");
    expect((await ask(method, { stem: `合成换元题${i + 2}` })).terminal).toBe(true);
    expect(offered()).not.toContain("next_question");
    if (i === 2) await answerWidget(d, last.id, { skip: true }, now + 1);
    else await answer();
    expect((await ask(method)).isError).toBe(true);
    if (i === 0) {
      for (const name of ["next_question", "open_question"])
        expect(definitions().find((t) => t.name === name)?.parameters).toMatchObject({
          required: expect.arrayContaining(["retest"]),
          properties: { retest: { enum: [true] } },
        });
      expect((await call("next_question", {})).isError).toBe(true);
      expect((await call("next_question", { retest: true })).isError).toBeFalsy();
      expect((await ask(method, { step: true, stem: "合成换元题8" })).terminal).toBe(true);
      await answerWidget(d, last.id, { stepAction: "explain" }, now + 1);
      expect((await ask(method, { retest: true })).terminal).toBe(true);
      await answer();
      expect((await ask(method, { retest: true })).isError).toBe(true);
      expect((await call("next_question", { retest: true })).isError).toBe(true);
    }
    if (i === 0 || i === 2) {
      expect(definitions().find((t) => t.name === "next_question")?.description).toContain(
        "先用 plan_update",
      );
      expect((await call("next_question", {})).isError).toBe(true);
    }
    end = String((await call("plan_update", { nodeId, status: "done" })).output);
  }
  expect(end).toContain("题量已满");
  expect(practiceCounts(d, a)).toMatchObject({ issued: 10, answered: 9, correct: 9, retests: 1 });
  expect(studySummary(d, "s")).toMatchObject({
    kind: "practice",
    stats: { issued: 10, answered: 9, skipped: 1, retests: 1 },
  });
  const next = studyContinuation(d, "s");
  expect(next?.units).toMatchObject([{ unitId: a.levels.solid.now[2], status: "skipped" }]);
  expect(next?.completed).toHaveLength(9);
  expect((await ask(method)).isError).toBe(true);
  if (!next) throw new Error();
  const resumed = submitArrangement(
    d,
    "s",
    { version: next.version, resume: next },
    now + 86400000,
  );
  expect(resumed.arrangement.active).toBe(a.levels.solid.now[2]);
  expect((await ask(method)).terminal).toBe(true);
});

async function review(probe: "none" | "quick" | "full", minutes: number | null, probeOnly = false) {
  const propose = setup("refresh", { probe, minutes, probeOnly });
  await propose(points.slice(0, 42).map((p, i) => unit(i, p)));
  return probeOnly ? readArrangement(d, "s") : start();
}
const spend = (seconds: number) =>
  d.sqlite
    .prepare(
      "INSERT INTO study_time(id,session_id,phase,seconds,started_at,ended_at) VALUES ('t','s','diagnose',?,0,?)",
    )
    .run(seconds, seconds * 1000);

async function matrixReview() {
  const propose = setup("refresh");
  const tasks = Array.from({ length: 5 }, (_, i) => ({
    status: "done",
    finishedAt: i,
    actualSeconds: 81,
    baseSeconds: 100,
  }));
  d.sqlite.exec(`INSERT INTO sessions(id,title,subject,updated_at) VALUES ('history','往课','数学',0);
  INSERT INTO messages(id,session_id,seq,role,parts) VALUES ('history-m','history',0,'user','[]')`);
  d.sqlite
    .prepare(
      "INSERT INTO widgets(id,session_id,message_id,kind,status,payload,state) VALUES('old','history','history-m','arrangement','answered','{}',?)",
    )
    .run(JSON.stringify({ arrangement: { mode: "refresh" }, tasks }));
  const ids = points.filter((p) => p.startsWith("数学/线性代数/矩阵/")).slice(0, 11);
  const weak = exactPoints("数学", ["伴随矩阵"])[0]?.id ?? "";
  bank("prior", 1, ids[10]);
  bank("miss1", 3, weak);
  bank("miss2", 4, weak);
  d.sqlite.exec(`INSERT INTO answer_events(id,question_id,at,result,context) VALUES
    ('old','prior',${now - 1},'correct','quick'),
    ('e1','miss1',${now - 20 * DAY_MS},'partial','quick'),
    ('e2','miss2',${now - 16 * DAY_MS},'careless','quick')`);
  for (const i of [2, 4, 6, 7, 8]) for (let n = 0; n < 3; n++) bank(`fit-${i}-${n}`, 3, ids[i]);
  await propose(
    Array.from({ length: 6 }, (_, i) => {
      const pointIds = ids.slice(i * 2, i * 2 + 2);
      const leaves = [...new Set(pointIds.map((id) => id.split("#")[0] ?? ""))];
      return { ...unit(i), pointIds, leaves };
    }),
  );
  return { ids, weak, change: { version: 1, depth: "deep", probe: "quick" } as const };
}
it("矩阵快速查漏不限和默认相同，30 分钟不进测底，直接从首单元做题", async () => {
  const { change } = await matrixReview();
  const deep = previewArrangement(d, "s", change, now).levels.deep;
  expect(deep.probe.count).toBeGreaterThanOrEqual(3);
  expect(previewArrangement(d, "s", { ...change, minutes: null }, now).levels.deep.probe).toEqual(
    deep.probe,
  );
  const a = submitArrangement(d, "s", { ...change, minutes: 30 }, now).arrangement;
  expect(a.levels.deep.probe).toMatchObject({ count: 0, minutes: 0 });
  expect(arrangementSummary(a)).not.toMatch(/测底 \d+ 题/);
  expect(d.sqlite.prepare("SELECT phase FROM sessions WHERE id='s'").get()?.phase).toBe("teach");
  expect(a.active).toBe("u0");
  expect(offered()).not.toContain("next_probe");
  expect((await setPhase("diagnose")).isError).toBe(true);
});

it("推荐扎实改选深入，未改时长，测一题用 2.75 分钟仍有下一题，重排沿用预算", async () => {
  const { change, ids, weak } = await matrixReview();
  const preview = previewArrangement(d, "s", change, now);
  expect(preview.paceFactor).toBe(0.81);
  expect(preview.levels.deep.probe.timeLimit).toBeCloseTo(8.721);
  const a = submitArrangement(d, "s", change, now).arrangement;
  expect(a.levels.deep.probe).toEqual(preview.levels.deep.probe);
  expect(a.targetMinutes).toBe(68);
  expect(arrangementSummary(a)).toContain("本次约 68 分钟，测底 3 题");
  expect(new StudyTimer({ database: d }).state("s")?.targetMinutes).toBe(68);
  const scope = diagnosisProgress(d, "s")?.widget;
  expect(scope?.state?.scope?.route?.minutes).toBe(68);
  expect(scope?.payload.probeBudget?.limit).toBe(a.levels.deep.probe.timeLimit);
  expect((await call("next_probe")).output).toMatchObject({
    进度: { total: 11, cap: 3 },
    下一个点: { id: weak },
    候选题: [{ id: "fit-8-0" }, { id: "fit-8-1" }, { id: "fit-8-2" }],
  });
  expect((await call("open_question", { id: "fit-8-0" })).terminal).toBe(true);
  await answerWidget(d, last.id, { unknown: true }, now + 1);
  spend(165);
  expect((await call("next_probe")).output).toMatchObject({
    进度: { answered: 1 },
    下一个点: { id: ids[2] },
    候选题: [{ id: "fit-2-0" }, { id: "fit-2-1" }, { id: "fit-2-2" }],
  });
  const next = reflowArrangement(d, "s", a, now + 2);
  expect(next.levels.deep.probe.timeLimit).toBe(a.levels.deep.probe.timeLimit);
  expect(next.levels.deep.probe.count).toBe(2);
  expect((await call("next_probe")).output).toHaveProperty("下一个点");
});

it("填了具体分钟时，自动重排不按缩短的目标重算测底预算", async () => {
  const propose = setup("refresh", { minutes: 60 });
  await propose(points.slice(0, 3).map((p, i) => unit(i, p)));
  const a = start();
  expect(a.targetMinutes).toBeLessThan(60);
  expect(reflowArrangement(d, "s", a, now + 1).levels.solid.probe.timeLimit).toBe(9);
});

const setPhase = (phase: string) => call("set_phase", { phase, reason: "按安排继续" });
function phases() {
  const tool = definitions().find((t) => t.name === "set_phase");
  if (!tool) throw new Error("缺 set_phase");
  const schema = tool.parameters as { properties: { phase: { enum: string[] } } };
  return schema.properties.phase.enum;
}
const say = (text: string) =>
  d.sqlite
    .prepare("INSERT INTO messages(id,session_id,seq,role,parts) VALUES('latest','s',10,'user',?)")
    .run(JSON.stringify([{ type: "text", text }]));

it("测底错题逐道待复验，同考点换题复验答对才销掉", async () => {
  await review("quick", 60);
  bank("p0", 2, points[0]);
  bank("p1", 2, points[1]);
  // 旧标注多带一个细点，以重标后的为准。
  d.sqlite
    .prepare("INSERT INTO question_points VALUES ('p0',?,'tested',0,'ai')")
    .run(points[2] ?? "");
  d.sqlite
    .prepare(
      "INSERT INTO question_labels(question_id,part,ord,tested,methods,status,version,at) VALUES ('p0','整题',0,?,'[]','AI已标',3,1)",
    )
    .run(JSON.stringify([points[0]]));
  const probes: string[] = [];
  for (const id of ["p0", "p1"]) {
    expect((await call("open_question", { id })).terminal).toBe(true);
    probes.push(last.id);
    await answerWidget(d, last.id, { unknown: true }, now + 1);
  }
  const waiting = () => studySummary(d, "s")?.stats.pendingRetests;
  expect(waiting()).toEqual(probes);
  say("不用再测了");
  expect((await setPhase("teach")).isError).toBeFalsy();
  expect((await call("plan_update", { nodeId: "u0", status: "doing" })).isError).toBeFalsy();
  const retest = async (stem: string, reply: { unknown: true } | { text: string }) => {
    const point = points[0] ?? "";
    const r = await ask(point, { stem, retest: true });
    expect(r).toMatchObject({ terminal: true });
    await answerWidget(d, last.id, reply, now + 2);
  };
  await retest("换题一", { unknown: true });
  expect(waiting()).toEqual(probes);
  await retest("换题二", { text: "1" });
  expect(waiting()).toEqual([probes[1]]);
});

it.each(["不用再测了", "测够了", "结束测底", "提前结束测底", "不用再测了，别提前结束这节课"])(
  "%s 只结束测底，不能直接结算",
  async (text) => {
    await review("quick", 60);
    say(text);
    expect(phases()).not.toContain("settle");
    expect((await call("next_probe")).output).toMatchObject({
      测底结束: expect.any(String),
      下一步: expect.stringContaining("u0"),
    });
    for (const result of [
      await setPhase("settle"),
      await call("settle", { summary: "测完", items: [] }),
    ])
      expect(result).toMatchObject({
        isError: true,
        output: expect.stringMatching(/set_phase.*teach.*plan_update.*u0/),
      });
    expect((await setPhase("teach")).isError).toBeFalsy();
    expect((await call("plan_update", { nodeId: "u0", status: "doing" })).isError).toBeFalsy();
  },
);

it("只认最近的学生消息，不能把否定当成要求结算", async () => {
  await review("quick", 60);
  d.sqlite.exec(
    `INSERT INTO messages(id,session_id,seq,role,parts) VALUES('prior','s',9,'user','[{"type":"text","text":"今天先到这里"}]')`,
  );
  say("不要提前结束，继续测");
  expect(phases()).not.toContain("settle");
  expect((await call("next_probe")).output).toHaveProperty("下一个点");
});

it("学生说今天先到这里，测底阶段可直接结算", async () => {
  await review("quick", 60);
  say("今天先到这里");
  expect(phases()).toContain("settle");
  expect((await setPhase("settle")).isError).toBeFalsy();
});

it("测底超时后只有后面的短单元能放下，指引和实际开始一致", async () => {
  const propose = setup("refresh", { minutes: 40 });
  bank("prior", 1, points[2]);
  d.sqlite.exec(
    `INSERT INTO answer_events(id,question_id,at,result,context) VALUES ('old','prior',${now - 1},'correct','quick')`,
  );
  await propose(points.slice(0, 3).map((p, i) => unit(i, p)));
  expect(start().levels.solid.now[0]).toBe("u0");
  spend(18 * 60);
  const result = await call("next_probe");
  expect(result.output).not.toHaveProperty("收尾");
  expect(result.output).toMatchObject({ 下一步: expect.stringContaining("u2") });
  expect((await setPhase("settle")).isError).toBe(true);
  expect((await setPhase("teach")).isError).toBeFalsy();
  expect((await call("plan_update", { nodeId: "u2", status: "doing" })).isError).toBeFalsy();
});

it("测底超时放不下完整单元，按实际用时放行结算", async () => {
  const a = await review("quick", 60);
  expect(a?.levels.solid.now.length).toBeGreaterThan(0);
  spend(54 * 60);
  expect(phases()).toContain("settle");
  expect((await call("next_probe")).output).toHaveProperty("收尾");
  expect((await setPhase("settle")).isError).toBeFalsy();
});

it.each([70, null])(
  "测底 %s 分先选有题且近月做错的点，尊重指定、跳过及路线顺序",
  async (minutes) => {
    const propose = setup("refresh", { minutes, depth: "deep" });
    const ids = points.slice(0, 4).reverse();
    for (const i of [0, 2, 3]) {
      bank(`miss${i}`, 3, ids[i]);
      d.sqlite
        .prepare(
          "INSERT INTO answer_events(id,question_id,at,result,context) VALUES (?, ?, ?, 'wrong','quick')",
        )
        .run(`e${i}`, `miss${i}`, now - (i === 2 ? 31 : 20) * DAY_MS);
    }
    await propose([...ids, ids[0], ids[1]].map((p, i) => unit(i, p)));
    start();
    for (const i of [1, 2, 3]) bank(`fit${i}`, 3, ids[i]);
    bank("easy", 2, ids[0]);
    bank("essay", 3, ids[0], "解答");
    bank("shown", 3, ids[0]);
    d.sqlite.exec(
      "INSERT INTO widgets(id,session_id,message_id,kind,status,payload,question_id,created_at) VALUES ('used','s','m','blank','expired','{}','shown',0)",
    );
    const add = d.sqlite.prepare("INSERT INTO question_points VALUES (?,?,'tested',?,'ai')");
    bank("outside", 3, ids[0]);
    add.run("outside", points[10] ?? "", 1);
    bank("triple", 3, ids[0]);
    add.run("triple", ids[1] ?? "", 1);
    add.run("triple", ids[2] ?? "", 2);
    expect((await call("next_probe")).output).toMatchObject({
      下一个点: { id: ids[3] },
      候选题: [{ id: "fit3", 题干: "题面fit3" }],
    });
    expect((await call("next_probe", { skip: [ids[3]] })).output).toMatchObject({
      下一个点: { id: ids[1] },
      候选题: [{ id: "fit1" }],
    });
    for (const args of [{ pointId: ids[0] }, { skip: ids.slice(1) }])
      expect((await call("next_probe", args)).output).toMatchObject({
        下一个点: { id: ids[0] },
        候选题: [],
        自编建议: expect.any(String),
      });
  },
);

it("直接复习不进入测底", async () => {
  await review("none", 60);
  expect(await diagnosisProgress(d, "s")).toBeUndefined();
  expect((await call("next_probe")).isError).toBe(true);
  expect((await call("set_phase", { phase: "diagnose" })).isError).toBe(true);
});
it("快速查漏下一题刚好放得下可选，多一秒就停，不能绕过预算直接出题", async () => {
  await review("quick", 60);
  expect((await diagnosisProgress(d, "s"))?.widget.state?.scope?.progress?.cap).toBe(3);
  expect((await ask(points[41] ?? "")).isError).toBe(true);
  spend(390);
  expect((await call("next_probe")).output).toHaveProperty("下一个点");
  d.sqlite.exec("UPDATE study_time SET seconds=391");
  expect((await call("next_probe")).output).toMatchObject({
    测底结束: expect.stringContaining("时间"),
    下一步: expect.stringMatching(/set_phase.*teach.*plan_update.*u0/),
  });
  expect((await ask(points[0] ?? "")).isError).toBe(true);
  expect((await call("set_phase", { phase: "teach", reason: "补讲" })).isError).toBeFalsy();
});
it("不限时快速查漏最多六题，全面只测最多四十题", async () => {
  await review("quick", null);
  expect((await diagnosisProgress(d, "s"))?.widget.state?.scope?.progress?.cap).toBe(6);
  d.close();
  await review("full", null, true);
  expect((await call("set_phase", { phase: "teach" })).isError).toBe(true);
  for (const p of points.slice(0, 40)) {
    expect((await ask(p)).terminal).toBe(true);
    await answer();
  }
  expect((await call("next_probe")).output).toMatchObject({ 收尾: "已到 40 题上限" });
  expect((await ask(points[40] ?? "")).isError).toBe(true);
  expect((await call("set_phase", { phase: "settle", reason: "测完" })).isError).toBeFalsy();
  const report = studySummary(d, "s");
  expect(report?.kind).toBe("probe");
  expect(report?.stats.untested).toEqual(points.slice(40, 42));
  expect(report?.stats.mastery?.known).toBe(40);
  expect((await call("set_phase", { phase: "teach" })).isError).toBe(true);
});

it.each(["refresh", "challenge", "practice", "explain"] as const)(
  "安排被拒提示字段与修法，原校验仍生效 %s",
  async (mode) => {
    const propose = setup(mode);
    const u: StudyUnitDraft = { ...unit(0), kind: "question", exercise: { type: "blank" } };
    await expect(propose([{ ...u, materials: ["题干全文"] }])).rejects.toThrow(/materials.*原话/);
    await expect(propose([{ ...u, pointIds: ["不存在"] }])).rejects.toThrow(/pointIds.*完整细点/);
    await expect(propose([{ ...u, leaves: [] }])).rejects.toThrow(/leaves.*省略/);
    await expect(propose([{ ...u, additions: { intro: "识别" } }])).rejects.toThrow(
      /additions.solid.*advanced/,
    );
    if (mode === "practice") await expect(propose([unit(0)])).rejects.toThrow(/kind.*question/);
    expect(readArrangement(d, "s")).toBeNull();
    expect((await propose([u])).terminal).toBe(true);
  },
);

it("目标难度明确时，拔高选题和直接出题都遵守单元目标", async () => {
  const propose = setup("challenge", { depth: "deep" });
  await propose([{ ...unit(0), exercise: { type: "blank", difficulty: 5 } }]);
  start();
  expect(offered()).toContain("next_question");
  bank("specified", 5);
  bank("default", 4);
  expect((await call("next_question", {})).output).toMatchObject({
    目标难度: 5,
    候选题: [{ id: "specified" }],
  });
  expect((await ask(method, { difficulty: 4 })).isError).toBe(true);
  expect((await ask(method, { difficulty: 5 })).output).toMatchObject({ 未发题: true });
  const adaptation = {
    originalId: "specified",
    change: "保留五级换元考法，更换条件以免套用刚才的结论",
  };
  expect((await ask(method, { ...adaptation, difficulty: 4 })).isError).toBe(true);
  expect((await ask(method, { ...adaptation, difficulty: 5 })).terminal).toBe(true);
  expect(last.payload).toMatchObject({ difficulty: 5, adaptation: { id: "specified" } });
});

it("限时专项只出本次的完整单元，复验占时，不从以后补题", async () => {
  const propose = setup("practice", { minutes: 30 }, "出十道定积分换元法的题");
  await propose([{ ...unit(0), kind: "question", exercise: { type: "blank", retest: "blank" } }]);
  const a = start();
  const keys = a.levels.solid.now;
  expect(keys.length).toBeGreaterThan(0);
  expect(keys.length).toBeLessThan(10);
  for (const [i, nodeId] of keys.entries()) {
    if (i) await call("plan_update", { nodeId, status: "doing" });
    expect((await ask(method, { stem: `题${i}` })).terminal).toBe(true);
    await answer();
    await call("plan_update", { nodeId, status: "done" });
  }
  expect((await ask(method)).isError).toBe(true);
  expect(practiceCounts(d, a).issued).toBe(keys.length);
  expect(readArrangement(d, "s")?.levels.solid.later).toHaveLength(10 - keys.length);
});

it("全面复习改时间保留已答题数和结论，不能借重排重复测", async () => {
  await review("full", null);
  const first = points[0] ?? "";
  expect((await ask(first)).terminal).toBe(true);
  await answer();
  const a = readArrangement(d, "s");
  if (!a) throw new Error("缺少复习安排");
  submitArrangement(d, "s", { version: a.version, minutes: 60 }, now + 2000);
  const scope = (await diagnosisProgress(d, "s"))?.widget.state?.scope;
  expect(scope?.progress).toMatchObject({ asked: 1, cap: 8 });
  expect(scope?.marks[first]).toBe("known");
  expect((await ask(first)).isError).toBe(true);
});

it("讲后练习只选当前单元，复验另换未做过的题面", async () => {
  const propose = setup("refresh", { probe: "none" });
  await propose([unit(0), unit(1, points[0])]);
  start();
  bank("a", 2);
  bank("b", 2);
  bank("outside", 2, points[0]);
  expect(offered()).toContain("next_question");
  expect((await call("next_question")).output).toMatchObject({
    候选题: [{ id: "a" }, { id: "b" }],
  });
  expect((await call("open_question", { id: "a" })).terminal).toBe(true);
  await answer();
  expect((await call("next_question", { retest: true })).output).toMatchObject({
    候选题: [{ id: "b" }],
  });
});

it.each(["空", "仅控件", "仅小步"])("%s 没有新增评估，不生成空表或补记作答", async (kind) => {
  const propose = setup("refresh", { probe: "none" });
  await propose([unit(0)]);
  start();
  if (kind !== "空") {
    await ask(method, { step: kind === "仅小步" });
    await answer();
  }
  expect(studySummary(d, "s")?.kind).toBe("summary");
  expect((await call("settle", { summary: "简报", items: [] })).isError).toBeFalsy();
  await call("settle", {
    summary: "不能重复",
    items: [{ point: method, kind: "practice", result: "熟练", n: 10, note: "重复" }],
  });
  expect(d.sqlite.prepare("SELECT count(*) n FROM widgets WHERE kind='settle'").get()?.n).toBe(0);
  expect(d.sqlite.prepare("SELECT count(*) n FROM answer_events").get()?.n).toBe(
    kind === "仅控件" ? 1 : 0,
  );
});

it("专项的自编题无分值也按对错算正确率，重复错误和待复验取实际记录", async () => {
  const propose = setup("practice", { minutes: null });
  await propose(
    Array.from({ length: 3 }, (_, i) => ({
      ...unit(i),
      kind: "question" as const,
      exercise: { type: "choice" as const },
    })),
  );
  const a = start();
  const ids: string[] = [];
  for (const [i, key] of a.levels.solid.now.entries()) {
    if (i) await call("plan_update", { nodeId: key, status: "doing" });
    expect(
      (
        await ask(method, {
          type: "单选",
          stem: `合成第${i}题`,
          options: [
            { key: "A", text: "一" },
            { key: "B", text: "二" },
          ],
          answer: "A",
        })
      ).terminal,
    ).toBe(true);
    ids.push(last.id);
    await answerWidget(d, last.id, { choice: [i === 0 ? "A" : "B"] }, now + i);
    if (i === 1)
      expect(studySummary(d, "s")?.stats).toMatchObject({
        correct: 1,
        denominator: 2,
        accuracy: 0.5,
        unjudgedNos: [],
      });
    if (i)
      await call("log_mistake", {
        widgetId: last.id,
        errorType: "计算失误",
        diagnosis: "换元漏负号",
      });
    await call("plan_update", { nodeId: key, status: "done" });
  }
  d.sqlite.exec(
    "INSERT INTO study_time(id,session_id,phase,seconds,started_at,ended_at) VALUES ('t','s','practice',83,0,83000)",
  );
  expect(studySummary(d, "s")?.stats).toMatchObject({
    issued: 3,
    answered: 3,
    unjudgedNos: [],
    denominator: 3,
    accuracy: 1 / 3,
    seconds: 83,
    pendingRetests: ids.slice(1),
    frequent: ["换元漏负号"],
  });
});

it.each(["hinted", "careless"] as const)(
  "未判的填空作答没有事件，只有它列为未确定，判为 %s 后进入分母",
  async (result) => {
    const propose = setup("practice", { minutes: null });
    await propose(
      [0, 1].map((i) => ({
        ...unit(i),
        kind: "question" as const,
        exercise: { type: "blank" as const },
      })),
    );
    const a = start();
    await ask(method);
    await answer();
    await call("plan_update", { nodeId: a.levels.solid.now[0], status: "done" });
    await call("plan_update", { nodeId: a.levels.solid.now[1], status: "doing" });
    await ask(method, { stem: "合成题二" });
    await answerWidget(d, last.id, { text: "2" }, now + 2);
    expect(studySummary(d, "s")?.stats).toMatchObject({
      issued: 2,
      answered: 2,
      correct: 1,
      denominator: 1,
      accuracy: 1,
      unjudgedNos: ["2"],
    });
    await gradeWidget(d, last.id, { result, feedback: "核对计算" }, now + 3);
    expect(studySummary(d, "s")?.stats).toMatchObject({
      correct: 1,
      denominator: 2,
      accuracy: 0.5,
      unjudgedNos: [],
    });
  },
);

it("复习查漏跨天保留已测题，不重新测底", async () => {
  const a = await review("quick", 60);
  if (!a) throw new Error();
  await ask(points[0] ?? "");
  await answer();
  const next = studyContinuation(d, "s");
  if (!next) throw new Error();
  const result = submitArrangement(d, "s", { version: a.version, resume: next }, now + 86400000);
  expect(result.arrangement).toMatchObject({
    mode: "refresh",
    probe: "none",
    selected: a.selected,
  });
  expect(result.arrangement.levels[a.selected].probe.count).toBe(0);
  expect(d.sqlite.prepare("SELECT phase FROM sessions").get()?.phase).toBe("teach");
  expect((await call("next_probe")).isError).toBe(true);
  expect(studySummary(d, "s")?.stats.mastery?.known).toBe(1);
});

async function mastered(probeOnly: boolean, mixed = false) {
  const propose = setup("refresh", { minutes: 30, probe: "full" });
  const ids = points.slice(0, 2);
  for (const [i, id] of ids.entries()) {
    if (mixed && i) break;
    bank(`known${i}`, 3, id);
    d.sqlite
      .prepare(
        "INSERT INTO answer_events(id,question_id,at,result,context,point_ids,difficulty,answer_text) VALUES (?,?,?,'correct','quick',?,3,'1')",
      )
      .run(`prior${i}`, `known${i}`, now - 1000, JSON.stringify([id]));
  }
  await propose(ids.map((id, i) => unit(i, id)));
  const draft = readArrangement(d, "s");
  expect(draft?.source.map((u) => u.tier)).toEqual(["known", mixed ? "none" : "known"]);
  expect(draft?.levels.solid.probe.count).toBe(mixed ? 1 : 2);
  const a = submitArrangement(d, "s", { version: 1, probeOnly }, now).arrangement;
  expect(a.levels.solid.probe.count).toBe(mixed ? 1 : 2);
  expect(d.sqlite.prepare("SELECT result FROM answer_events WHERE id='prior0'").get()?.result).toBe(
    "correct",
  );
  return ids;
}

it.each([true, false])("已会范围明确全面重测，按安排出题，恢复不重出，纯测 %s", async (only) => {
  const remaining = new Set(await mastered(only));
  for (let i = 0; i < 2; i++) {
    const result = await call("next_probe");
    expect(result.output).toHaveProperty("下一个点");
    const point = (result.output as { 下一个点: { id: string } }).下一个点.id;
    expect(remaining.delete(point)).toBe(true);
    expect((await ask(point)).terminal).toBe(true);
    const pending = last.id;
    expect((await diagnosisProgress(d, "s"))?.attempts.at(-1)).toMatchObject({
      id: pending,
      status: "open",
    });
    expect(await call("next_probe")).toMatchObject({
      isError: true,
      output: expect.stringContaining("等作答"),
    });
    expect((await ask(point)).isError).toBe(true);
    expect(last.id).toBe(pending);
    await answer();
  }
  expect((await call("next_probe")).output).toHaveProperty(only ? "收尾" : "测底结束");
  expect(
    (await call("set_phase", { phase: only ? "settle" : "teach", reason: "已测完" })).isError,
  ).toBeFalsy();
  if (only) expect(studySummary(d, "s")?.stats.mastery?.known).toBe(2);
  else {
    expect((await call("plan_update", { nodeId: "u0", status: "doing" })).isError).toBeFalsy();
    const question = await ask(points[0] ?? "", { stem: "讲解后复验" });
    expect(question.terminal, JSON.stringify(question.output)).toBe(true);
  }
});
it("混合范围全面摸底只测未掌握的点", async () => {
  const ids = await mastered(true, true);
  expect((await call("next_probe")).output).toMatchObject({ 下一个点: { id: ids[1] } });
  expect((await ask(ids[0] ?? "")).isError).toBe(true);
  expect((await ask(ids[1] ?? "")).terminal).toBe(true);
  await answer();
  expect((await call("next_probe")).output).toHaveProperty("收尾");
});

it("重测只收单点，本次答错依现有证据记弱，改时长后只测剩下的点", async () => {
  const ids = await mastered(true);
  const first = ids[0] ?? "";
  expect((await ask(first, { pointIds: ids })).isError).toBe(true);
  expect((await ask(first)).terminal).toBe(true);
  await answerWidget(d, last.id, { unknown: true }, now + 1);
  expect((await diagnosisProgress(d, "s"))?.widget.state?.scope?.marks[first]).toBe("weak");
  const after = submitArrangement(d, "s", { version: 2, minutes: 60 }, now + 2);
  expect(after.arrangement.levels.solid.probe.count).toBe(1);
  expect((await call("next_probe")).output).toMatchObject({ 下一个点: { id: ids[1] } });
  expect((await ask(ids[1] ?? "")).terminal).toBe(true);
  await answer();
  expect((await call("set_phase", { phase: "settle", reason: "已测完" })).isError).toBeFalsy();
  expect(studySummary(d, "s")?.stats.mastery).toEqual({ known: 1, weak: 1 });
  expect(d.sqlite.prepare("SELECT result FROM answer_events WHERE id='prior0'").get()?.result).toBe(
    "correct",
  );
});

it.each(["wrong", "hinted", "careless", "partial", "unknown", "explain", "draw"] as const)(
  "上一题 %s 不越过它按更早的正确题拦小步",
  async (result) => {
    await review("none", 60);
    expect((await ask(method, { stem: "求 5 减 4 的差" })).terminal).toBe(true);
    await answer();
    expect((await ask(method, { step: true, stem: "求 6 加 3 的和" })).terminal).toBe(true);
    if (result === "unknown") await answerWidget(d, last.id, { unknown: true }, now + 2);
    else if (result === "explain" || result === "draw")
      await answerWidget(d, last.id, { stepAction: result }, now + 2);
    else {
      await answerWidget(d, last.id, { text: "8" }, now + 2);
      await gradeWidget(d, last.id, { result, feedback: "核对计算" }, now + 3);
    }
    expect(await ask(method, { step: true, stem: "求 7 减 6 的差" })).toMatchObject({
      terminal: true,
    });
  },
);

it("漏判时不出新题，也不结束单元，反馈点名控件并附题面和作答", async () => {
  await intro();
  expect((await ask(method, { step: true, stem: "求 6 加 3 的和" })).terminal).toBe(true);
  await answerWidget(d, last.id, { text: "九" }, now + 1);
  const { id } = last;
  for (const run of [
    () => ask(method, { stem: "求 7 减 6 的差" }),
    () => call("next_question", { pointId: method }),
  ]) {
    const denied = await run();
    expect(denied.isError).toBe(true);
    for (const part of ["grade_answer", id, "求 6 加 3 的和", "九"])
      expect(denied.output).toContain(part);
  }
  await expect(call("plan_update", { nodeId: "u0", status: "done" })).rejects.toThrow(id);
  await expect(call("plan_update", { nodeId: "u1", status: "done" })).rejects.toThrow(
    "当前单元是 u0",
  );
  await gradeWidget(d, id, { result: "correct", feedback: "对" }, now + 2);
  expect((await call("plan_update", { nodeId: "u0", status: "done" })).isError).toBeFalsy();
});

it("只比较近期正确题，正式题和复验照常，拦下不写题卡也不写题目", async () => {
  await review("none", 60);
  for (const extra of [{}, { retest: true }, { step: true, retest: true }]) {
    expect(await ask(method, { stem: "求 5 减 4 的差", ...extra })).toMatchObject({
      terminal: true,
    });
    const { widget } = await answer();
    if (widget.state?.pending)
      await gradeWidget(d, last.id, { result: "correct", feedback: "差值正确" }, now + 1);
  }
  expect((await ask(method, { stem: "求 8 除以 8 的商" })).terminal).toBe(true);
  await answer();
  const counts = () =>
    d.sqlite.prepare("SELECT (SELECT count(*) FROM questions) q, count(*) w FROM widgets").get();
  const before = counts();
  const repeated = { step: true, stem: "求 7 减 6 的差" };
  expect(await ask(method, repeated)).toMatchObject({
    isError: true,
    output: expect.stringContaining("直接出正式题"),
  });
  expect(counts()).toEqual(before);
  expect((await ask(method, repeated)).terminal).toBe(true);
});

it("超出最近五张不拦", async () => {
  await review("none", 60);
  for (let i = 0; i < 6; i++) {
    expect((await ask(method, { stem: i ? "求 8 除以 8 的商" : "求 5 减 4 的差" })).terminal).toBe(
      true,
    );
    await answer();
  }
  expect((await ask(method, { step: true, stem: "求 7 减 6 的差" })).terminal).toBe(true);
});

it("只剩三分钟时先筛掉超时的题，再选点，给出的选择题可以直接打开", async () => {
  const drill = DIAGNOSTIC_DRILLS.find(
    (x) => x.patternId === GAP_PATTERN && points.includes(x.pointId),
  );
  if (!drill) throw new Error("缺数学单步题");
  const p = points.find((id) => id !== drill.pointId) ?? "";
  const propose = setup("refresh", { minutes: 60 });
  await propose([unit(0, drill.pointId), unit(1, p), unit(2, method)]);
  start();
  bank("essay", 2, drill.pointId, "解答");
  bank("blank", 2, drill.pointId);
  bank("choice", 3, p, "单选");
  bank("hard", 4, p, "单选");
  d.sqlite.exec(
    `UPDATE questions SET options='[{"key":"A","text":"1"},{"key":"B","text":"2"}]' WHERE type='单选'`,
  );
  spend(360);
  expect((await call("next_probe")).output).toMatchObject({
    下一个点: { id: p },
    候选题: [{ id: "choice" }],
  });
  expect((await call("next_probe", { pointId: drill.pointId })).output).not.toHaveProperty(
    "单步诊断",
  );
  for (const id of ["essay", "blank", "hard"])
    expect((await call("open_question", { id })).isError).toBe(true);
  expect((await ask(p, { type: "解答" })).isError).toBe(true);
  expect((await call("open_probe", { drillId: drill.id, stage: "probe" })).isError).toBe(true);
  expect((await call("open_question", { id: "choice" })).terminal).toBe(true);
});

it("测底改短时保留已答题，能再测一题就继续，装不下则转入讲解", async () => {
  const a = await review("quick", 60);
  if (!a) throw new Error();
  const before = submitArrangement(
    d,
    "s",
    { version: a.version, minutes: 40 },
    now + 1,
  ).arrangement;
  expect(before.levels.solid.probe.count).toBe(2);
  expect((await ask(points[0] ?? "")).terminal).toBe(true);
  await answer();
  spend(165);
  const next = submitArrangement(
    d,
    "s",
    { version: before.version, minutes: 40 },
    now + 2,
  ).arrangement;
  expect(next.levels.solid.probe.count).toBe(1);
  expect((await call("next_probe")).output).toMatchObject({ 进度: { asked: 1, cap: 2 } });
  const result = submitArrangement(d, "s", { version: next.version, minutes: 30 }, now + 3);
  expect(result.continueTurn).toBe(true);
  const short = result.arrangement;
  expect(short.levels.solid.probe.count).toBe(0);
  expect(d.sqlite.prepare("SELECT phase FROM sessions WHERE id='s'").get()?.phase).toBe("teach");
  expect(studySummary(d, "s")?.stats.mastery?.known).toBe(1);
  expect((await call("plan_update", { nodeId: "u0", status: "doing" })).isError).toBeFalsy();
});

// 按整课验收 R1–R6 驱动真实工具和题卡。测底、讲练都只开合成题库里的题。
it.each(["R1", "R2", "R3", "R4", "R5", "R6"])("%s 矩阵复习从安排到结算", async (r) => {
  const { ids, weak, change } = await matrixReview();
  const only = r === "R3";
  const ending = r === "R5";
  const limited = r === "R4" || ending;
  const minutes = r === "R2" || only ? 30 : limited ? 60 : r === "R6" ? null : undefined;
  for (const [i, id] of ids.entries()) {
    if (i === 1) continue;
    for (const difficulty of [1, 2, 3, 4, 5]) bank(`q${i}-${difficulty}`, difficulty, id);
  }
  const a = submitArrangement(
    d,
    "s",
    {
      ...change,
      ...(minutes !== undefined ? { minutes } : {}),
      ...(only ? ({ probe: "full", probeOnly: true } as const) : {}),
    },
    now,
  ).arrangement;
  const level = a.levels.deep;
  const phase = () => d.sqlite.prepare("SELECT phase FROM sessions WHERE id='s'").get()?.phase;
  const opened = new Set<string>();
  let seconds = 0;
  async function solve(tool: "next_probe" | "next_question", correct: boolean, cost: number) {
    const result = await call(tool);
    const offer = result.output as { 下一个点?: { id: string }; 候选题: { id: string }[] };
    if (!opened.size && r === "R1") expect(offer.下一个点?.id).toBe(weak);
    const id = offer.候选题[0]?.id;
    if (!id || opened.has(id)) throw new Error("没有可用的题库新题");
    opened.add(id);
    expect((await call("open_question", { id })).terminal).toBe(true);
    expect(last.status).toBe("open");
    d.sqlite
      .prepare(
        "INSERT INTO study_time(id,session_id,phase,seconds,started_at,ended_at) VALUES (?,'s',?,?,?,?)",
      )
      .run(id, String(phase()), cost, seconds * 1000, (seconds + cost) * 1000);
    seconds += cost;
    await answerWidget(
      d,
      last.id,
      correct ? { text: "1" } : { unknown: true },
      now + seconds * 1000,
    );
  }
  if (r === "R2") {
    expect(level.probe.count).toBe(0);
    expect(phase()).toBe("teach");
  } else {
    expect(phase()).toBe("diagnose");
    expect(level.probe.count).toBe(only ? 4 : 3);
    const n = limited ? 1 : only ? 4 : r === "R6" ? 2 : 3;
    for (let i = 0; i < n; i++)
      await solve(
        "next_probe",
        only ? i < 2 : r === "R6" && i === 0,
        only ? 120 : r === "R6" ? 210 : 165,
      );
    if (limited) say(ending ? "今天先到这里" : "不用再测了");
    expect((await call("next_probe")).output).toHaveProperty(only || ending ? "收尾" : "测底结束");
    if (!only && !ending) {
      expect((await call("settle", { summary: "测完", items: [] })).isError).toBe(true);
      expect((await setPhase("teach")).isError).toBeFalsy();
    }
  }
  const current = () => readArrangement(d, "s");
  if (!only && !ending) {
    for (const unit of a.units) {
      if (!current()?.levels.deep.now.length) break;
      if (!current()?.active)
        expect(
          (await call("plan_update", { nodeId: unit.id, status: "doing" })).isError,
        ).toBeFalsy();
      expect(current()?.active).toBe(unit.id);
      await solve("next_question", true, 480);
      expect((await call("plan_update", { nodeId: unit.id, status: "done" })).isError).toBeFalsy();
    }
    expect(current()?.levels.deep.now).toEqual([]);
    expect(current()?.done).toEqual(a.units.slice(0, r === "R2" ? 3 : 6).map((u) => u.id));
  } else expect(current()?.done).toEqual([]);
  expect((await call("settle", { summary: "结束", items: [] })).isError).toBeFalsy();
  expect(phase()).toBe("settle");
  const report = studySummary(d, "s");
  expect(report?.stats).toMatchObject({ seconds, issued: opened.size, answered: opened.size });
  if (only) {
    expect(report).toMatchObject({
      kind: "probe",
      stats: { correct: 2, mastery: { known: 2, weak: 2 } },
    });
    expect(report?.stats.untested).toHaveLength(7);
  }
  if (ending) expect(studyContinuation(d, "s")?.unitId).toBe("u0");
});

it.each([true, false])("改短时间按答题后的实际难度判断下一题，首题答对 %s", async (correct) => {
  const a = await review("quick", 60);
  if (!a) throw new Error();
  expect((await ask(points[0] ?? "")).terminal).toBe(true);
  await answerWidget(d, last.id, correct ? { text: "1" } : { unknown: true }, now + 1);
  // 答对升到难度 3，剩 2.75 分钟不够。不会降到 1，剩 2.25 分钟还能选题。
  spend(correct ? 105 : 135);
  const next = submitArrangement(d, "s", { version: a.version, minutes: 30 }, now + 2).arrangement;
  expect(next.levels.solid.probe.count).toBe(correct ? 0 : 1);
  expect(d.sqlite.prepare("SELECT phase FROM sessions WHERE id='s'").get()?.phase).toBe(
    correct ? "teach" : "diagnose",
  );
  if (!correct) {
    expect((await call("next_probe")).output).toMatchObject({
      自编建议: expect.stringContaining("选择题，难度 1。"),
    });
    expect(
      (
        await ask(points[1] ?? "", {
          type: "单选",
          difficulty: 1,
          options: [
            { key: "A", text: "1" },
            { key: "B", text: "2" },
          ],
          answer: "A",
        })
      ).terminal,
    ).toBe(true);
  }
});

it("改短时已发的末题仍按测底判分，判完直接提示开讲", async () => {
  const a = await review("quick", 60);
  if (!a) throw new Error();
  expect((await ask(points[0] ?? "")).terminal).toBe(true);
  spend(165);
  const changed = submitArrangement(d, "s", { version: a.version, minutes: 30 }, now + 2);
  expect(changed.continueTurn).toBe(false);
  expect(diagnosisProgress(d, "s")?.attempts[0]?.status).toBe("open");
  await answerWidget(d, last.id, { unknown: true }, now + 3);
  expect((await call("next_probe")).output).toMatchObject({
    测底结束: expect.any(String),
    下一步: expect.stringContaining("teach"),
  });
  expect((await setPhase("teach")).isError).toBeFalsy();
  expect(studySummary(d, "s")?.stats.mastery?.weak).toBe(1);
});

it("升到难度 5 后只装得下单步题，重排和开题都保留这道填空", async () => {
  const drill = DIAGNOSTIC_DRILLS.find(
    (x) => x.patternId === GAP_PATTERN && points.includes(x.pointId),
  );
  if (!drill) throw new Error();
  const propose = setup("refresh", { depth: "advanced", minutes: 120 });
  await propose([unit(0, method), unit(1, drill.pointId), unit(2, points[0])]);
  const a = start();
  expect((await ask(method, { difficulty: 4 })).terminal).toBe(true);
  await answer();
  spend(315);
  const next = submitArrangement(d, "s", { version: a.version, minutes: 60 }, now + 2).arrangement;
  expect(next.levels.advanced.probe).toMatchObject({ count: 1, minutes: 3.75 });
  const offer = (await call("next_probe")).output;
  expect(offer).toMatchObject({
    下一个点: { id: drill.pointId },
    单步诊断: expect.arrayContaining([expect.objectContaining({ drillId: drill.id })]),
  });
  expect(offer).not.toHaveProperty("自编建议");
  expect((await call("open_probe", { drillId: drill.id, stage: "probe" })).terminal).toBe(true);
});

it("测底中按新目标重排，预算用尽就能开讲，不停在没有路线的 diagnose", async () => {
  const a = await review("quick", 60);
  if (!a) throw new Error();
  expect((await ask(points[0] ?? "")).terminal).toBe(true);
  await answer();
  spend(165);
  const next = reflowArrangement(d, "s", a, now + 2, 30);
  expect(next.levels.solid.probe.count).toBe(0);
  expect(d.sqlite.prepare("SELECT phase FROM sessions WHERE id='s'").get()?.phase).toBe("teach");
  expect((await call("plan_update", { nodeId: "u0", status: "doing" })).isError).toBeFalsy();
  expect(studySummary(d, "s")?.stats.mastery?.known).toBe(1);
});
