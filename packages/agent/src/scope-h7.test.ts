import { type AnswerResult, exactPoints, type StudySetup } from "@vesper/core";
import { migrate, openDatabase } from "@vesper/db";
import { afterEach, beforeEach, expect, it } from "vitest";
import { diagnosisProgress, diagnosticCap, retestScopePoint } from "./scope.ts";
import { DAY_MS, pointPriors } from "./scope-evidence.ts";
import { buildTools } from "./tools.ts";
import type { SessionEvent, ToolContext, WidgetView } from "./types.ts";
import { answerWidget, correctWidget } from "./widgets.ts";

const id = (name: string) => exactPoints("数学", [name])[0]?.id ?? "";
const odd = id("奇偶性");
const periodic = id("周期性");
const monotone = id("单调性");
const proof = id("中值等式与不等式的证明");
const TODAY = Date.UTC(2026, 11, 1);
let ctx: ToolContext;
let clock: number;
let events: SessionEvent[];
let eventNumber: number;
const tools = new Map(buildTools().map((t) => [t.name, t]));

beforeEach(() => {
  const database = openDatabase(":memory:");
  migrate(database.sqlite);
  clock = TODAY;
  events = [];
  eventNumber = 0;
  ctx = {
    database,
    sessionId: "s",
    messageId: "m",
    now: () => clock++,
    emit: (event) => events.push(event),
  };
  database.sqlite.exec(`
    INSERT INTO sessions(id,title,subject,phase,updated_at) VALUES ('s','测试','数学','diagnose',0);
    INSERT INTO messages(id,session_id,seq,role,parts) VALUES ('m','s',1,'assistant','[]');
  `);
});
afterEach(() => ctx.database.close());

function question(
  key: string,
  points: string[],
  {
    type = "单选",
    level = 3,
    source = "习题",
    missing = false,
    year = 2025,
  }: { type?: string; level?: number; source?: string; missing?: boolean; year?: number } = {},
) {
  const { sqlite } = ctx.database;
  const options = [
    { key: "A", text: "选项一" },
    { key: "B", text: "选项二" },
  ];
  sqlite
    .prepare(`INSERT INTO questions(id,subject,source,year,type,stem,options,answer,figure_missing)
                   VALUES (?,'数学',?,?,?,?,?,?,?)`)
    .run(key, source, year, type, "合成样题", JSON.stringify(options), "A", Number(missing));
  const addPoint = sqlite.prepare("INSERT INTO question_points VALUES (?,?,'tested',?,'ai')");
  for (const [i, point] of points.entries()) addPoint.run(key, point, i);
  sqlite
    .prepare(
      "INSERT INTO question_difficulty(question_id,level,standard,by,at) VALUES (?,?,1,'ai',?)",
    )
    .run(key, level, TODAY);
}

function attempt(
  questionId: string,
  result: AnswerResult,
  days: number,
  session: string | null = null,
  after = 0,
) {
  const eventId = `ev${++eventNumber}`;
  ctx.database.sqlite
    .prepare(`INSERT INTO answer_events(id,question_id,at,result,context,session_id)
    VALUES (?,?,?,?,'quick',?)`)
    .run(eventId, questionId, TODAY - days * DAY_MS + after, result, session);
  return eventId;
}

function phase(value: string, settings?: StudySetup) {
  ctx.database.sqlite
    .prepare("UPDATE sessions SET phase=?, setup=? WHERE id='s'")
    .run(value, JSON.stringify(settings ?? null));
}

const call = async (name: string, args: Record<string, unknown> = {}) => {
  const tool = tools.get(name);
  if (!tool) throw new Error(name);
  return tool.run(ctx, args);
};

function lastWidget() {
  const event = events.findLast((e) => e.type === "widget" && !e.update);
  if (event?.type !== "widget") throw new Error("没有控件");
  return event.widget;
}

async function show(points: string[], retest?: string[]) {
  const r = await call("show_scope", {
    title: "单题",
    points: points.map((id) => ({ id })),
    retest,
  });
  expect(r.isError).toBeFalsy();
  return lastWidget();
}

async function open(key: string) {
  const r = await call("open_question", { id: key });
  expect(r.terminal).toBe(true);
  return lastWidget();
}

const confirm = (w: WidgetView) =>
  answerWidget(ctx.database, w.id, { choice: ["就测这些"] }, clock++);
const submit = (w: WidgetView, choice: string) =>
  answerWidget(ctx.database, w.id, { choice: [choice] }, clock++);

const state = async () => (await diagnosisProgress(ctx.database, "s"))?.widget.state?.scope;
const prior = (pointId: string, depth?: StudySetup["depth"]) =>
  pointPriors(ctx.database, [pointId], TODAY, depth)[pointId];

it("单点填空、解答用 30 天，单点选择用 14 天，边界按毫秒计算", () => {
  question("short", [odd], { type: "填空" });
  question("long", [periodic], { type: "解答" });
  question("choice", [monotone]);
  attempt("short", "correct", 30);
  attempt("long", "correct", 30, null, -1);
  attempt("choice", "correct", 14);
  expect(prior(odd)).toMatchObject({ tier: "known", why: "30 天前做对" });
  expect(prior(periodic)?.tier).toBe("likely");
  expect(prior(monotone)?.tier).toBe("known");
  ctx.database.sqlite.exec("UPDATE answer_events SET at=at-1 WHERE question_id='choice'");
  expect(prior(monotone)?.tier).toBe("likely");
});

it("两道不同题、深度、之后改错、单点不会、粗心和多点错题各有边界", () => {
  question("one", [odd, periodic], { level: 3 });
  question("two", [odd, periodic], { level: 4 });
  question("miss", [odd]);
  question("careless", [monotone]);
  attempt("one", "correct", 29);
  attempt("one", "correct", 28);
  expect(prior(odd)?.tier).toBe("likely");
  attempt("two", "correct", 27);
  expect(prior(odd, "deep")).toMatchObject({
    tier: "known",
    supporting: [
      { eventId: "ev3", result: "correct" },
      { eventId: "ev2", result: "correct" },
    ],
  });
  expect(prior(odd, "advanced")?.tier).toBe("likely");
  attempt("one", "wrong", 3);
  expect(prior(periodic)?.tier).toBe("known");
  attempt("careless", "careless", 3);
  expect(prior(monotone)?.tier).toBe("none");
  const miss = attempt("miss", "wrong", 14);
  expect(prior(odd)).toMatchObject({ tier: "weak", eventId: miss });
  ctx.database.sqlite.prepare("UPDATE answer_events SET at=at-1 WHERE id=?").run(miss);
  expect(prior(odd)?.tier).toBe("none");
  attempt("miss", "correct", 2);
  expect(prior(odd)?.tier).toBe("known");
});

it("会与不会的跨专题导图依据受时效和实际改判约束", () => {
  question("multi", [odd, periodic]);
  const good = attempt("multi", "correct", 30, "s");
  const bad = attempt("multi", "wrong", 14, "s");
  const marks = {
    marks: { [odd]: "inferred", [periodic]: "weak" },
    reasons: {
      [odd]: { text: "有步骤证据", eventId: good, result: "correct" },
      [periodic]: { text: "错在定义", eventId: bad, result: "wrong" },
    },
  };
  ctx.database.sqlite
    .prepare(`INSERT INTO widgets(id,session_id,message_id,kind,payload,state,status,created_at)
    VALUES ('old','s','m','scope',?,?,'answered',?)`)
    .run(
      JSON.stringify({ title: "另一专题", scope: [{ points: [{ id: odd }, { id: periodic }] }] }),
      JSON.stringify({ scope: marks }),
      TODAY - 31 * DAY_MS,
    );
  expect(prior(odd)?.tier).toBe("known");
  expect(prior(periodic)?.tier).toBe("weak");
  ctx.database.sqlite.exec("UPDATE answer_events SET at=at-1");
  expect(prior(odd)?.tier).toBe("likely");
  expect(prior(periodic)?.tier).toBe("none");
  ctx.database.sqlite.prepare("UPDATE answer_events SET result='partial' WHERE id=?").run(good);
  expect(prior(odd)?.tier).toBe("none");
});

it("带入点可重测及撤销，确认保留选择；单点不会与改判自动更新，模型可标蒙对", async () => {
  question("prior", [odd], { type: "填空", level: 2 });
  question("fresh", [odd]);
  question("fresh-b", [periodic]);
  attempt("prior", "correct", 3);
  expect(prior(odd, "deep")?.tier).toBe("likely");
  const widget = await show([odd, periodic], [odd, periodic]);
  expect((await state())?.retest).toEqual([odd]);
  expect((await state())?.marks).toEqual({});
  expect((await retestScopePoint(ctx.database, widget.id, odd, false)).state?.scope?.marks).toEqual(
    { [odd]: "known" },
  );
  await expect(retestScopePoint(ctx.database, widget.id, periodic, true)).rejects.toThrow("带入");
  await retestScopePoint(ctx.database, widget.id, odd, true);
  await confirm(widget);
  expect((await state())?.retest).toEqual([odd]);
  const q = await open("fresh");
  await answerWidget(ctx.database, q.id, { unknown: true }, clock++);
  expect((await state())?.marks).toEqual({ [odd]: "weak" });
  expect((await state())?.reasons?.[odd]?.text).toBe("这题选了不会");
  await correctWidget(ctx.database, q.id, "correct");
  expect((await state())?.marks).toEqual({ [odd]: "known" });
  const other = await open("fresh-b");
  await submit(other, "A");
  expect((await state())?.marks).toEqual({ [odd]: "known", [periodic]: "known" });
  expect(
    (
      await call("scope_mark", {
        marks: [{ id: periodic, mark: "uncertain", reason: "草稿与正确选项对不上" }],
      })
    ).isError,
  ).toBeFalsy();
  expect((await state())?.marks).toEqual({ [odd]: "known", [periodic]: "uncertain" });
  expect(pointPriors(ctx.database, [periodic], clock)[periodic]?.tier).toBe("none");
  await correctWidget(ctx.database, other.id, "partial");
  expect((await state())?.marks).toEqual({ [odd]: "known", [periodic]: "partial" });
  const raw = ctx.database.sqlite.prepare("SELECT state FROM widgets WHERE id=?").get(widget.id);
  expect(JSON.parse(String(raw?.state)).scope).not.toHaveProperty("progress");
  expect(JSON.parse(String(raw?.state)).scope).not.toHaveProperty("auto");
});

it("选题按待测点优先级，排除近期做过、已出、缺图和已会的搭配题，最多三道", async () => {
  question("stale-miss", [periodic], { missing: true });
  question("likely", [monotone]);
  attempt("stale-miss", "wrong", 16);
  attempt("likely", "correct", 16);
  question("real-fit", [periodic], { source: "真题", level: 2 });
  question("real-outside", [periodic], { source: "真题", level: 5 });
  question("exercise-fit", [periodic], { level: 2 });
  question("real-double", [periodic, odd], { source: "真题", level: 2 });
  question("recent", [periodic], { source: "真题" });
  question("missing", [periodic], { source: "真题", missing: true });
  question("shown", [periodic], { source: "真题" });
  question("essay", [periodic], { source: "真题", type: "解答" });
  question("triple", [periodic, monotone, odd], { source: "真题" });
  question("companion", [odd], { type: "填空" });
  attempt("recent", "partial", 29);
  attempt("companion", "correct", 1);
  const asked = await open("shown");
  const widget = await show([monotone, periodic, odd]);
  expect((await call("next_probe")).isError).toBe(true);
  await confirm(widget);
  expect((await call("next_probe")).output).toMatchObject({
    下一个点: { id: periodic },
    候选题: [{ id: "real-fit" }, { id: "real-outside" }, { id: "exercise-fit" }],
  });
  expect((await state())?.progress?.asked).toBe(0);
  expect(asked.questionId).toBe("shown");
  expect((await call("next_probe", { pointId: odd })).isError).toBe(true);
  expect((await call("next_probe", { skip: [periodic] })).output).toMatchObject({
    下一个点: { id: monotone },
  });
  phase("practice");
  expect((await call("next_probe")).isError).toBe(true);
});

it("答对把难度升一档、答错降一档，拔高过程题例外只给解答", async () => {
  phase("diagnose", { depth: "intro" });
  question("a", [odd]);
  question("b", [periodic]);
  question("low", [monotone], { level: 1 });
  question("high", [monotone], { level: 3 });
  question("essay", [proof], { type: "解答", level: 4 });
  await confirm(await show([odd, periodic, monotone, proof]));
  const probe = (pointId: string) => call("next_probe", { pointId });
  expect((await probe(monotone)).output).toMatchObject({ 候选题: [{ id: "low" }, { id: "high" }] });
  await submit(await open("a"), "A");
  expect((await probe(monotone)).output).toMatchObject({ 候选题: [{ id: "high" }, { id: "low" }] });
  await submit(await open("b"), "B");
  expect((await probe(monotone)).output).toMatchObject({ 候选题: [{ id: "low" }, { id: "high" }] });
  expect((await probe(proof)).output).toMatchObject({ 候选题: [], 自编建议: expect.any(String) });
  phase("diagnose", { depth: "advanced" });
  expect((await probe(proof)).output).toMatchObject({ 候选题: [{ id: "essay" }] });
});

it("多点错题只补一道单点题，余项记这次没测；多点对题改判后撤回", async () => {
  question("pair", [odd, periodic]);
  question("odd", [odd]);
  await confirm(await show([odd, periodic, monotone]));
  const first = await open("pair");
  await submit(first, "A");
  expect((await state())?.marks).toEqual({ [odd]: "known", [periodic]: "known" });
  await correctWidget(ctx.database, first.id, "wrong");
  expect((await state())?.marks).toEqual({});
  expect(
    (
      await call("scope_mark", {
        marks: [{ id: odd, mark: "weak", reason: "无法定位" }],
      })
    ).isError,
  ).toBe(true);
  expect((await call("next_probe", { pointId: odd })).output).toMatchObject({
    候选题: [{ id: "odd" }],
  });
  expect((await call("next_probe", { pointId: monotone })).isError).toBe(true);
  await submit(await open("odd"), "B");
  expect((await state())?.marks).toEqual({ [odd]: "weak", [periodic]: "skip" });
  expect((await call("next_probe")).output).toMatchObject({ 下一个点: { id: monotone } });
});

it("多点错题有实际步骤可标不会，多点题的步骤不能编造", async () => {
  question("pair", [odd, periodic]);
  await confirm(await show([odd, periodic]));
  const w = await open("pair");
  const { widget } = await answerWidget(
    ctx.database,
    w.id,
    { choice: ["B"], text: "我只检查了定义域" },
    clock++,
  );
  const mark = (quote: string) =>
    call("scope_mark", {
      marks: [{ id: odd, mark: "weak", eventId: widget.eventId, reason: "卡在函数值关系", quote }],
    });
  expect((await mark("我比较了函数值")).isError).toBe(true);
  expect((await mark("我只检查了定义域")).isError).toBeFalsy();
  expect((await state())?.marks).toEqual({ [odd]: "weak" });
});

it("题数上限只算确认后测底出的题，到上限自动记未测并放行", async () => {
  for (const [minutes, cap] of [
    [30, 6],
    [60, 12],
    [120, 20],
    [240, 30],
    [undefined, 12],
  ] as const)
    expect(diagnosticCap(minutes)).toBe(cap);
  phase("diagnose", { minutes: 30 });
  const keys = Array.from({ length: 8 }, (_, i) => `q${i}`);
  for (const key of keys) question(key, [odd]);
  await submit(await open("q0"), "A");
  const widget = await show([odd, periodic, monotone], [odd]);
  await confirm(widget);
  phase("practice", { minutes: 30 });
  await submit(await open("q1"), "A");
  phase("diagnose", { minutes: 30 });
  for (const key of keys.slice(2)) await submit(await open(key), "A");
  expect((await call("next_probe")).output).toMatchObject({
    收尾: "已到 6 题上限",
    进度: { asked: 6, answered: 6, cap: 6, left: 2, decided: 1, total: 3 },
  });
  expect((await call("open_question", { id: "q0" })).isError).toBe(true);
  expect((await call("set_phase", { phase: "plan", reason: "达到上限" })).isError).toBeFalsy();
  expect((await state())?.marks).toEqual({
    [odd]: "known",
    [periodic]: "skip",
    [monotone]: "skip",
  });
});

it("连续三题没做出来可停止，但中间答对会打断", async () => {
  for (let i = 0; i < 6; i++) question(`q${i}`, [odd]);
  await confirm(await show([odd, periodic, monotone]));
  for (const [i, choice] of ["B", "B", "A", "B", "B"].entries())
    await submit(await open(`q${i}`), choice);
  expect((await call("next_probe")).output).not.toHaveProperty("收尾");
  const w = await open("q5");
  await answerWidget(ctx.database, w.id, { unknown: true }, clock++);
  expect((await call("next_probe")).output).toMatchObject({ 收尾: "已连续 3 题做不出来" });
  expect(
    (await call("plan_init", { title: "补弱", nodes: [{ id: "n", label: "讲解" }] })).isError,
  ).toBeFalsy();
  expect((await state())?.marks).toEqual({ [odd]: "weak", [periodic]: "skip", [monotone]: "skip" });
});

it("无错题时先看近年真题考频，再看通用度，最后按考纲顺序", async () => {
  const otherLeaf = id("变限积分求导");
  question("recent", [periodic], { source: "真题" });
  question("old", [odd], { source: "真题", year: 2000 });
  question("across", [odd, otherLeaf]);
  await confirm(await show([periodic, monotone, odd]));
  expect((await call("next_probe")).output).toMatchObject({ 下一个点: { id: periodic } });
  expect((await call("next_probe", { skip: [periodic] })).output).toMatchObject({
    下一个点: { id: odd },
  });
  ctx.database.sqlite.exec("DELETE FROM questions WHERE id='across'");
  expect((await call("next_probe", { skip: [periodic] })).output).toMatchObject({
    下一个点: { id: monotone },
  });
});

it("学生明确说够了可收尾，否定说法仍保留剩余待测点", async () => {
  await confirm(await show([odd, periodic]));
  const user = ctx.database.sqlite.prepare(
    "INSERT INTO messages(id,session_id,seq,role,parts) VALUES (?,'s',?,'user',?)",
  );
  const end = () => call("set_phase", { phase: "settle", reason: "学生要求收尾" });
  user.run("u1", 2, JSON.stringify([{ type: "text", text: "现在还不够了，继续" }]));
  expect((await end()).output).toMatchObject({
    待交代: [odd, periodic],
    说明: expect.stringContaining("next_probe"),
  });
  user.run("u2", 3, JSON.stringify([{ type: "text", text: "够了，给我报告" }]));
  expect((await end()).isError).toBeFalsy();
  expect((await state())?.marks).toEqual({ [odd]: "skip", [periodic]: "skip" });
});

it("两道不同题共同带入的结论，非最近一道改判也会撤回", async () => {
  question("first", [odd, periodic]);
  question("second", [odd, monotone]);
  const older = attempt("first", "correct", 10);
  attempt("second", "correct", 9);
  await show([odd]);
  expect((await state())?.marks).toEqual({ [odd]: "known" });
  ctx.database.sqlite.prepare("UPDATE answer_events SET result='wrong' WHERE id=?").run(older);
  expect((await state())?.marks).toEqual({});
});
