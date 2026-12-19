import { topicScope } from "@vesper/core";
import { migrate, openDatabase } from "@vesper/db";
import { afterEach, beforeEach, expect, it } from "vitest";
import { buildTools } from "./tools.ts";
import type { SessionEvent } from "./types.ts";
import { answerWidget, correctWidget } from "./widgets.ts";

let database: ReturnType<typeof openDatabase>;
let events: SessionEvent[];
const tools = new Map(buildTools().map((t) => [t.name, t]));
function run(name: string, args: Record<string, unknown>) {
  const t = tools.get(name);
  if (!t) throw Error(name);
  return t.run(
    { database, sessionId: "s", messageId: "m", now: () => 1000, emit: (e) => events.push(e) },
    args,
  );
}
beforeEach(() => {
  database = openDatabase(":memory:");
  migrate(database.sqlite);
  database.sqlite.exec(`INSERT INTO sessions(id,title,subject,updated_at) VALUES ('s','测试','数学',0);
 INSERT INTO messages(id,session_id,seq,role,parts) VALUES ('m','s',0,'assistant','[]')`);
  events = [];
});
afterEach(() => database.close());
const point = topicScope("数学", "行列式").points[0]?.id;
const q = {
  subject: "数学",
  type: "解答",
  stem: "求差",
  answer: "5",
  analysis: "8-3",
  difficulty: 2,
};
const route = { signal: "按定义", methods: [], requires: [] };
const part = { part: "整题", targets: [point], routes: [route] };
const map = { ...q, parts: [part] };
const oral = { subject: "数学", topic: "定义", question: "求差", result: "wrong", difficulty: 2 };
const plan = {
  title: "新",
  nodes: [
    { id: "a", label: "定义" },
    { id: "b", label: "计算", after: ["a"] },
  ],
};
const row = (sql: string) => database.sqlite.prepare(sql).get();
const snapshot = () =>
  [
    "questions",
    "question_difficulty",
    "question_points",
    "question_tags",
    "widgets",
    "answer_events",
    "mistakes",
    "plans",
    "plan_nodes",
    "plan_edges",
    "session_phases",
    "sessions",
  ].map((t) => database.sqlite.prepare(`SELECT * FROM ${t}`).all());
async function fails(name: string, args: Record<string, unknown>) {
  const old = snapshot();
  events = [];
  const r = await run(name, args).catch(() => ({ isError: true, output: "" }));
  expect(r.isError, name + JSON.stringify(args)).toBe(true);
  expect(snapshot()).toEqual(old);
  expect(events).toEqual([]);
  return r.output;
}
function inject(table: string, op = "INSERT") {
  database.sqlite.exec(
    `CREATE TRIGGER fault BEFORE ${op} ON ${table} BEGIN SELECT RAISE(ABORT,'故障'); END`,
  );
}
async function pending() {
  const id = row("SELECT id FROM questions")?.id;
  expect((await run("open_question", { id })).terminal).toBe(true);
  const widgetId = String(row("SELECT id FROM widgets ORDER BY rowid DESC LIMIT 1")?.id);
  await answerWidget(database, widgetId, { text: "11" });
  return { widgetId, result: "wrong", feedback: "错" };
}
it("判分先核分值和矛盾，允许省略及按题目满分补全", async () => {
  await run("map_routes", map);
  const g = await pending();
  for (const score of [8, -1, NaN, Infinity, "三", 2])
    await fails("grade_answer", { ...g, maxScore: 2, score });
  for (const maxScore of [0, -2, Infinity]) await fails("grade_answer", { ...g, maxScore });
  await fails("grade_answer", { ...g, score: 1 });
  await fails("grade_answer", { ...g, score: 0, maxScore: 2, result: "correct" });
  database.sqlite.exec("UPDATE questions SET score=2");
  await fails("grade_answer", { ...g, score: 3 });
  expect((await run("grade_answer", { ...g, score: "1", maxScore: null })).isError).toBeFalsy();
  expect(row("SELECT score,max_score FROM answer_events")).toEqual({ score: 1, max_score: 2 });
});
it("控件落库失败回滚解法、错题与作答，重交只补一条", async () => {
  await run("map_routes", map);
  const g = { ...(await pending()), addRoute: { ...route, signal: "另一条" } };
  inject("widgets", "UPDATE");
  await fails("grade_answer", g);
  database.sqlite.exec("DROP TRIGGER fault");
  expect((await run("grade_answer", g)).isError).toBeFalsy();
  await fails("grade_answer", g);
  expect(row("SELECT json_array_length(value,'$.parts[0].routes') n FROM question_tags")?.n).toBe(
    2,
  );
});
it("错因只认本次有效错答，后错可更新，答对、待判、纠正及旧卡不覆盖", async () => {
  await run("map_routes", map);
  const a = await pending();
  const log = { widgetId: a.widgetId, diagnosis: "第一次", errorType: "计算失误" };
  await run("grade_answer", a);
  await run("log_mistake", log);
  await fails("log_mistake", { ...log, diagnosis: "  " });
  await fails("log_mistake", { ...log, errorType: "乱填" });
  const untouched = async (widgetId: string) => {
    const old = snapshot();
    expect((await run("log_mistake", { ...log, widgetId, diagnosis: "虚构" })).isError).toBeFalsy();
    expect(snapshot()).toEqual(old);
  };
  const b = await pending();
  await untouched(b.widgetId);
  await run("grade_answer", { ...b, result: "correct" });
  await untouched(b.widgetId);
  const c = await pending();
  await run("grade_answer", { ...c, score: 0, maxScore: 2 });
  await run("log_mistake", { ...log, widgetId: c.widgetId, diagnosis: " 第二次 " });
  expect(row("SELECT diagnosis FROM mistakes")?.diagnosis).toBe("第二次");
  await untouched(a.widgetId);
  await correctWidget(database, c.widgetId, "correct");
  await untouched(c.widgetId);
  expect(row("SELECT score FROM answer_events ORDER BY rowid DESC")?.score).not.toBe(0);
});
it("旧图遇到重名、环、无效前置、空文字或非法状态不变", async () => {
  await run("plan_init", plan);
  const a = { id: "a", label: "甲" };
  for (const nodes of [
    [a, a],
    [{ ...a, after: ["b"] }, plan.nodes[1]],
    [{ ...a, after: ["x"] }],
    [{ ...a, label: " " }],
    [{ ...a, status: "x" }],
  ])
    await fails("plan_init", { ...plan, nodes });
  await fails("plan_update", { nodeId: "a", status: 1 });
});
it.each([
  ["plan_init", plan, "plan_edges"],
  ["ask_question", q, "widgets"],
  ["record_question", oral, "answer_events"],
  ["map_routes", map, "question_tags"],
] as const)("%s 最后一次写入失败没有残留和事件", async (name, args, table) => {
  await run("plan_init", { title: "旧", nodes: [{ id: "old", label: "旧" }] });
  if (name === "plan_init") database.sqlite.exec("UPDATE sessions SET phase='diagnose'");
  inject(table);
  await fails(name, args);
});
it("逐项检查题面、答案、口头题、映射小问和数组上限", async () => {
  for (const bad of [{ stem: 13 }, { answer: " " }, { pointIds: 3 }])
    await fails("ask_question", { ...q, ...bad });
  await fails("record_question", { ...oral, question: " " });
  await fails("map_routes", {
    ...map,
    parts: [{ ...part, routes: [{ signal: "信号", requires: [] }] }],
  });
  expect(
    await fails("map_routes", { ...map, parts: [part, { ...part, part: "第二问", targets: [] }] }),
  ).toContain("第二问");
  expect(await fails("ask_confirm", { question: "选", options: ["甲", "乙", "丙", "丁"] })).toMatch(
    /options.*3.*4/,
  );
});
it("批卷与界面纠正不能写矛盾分数", async () => {
  const paper = { title: "测试", subject: "数学" };
  const r = { ...q, no: "1", point: "定义", correct: "5", answer: "7", result: "wrong", score: 2 };
  await fails("log_paper", { ...paper, rows: [r] });
  await fails("log_paper", { ...paper, rows: [{ ...r, maxScore: 2 }] });
  await run("log_paper", { ...paper, rows: [{ ...r, maxScore: 5 }] });
  const id = String(row("SELECT id FROM widgets")?.id);
  await expect(correctWidget(database, id, "correct", 2000, "1", 0)).rejects.toThrow();
});
it("同题旧卡不能给后来由批改表重新建的错题补错因，题库分值可用于批改和纠正", async () => {
  await run("map_routes", map);
  database.sqlite.exec("UPDATE questions SET score=5");
  const g = await pending();
  await run("grade_answer", g);
  database.sqlite.exec("DELETE FROM mistakes");
  const questionId = String(row("SELECT id FROM questions")?.id);
  const r = {
    ...q,
    questionId,
    no: "1",
    point: "定义",
    correct: "5",
    answer: "7",
    result: "wrong",
    score: 2,
  };
  const receipt = await run("log_paper", { title: "测试", subject: "数学", rows: [r] });
  expect(receipt.isError).toBeFalsy();
  expect(row("SELECT score,max_score FROM answer_events ORDER BY rowid DESC LIMIT 1")).toEqual({
    score: 2,
    max_score: 5,
  });
  const id = String(row("SELECT id FROM widgets WHERE kind='grading'")?.id);
  const old = snapshot();
  await expect(correctWidget(database, id, "correct", 2000, "1", 6)).rejects.toThrow();
  expect(
    (await run("log_mistake", { widgetId: g.widgetId, diagnosis: "旧卡", errorType: "计算失误" }))
      .isError,
  ).toBeFalsy();
  expect(snapshot()).toEqual(old);
});
