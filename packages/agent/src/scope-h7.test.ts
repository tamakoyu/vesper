import { type AnswerResult, exactPoints, POINTS, type StudySetup } from "@vesper/core";
import { migrate, openDatabase } from "@vesper/db";
import { afterEach, beforeEach, expect, it } from "vitest";
import { listUnfinishedRoutes } from "./route-data.ts";
import {
  diagnosisProgress,
  diagnosticCap,
  prepareScopePlan,
  retestScopePoint,
  setScopeRoutePin,
} from "./scope.ts";
import { DAY_MS, pointPriors } from "./scope-evidence.ts";
import { StudyTimer } from "./study-time.ts";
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

it("同在测底阶段，你来一步不占题数也不提供证据，普通题照常", async () => {
  await confirm(await show([odd]));
  const args = {
    type: "单选",
    subject: "数学",
    stem: "合成样题",
    answer: "A",
    options: [
      { key: "A", text: "一" },
      { key: "B", text: "二" },
    ],
    pointIds: [odd],
  };
  expect(await call("ask_question", args)).toMatchObject({ isError: true });
  expect(await call("ask_question", { ...args, step: true })).toMatchObject({ terminal: true });
  const step = lastWidget();
  expect(step.payload).toMatchObject({ phase: "diagnose", step: true });
  expect((await diagnosisProgress(ctx.database, "s"))?.attempts).toEqual([]);
  await submit(step, "A");
  expect((await diagnosisProgress(ctx.database, "s"))?.attempts).toEqual([]);
  expect(prior(odd)?.tier).toBe("none");
  const mark = await call("scope_mark", {
    marks: [{ id: odd, mark: "known", reason: "刚才做对了", eventId: step.id }],
  });
  expect(mark.isError).toBe(true);

  expect(await call("ask_question", { ...args, step: false, difficulty: 3 })).toMatchObject({
    terminal: true,
  });
  const ordinary = lastWidget();
  const { widget } = await submit(ordinary, "B");
  expect(widget.eventId).toEqual(expect.any(String));
  expect((await diagnosisProgress(ctx.database, "s"))?.attempts).toMatchObject([
    { id: ordinary.id, evidence: { result: "wrong" } },
  ]);
  expect(ctx.database.sqlite.prepare("SELECT count(*) AS n FROM mistakes").get()).toEqual({ n: 1 });
});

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
  phase("diagnose", { kind: "topic", depth: "intro" });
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
  phase("diagnose", { kind: "topic", depth: "advanced" });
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
  phase("diagnose", { kind: "topic", minutes: 30 });
  const keys = Array.from({ length: 8 }, (_, i) => `q${i}`);
  for (const key of keys) question(key, [odd]);
  await submit(await open("q0"), "A");
  const widget = await show([odd, periodic, monotone], [odd]);
  await confirm(widget);
  phase("practice", { kind: "topic", minutes: 30 });
  await submit(await open("q1"), "A");
  phase("diagnose", { kind: "topic", minutes: 30 });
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

it("都有题且无错题时先看近年真题考频，再看通用度，最后按路线顺序", async () => {
  phase("diagnose", { kind: "topic" });
  const otherLeaf = id("变限积分求导");
  question("recent", [periodic], { source: "真题" });
  question("old", [odd], { source: "真题", year: 2000 });
  question("plain", [monotone], { source: "真题", year: 2000 });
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

it("路线只测这次，测会自动补，设置改变重切且保留已测点", async () => {
  phase("diagnose", { kind: "chapter-study", minutes: 60 });
  const points = [odd, periodic, monotone, proof, id("变限积分求导")].filter(Boolean);
  expect(points).toHaveLength(5);
  for (const [i, point] of points.entries()) question(`route${i}`, [point]);
  const key = (point: string) => `route${points.indexOf(point)}`;
  const widget = await show(points);
  await confirm(widget);
  const initial = (await state())?.route;
  expect(initial?.now).toHaveLength(4);
  const deferred = initial?.later[0] ?? "";
  expect(deferred).not.toBe("");
  expect((await call("next_probe", { pointId: deferred })).isError).toBe(true);
  expect((await call("open_question", { id: key(deferred) })).output).toMatchObject({
    以后: [deferred],
  });
  expect((await state())?.progress?.cap).toBe(8);
  for (const point of initial?.now.slice(0, 2) ?? []) await submit(await open(key(point)), "A");
  expect((await state())?.route?.now).toContain(deferred);
  expect((await state())?.route?.details?.completed).toHaveLength(2);
  phase("diagnose", { kind: "chapter-study", depth: "advanced", minutes: 30 });
  const updated = (await state())?.route;
  expect(updated).toMatchObject({ kind: "chapter-study", depth: "advanced", minutes: 30 });
  expect(updated?.now).toEqual(initial?.now.slice(0, 2));
  expect((await state())?.progress?.cap).toBe(4);
  const raw = ctx.database.sqlite.prepare("SELECT state FROM widgets WHERE id=?").get(widget.id);
  expect(JSON.parse(String(raw?.state)).scope.route).not.toHaveProperty("details");
  phase("diagnose", { kind: "chapter-study", minutes: null });
  expect((await state())?.route?.later).toEqual([]);
  expect((await state())?.progress?.cap).toBe(40);
});

it("换点可撤销，讲练排满可收尾，计划退回以后节点并允许学生点名", async () => {
  phase("diagnose", { kind: "chapter-study", minutes: 30 });
  const points = [odd, periodic, monotone, proof];
  const widget = await show(points);
  await confirm(widget);
  const initial = (await state())?.route;
  expect(initial?.now).toHaveLength(2);
  const deferred = initial?.later[0] ?? "";
  const pin = (to: "now" | "later" | null) =>
    setScopeRoutePin(ctx.database, widget.id, deferred, to);
  expect((await pin("now")).state?.scope?.route?.now).toContain(deferred);
  expect((await pin(null)).state?.scope?.route?.now).toEqual(initial?.now);
  for (const point of initial?.now ?? [])
    await setScopeRoutePin(ctx.database, widget.id, point, "now");
  await pin("now");
  expect((await call("next_probe")).output).toMatchObject({ 收尾: "这次的讲练时间已排满" });
  await pin(null);
  phase("plan", { kind: "chapter-study", minutes: 30 });
  const makePlan = () =>
    call("plan_init", {
      title: "补课",
      nodes: [{ id: "n", label: "补课", pointIds: [deferred] }],
    });
  expect((await makePlan()).output).toMatchObject({ 以后: [deferred] });
  ctx.database.sqlite
    .prepare("INSERT INTO messages(id,session_id,seq,role,parts) VALUES ('u','s',2,'user',?)")
    .run(JSON.stringify([{ type: "text", text: `这次想学${deferred}` }]));
  expect((await makePlan()).isError).toBeFalsy();
});

it("续接重合范围，用讲练节点区分已学和未学，旧依据或程度变化降档", async () => {
  const at = TODAY - 18 * DAY_MS;
  const { sqlite } = ctx.database;
  sqlite
    .prepare(`INSERT INTO sessions(id,title,subject,phase,updated_at)
    VALUES ('old','另一专题','数学','settle',?)`)
    .run(at);
  sqlite
    .prepare(`INSERT INTO widgets(id,session_id,message_id,kind,payload,state,status,created_at)
    VALUES ('old-map','old','old-m','scope',?,?,'answered',?)`)
    .run(
      JSON.stringify({
        stem: "",
        title: "另一专题",
        scope: [
          {
            role: "core",
            leaf: "",
            name: "",
            points: [odd, periodic, monotone].map((id) => ({ id, name: id })),
          },
        ],
      }),
      JSON.stringify({
        scope: {
          marks: {},
          route: {
            kind: "chapter-study",
            depth: "solid",
            minutes: 60,
            now: [odd, periodic, monotone],
            later: [],
            pins: {},
          },
        },
      }),
      at,
    );
  sqlite
    .prepare("INSERT INTO session_phases(id,session_id,phase,at) VALUES ('ph','old','teach',?)")
    .run(at + 1);
  sqlite
    .prepare(
      "INSERT INTO plans(id,session_id,title,created_at,updated_at) VALUES ('old-plan','old','合成',?,?)",
    )
    .run(at, at);
  for (const [i, [point, status]] of (
    [
      [odd, "done"],
      [periodic, "weak"],
      [monotone, "todo"],
    ] as const
  ).entries())
    sqlite
      .prepare(
        "INSERT INTO plan_nodes(id,plan_id,label,point_ids,status,ord) VALUES (?,'old-plan','合成',?,?,?)",
      )
      .run(`old-node${i}`, JSON.stringify([point]), status, i);
  question("learned", [odd], { level: 2 });
  question("still-weak", [periodic], { level: 2 });
  attempt("learned", "correct", 16);
  attempt("still-weak", "wrong", 5);
  phase("diagnose", { kind: "chapter-study", minutes: 60 });
  await confirm(await show([odd, periodic, monotone]));
  expect((await state())?.route?.details?.resume).toEqual({
    sessionId: "old",
    learned: 2,
    mastered: 1,
    confirm: [periodic],
  });
  expect((await state())?.route?.details?.done).toEqual([odd]);
  expect((await state())?.marks[periodic]).toBeUndefined();
  // 上次学会、隔了一天以上的先热身，再确认上次没学会的
  expect((await state())?.route?.warmup).toEqual([odd]);
  expect((await call("next_probe")).output).toMatchObject({
    热身: expect.any(String),
    下一个点: { id: odd },
  });
  expect((await call("next_probe", { skip: [odd] })).output).toMatchObject({
    下一个点: { id: periodic },
  });
  phase("diagnose", { kind: "chapter-study", depth: "deep", minutes: 60 });
  expect((await state())?.prior?.[odd]?.tier).toBe("likely");
  expect((await state())?.route?.details?.resume?.confirm).toEqual([periodic]);
  expect(listUnfinishedRoutes(ctx.database, clock)).toHaveLength(1);
  sqlite.exec("UPDATE sessions SET archived_from='learnharness' WHERE id='s'");
  const old = listUnfinishedRoutes(ctx.database, TODAY + 16 * DAY_MS).find(
    (x) => x.sessionId === "old",
  );
  expect(old).toMatchObject({ known: 0, total: 3 });
});

it("测底选不会记作答，并保留自动不会结论", async () => {
  question("unknown", [odd]);
  const widget = await show([odd, periodic]);
  await confirm(widget);
  const q = await open("unknown");
  const result = await answerWidget(ctx.database, q.id, { unknown: true }, clock++);
  expect(result.widget.state?.diagnosticUnknown).toBe(true);
  expect(result.note).not.toContain("已进错题本");
  expect(ctx.database.sqlite.prepare("SELECT result FROM answer_events").all()).toEqual([
    { result: "wrong" },
  ]);
  expect(ctx.database.sqlite.prepare("SELECT count(*) AS n FROM mistakes").get()).toEqual({ n: 0 });
  expect((await state())?.marks[odd]).toBe("weak");
});

it("未设置学习档位时，有一半点做过就按扎实复习排一小时", async () => {
  question("seen", [odd]);
  attempt("seen", "partial", 2);
  const w = await show([odd, periodic]);
  expect(w.state?.scope?.route).toMatchObject({
    kind: "chapter-review",
    depth: "solid",
    minutes: 60,
    details: { assumedTime: true },
  });
});

it("小项不分次，已会也计入整范围进度", async () => {
  question("known", [odd]);
  attempt("known", "correct", 1);
  phase("diagnose", { kind: "topic", minutes: 30 });
  await confirm(await show([odd, periodic]));
  expect((await state())?.route).toMatchObject({
    now: [periodic],
    later: [],
    details: { budget: null, done: [odd], completed: [odd] },
  });
  expect((await state())?.progress).toMatchObject({ total: 2, left: 1, decided: 1, cap: 6 });
});

it("热身只取上次学过且隔天的已会点，最多三点；答错回待确认", async () => {
  const [extra = "", fresh = ""] = POINTS.map((p) => p.id).filter(
    (id) => id.startsWith("数学/") && ![odd, periodic, monotone, proof].includes(id),
  );
  const points = [odd, periodic, monotone, proof, extra, fresh];
  expect(points.every(Boolean)).toBe(true);
  const { sqlite } = ctx.database;
  const at = TODAY - 4 * DAY_MS;
  sqlite.exec(
    "INSERT INTO sessions (id,title,subject,phase,updated_at) VALUES ('previous','上次','数学','settle',1)",
  );
  sqlite
    .prepare(
      "INSERT INTO widgets(id,session_id,message_id,kind,payload,state,status,created_at) VALUES ('prev-map','previous','m','scope',?,?,'answered',?)",
    )
    .run(
      JSON.stringify({
        scope: [
          {
            role: "core",
            leaf: "合成",
            name: "合成",
            points: points.map((id) => ({ id, name: id })),
          },
        ],
      }),
      JSON.stringify({
        scope: {
          route: {
            kind: "chapter-study",
            depth: "solid",
            minutes: 60,
            now: points.slice(0, 5),
            later: [fresh],
            pins: {},
          },
        },
      }),
      at,
    );
  sqlite
    .prepare(
      "INSERT INTO session_phases(id,session_id,phase,at) VALUES ('prev-teach','previous','teach',?)",
    )
    .run(at + 1);
  sqlite
    .prepare(
      "INSERT INTO plans(id,session_id,title,created_at,updated_at) VALUES ('prev-plan','previous','上次',?,?)",
    )
    .run(at, at);
  for (const [i, point] of points.entries()) {
    if (point !== fresh)
      sqlite
        .prepare(
          "INSERT INTO plan_nodes(id,plan_id,label,point_ids,status,ord,done_at) VALUES (?,'prev-plan','合成',?,'done',?,?)",
        )
        .run(`prev-${i}`, JSON.stringify([point]), i, at);
    question(`known-${i}`, [point], { type: "填空" });
    attempt(`known-${i}`, "correct", point === extra ? 0 : 2, null, point === extra ? -100 : 0);
    question(`warm-${i}`, [point]);
  }
  sqlite.exec(`UPDATE sessions SET setup = '{"kind":"chapter-study","minutes":15}' WHERE id='s'`);
  expect((await show(points)).state?.scope?.route?.warmup).toBeUndefined();
  phase("diagnose", { kind: "chapter-study", minutes: 30 });
  await confirm(await show(points));
  const warm = (await state())?.route?.warmup ?? [];
  expect(warm).toHaveLength(3);
  expect(warm.every((id) => [odd, periodic, monotone, proof].includes(id))).toBe(true);
  const point = warm[0] ?? "";
  expect((await prepareScopePlan(ctx))?.isError).toBe(true);
  expect((await call("next_probe")).output).toMatchObject({
    热身: expect.any(String),
    下一个点: { id: point },
    候选题: [expect.objectContaining({ id: `warm-${points.indexOf(point)}` })],
  });
  await submit(await open(`warm-${points.indexOf(point)}`), "B");
  const after = (await diagnosisProgress(ctx.database, "s"))?.widget.state?.scope;
  expect(after?.marks[point]).toBeUndefined();
  expect(after?.route?.details?.done).not.toContain(point);
  expect(after?.route?.details?.resume?.confirm).toContain(point);
  expect((await diagnosisProgress(ctx.database, "s"))?.warm).not.toContain(point);
  expect(pointPriors(ctx.database, [point], clock)[point]?.tier).toBe("none");
  expect((await call("next_probe", { pointId: point })).isError).toBe(true);
  for (const other of warm.slice(1)) await submit(await open(`warm-${points.indexOf(other)}`), "A");
  const progress = (await state())?.progress;
  expect(progress).toMatchObject({ asked: 3, cap: 4 });
  question("confirm-warm-miss", [point]);
  await submit(await open("confirm-warm-miss"), "A");
  expect((await state())?.progress).toMatchObject({ asked: 4, cap: 4 });
  expect((await call("open_question", { id: "warm-5" })).isError).toBe(true);
});

it("薄弱标注需在标注之后独立答对才恢复已会；取消即撤回", () => {
  const { sqlite } = ctx.database;
  question("before-mark", [odd], { type: "填空" });
  question("after-mark", [odd], { type: "填空" });
  attempt("before-mark", "correct", 2);
  expect(prior(odd)?.tier).toBe("known");
  const at = TODAY - DAY_MS;
  sqlite
    .prepare(
      "INSERT INTO session_marks(id,session_id,message_id,kind,quote,occurrence,created_at,point_ids) VALUES ('weak','s','m','weak','合成',0,?,?)",
    )
    .run(at, JSON.stringify([odd]));
  attempt("after-mark", "correct", 1);
  attempt("after-mark", "hinted", 1, null, 1);
  expect(prior(odd)).toMatchObject({ tier: "none", at });
  attempt("after-mark", "correct", 1, null, 2);
  expect(prior(odd)?.tier).toBe("known");
  sqlite.prepare("UPDATE session_marks SET created_at=? WHERE id='weak'").run(at + 3);
  expect(prior(odd)?.tier).toBe("none");
  sqlite.exec("DELETE FROM session_marks WHERE id='weak'");
  expect(prior(odd)?.tier).toBe("known");
});

it("加时重算已冻结的路线；手动补点和撤销保留新批次", async () => {
  const points = [odd, periodic, monotone, proof];
  const setup = { kind: "chapter-study", minutes: 30 } as const;
  phase("diagnose", setup);
  const widget = await show(points);
  await confirm(widget);
  phase("teach", setup);
  const before = (await state())?.route;
  expect(before?.now).toHaveLength(2);
  const timer = new StudyTimer({ database: ctx.database, now: () => clock });
  expect(timer.extend("s", 15)).toBe(45);
  const extended = (await state())?.route;
  expect(extended?.now).toHaveLength(3);
  expect(extended?.now).toEqual(expect.arrayContaining(before?.now ?? []));
  const deferred = extended?.later[0] ?? "";
  const move = (to: "now" | null) => setScopeRoutePin(ctx.database, widget.id, deferred, to);
  expect((await move("now")).state?.scope?.route?.now).toEqual(
    expect.arrayContaining([deferred, ...(extended?.now ?? [])]),
  );
  expect((await move(null)).state?.scope?.route?.now).toEqual(extended?.now);
});

it("点用时的速度系数进入 buildRoute，改变估时和这次的点数", async () => {
  const { sqlite } = ctx.database;
  phase("diagnose", { kind: "chapter-study", minutes: 30 });
  const points = [odd, periodic, monotone, proof];
  await show(points);
  const normal = (await state())?.route;
  expect(normal?.now).toHaveLength(2);
  sqlite.exec("INSERT INTO plans(id,session_id,title,updated_at) VALUES ('pace','s','合成',1);");
  sqlite
    .prepare(
      "INSERT INTO plan_nodes(id,plan_id,label,point_ids,status,ord) VALUES ('paced','pace','合成',?,'done',0)",
    )
    .run(JSON.stringify([...points, "合成第五个点"]));
  sqlite.exec("INSERT INTO study_time VALUES ('spent','s',0,5400000,5400,'teach','paced')");
  const slower = (await state())?.route;
  expect(slower?.now).toHaveLength(1);
  expect(slower?.details?.totalMinutes).toBeCloseTo((normal?.details?.totalMinutes ?? 0) * 1.5);
});

it("没选类型时按第一句话说的学或复习，选了以选的为准", async () => {
  phase("diagnose", { depth: "solid" });
  ctx.database.sqlite
    .prepare(
      "INSERT INTO messages(id,session_id,seq,role,parts,created_at) VALUES ('opening',?,-1,'user',?,1)",
    )
    .run(ctx.sessionId, JSON.stringify([{ type: "text", text: "带我学习函数" }]));
  question("known-a", [odd], { level: 2 });
  attempt("known-a", "correct", 2);
  await show([odd, periodic]);
  expect((await state())?.route?.kind).toBe("chapter-study");
  ctx.database.sqlite
    .prepare("UPDATE messages SET parts=? WHERE id='opening'")
    .run(JSON.stringify([{ type: "text", text: "复习一下函数" }]));
  expect((await state())?.route?.kind).toBe("chapter-review");
  phase("diagnose", { kind: "chapter-study", depth: "solid" });
  expect((await state())?.route?.kind).toBe("chapter-study");
});

it("复习有以后批次时，scope_mark 和 next_probe 只报本次尚无结论的点", async () => {
  phase("diagnose", { version: 2, mode: "refresh", minutes: 12, probe: "full" });
  const w = await show([odd, periodic, monotone, proof]);
  const route = w.state?.scope?.route;
  expect(route?.now).toHaveLength(1);
  expect(route?.later).toHaveLength(3);
  await confirm(w);
  const mark = await call("scope_mark", {
    marks: [{ id: route?.now[0], mark: "uncertain", reason: "学生自述" }],
  });
  expect(mark.output).toContain("还没结论的 0 个");
  expect((await call("next_probe")).output).toMatchObject({ 进度: { left: 0, total: 1 } });
});

it("学习用途按自定时间切分，支持换入，不进入诊断收尾或重测", async () => {
  phase("plan", { version: 2, mode: "learn", depth: "intro", minutes: 13 });
  const w = await show([odd, periodic, monotone, proof], [odd]);
  const route = w.state?.scope?.route;
  expect(route?.now).toHaveLength(2);
  expect(route?.later).toHaveLength(2);
  expect(route?.details?.thisMinutes).toBe(12);
  expect(w.state?.scope?.retest).toBeUndefined();
  expect(await diagnosisProgress(ctx.database, ctx.sessionId)).toBeUndefined();
  expect(await prepareScopePlan(ctx)).toBeUndefined();
  expect(new StudyTimer({ database: ctx.database }).state(ctx.sessionId)?.targetMinutes).toBe(13);
  await expect(retestScopePoint(ctx.database, w.id, odd, true)).rejects.toThrow("学习路线");
  const next = route?.later[0] ?? "";
  const updated = await setScopeRoutePin(ctx.database, w.id, next, "now");
  expect(updated.state?.scope?.route?.now).toContain(next);
  expect(updated.state?.scope?.progress).toBeUndefined();
});

it("连续三次选不会，停止优先于多点补测，直接出题也被挡", async () => {
  const fourth = id("有界性");
  question("a", [odd]);
  question("b", [periodic]);
  question("c", [monotone, fourth]);
  question("d", [monotone]);
  await confirm(await show([odd, periodic, monotone, fourth]));
  for (const key of ["a", "b", "c"]) {
    const w = await open(key);
    await answerWidget(ctx.database, w.id, { unknown: true }, clock++);
  }
  expect((await call("next_probe")).output).toMatchObject({ 收尾: "已连续 3 题做不出来" });
  expect((await call("open_question", { id: "d" })).isError).toBe(true);
});

it("判分直接写入结论和作答编号，纠正后覆盖，未用的方法不带入", async () => {
  question("q", [odd], { type: "填空" });
  ctx.database.sqlite.prepare("INSERT INTO question_tags VALUES ('q','method',?)").run(periodic);
  const scope = await show([odd, periodic]);
  await confirm(scope);
  const w = await open("q");
  await answerWidget(ctx.database, w.id, { text: "待判" }, clock++);
  const raw = () =>
    JSON.parse(
      String(
        ctx.database.sqlite.prepare("SELECT state FROM widgets WHERE id=?").get(scope.id)?.state,
      ),
    ).scope;
  expect(raw().marks).toEqual({});
  expect(
    (await call("grade_answer", { widgetId: w.id, result: "wrong", feedback: "错" })).isError,
  ).toBeFalsy();
  expect(raw().marks).toEqual({ [odd]: "weak" });
  expect(raw().reasons[odd]).toMatchObject({
    automatic: true,
    eventId: expect.any(String),
    result: "wrong",
  });
  await correctWidget(ctx.database, w.id, "correct");
  expect(raw().marks).toEqual({ [odd]: "known" });
  expect((await state())?.marks).toEqual({ [odd]: "known" });
});
