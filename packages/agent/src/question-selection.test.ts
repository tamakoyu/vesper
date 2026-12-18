import {
  exactPoints,
  POINTS,
  type StudyMode,
  type StudySetupV2,
  type StudyUnitDraft,
} from "@vesper/core";
import { type Database, migrate, openDatabase } from "@vesper/db";
import { afterEach, expect, it } from "vitest";
import { diagnosisProgress } from "./scope.ts";
import {
  arrangementCommand,
  proposeStudy,
  readArrangement,
  submitArrangement,
} from "./study-arrangement.ts";
import { practiceCounts } from "./study-tasks.ts";
import { buildTools } from "./tools.ts";
import type { ToolContext, WidgetView } from "./types.ts";
import { answerWidget } from "./widgets.ts";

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
    expect((await ask(method, { stem: `合成换元题${i}` })).terminal).toBe(true);
    if (i === 2) await answerWidget(d, last.id, { skip: true }, now + 1);
    else await answer();
    expect((await ask(method)).isError).toBe(true);
    if (i === 0) {
      expect((await ask(method, { step: true })).terminal).toBe(true);
      await answerWidget(d, last.id, { stepAction: "explain" }, now + 1);
      expect((await ask(method, { retest: true })).terminal).toBe(true);
      await answer();
      expect((await ask(method, { retest: true })).isError).toBe(true);
    }
    end = String((await call("plan_update", { nodeId, status: "done" })).output);
  }
  expect(end).toContain("题量已满");
  expect(practiceCounts(d, a)).toMatchObject({ issued: 10, answered: 9, correct: 9, retests: 1 });
  expect((await ask(method)).isError).toBe(true);
});

async function review(probe: "none" | "quick" | "full", minutes: number | null, probeOnly = false) {
  const propose = setup("refresh", { probe, minutes, probeOnly });
  await propose(points.slice(0, 42).map((p, i) => unit(i, p)));
  return probeOnly ? readArrangement(d, "s") : start();
}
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
  d.sqlite.exec(
    "INSERT INTO study_time(id,session_id,phase,seconds,started_at,ended_at) VALUES ('t','s','diagnose',390,0,390000)",
  );
  expect((await call("next_probe")).output).toHaveProperty("下一个点");
  d.sqlite.exec("UPDATE study_time SET seconds=391");
  expect((await call("next_probe")).output).toMatchObject({
    收尾: expect.stringContaining("时间"),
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
  bank("specified", 5);
  bank("default", 4);
  expect((await call("next_question", {})).output).toMatchObject({
    目标难度: 5,
    候选题: [{ id: "specified" }],
  });
  expect((await ask(method, { difficulty: 4 })).isError).toBe(true);
  expect((await ask(method, { difficulty: 5 })).terminal).toBe(true);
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
  expect((await call("next_question")).output).toMatchObject({
    候选题: [{ id: "a" }, { id: "b" }],
  });
  expect((await call("open_question", { id: "a" })).terminal).toBe(true);
  await answer();
  expect((await call("next_question", { retest: true })).output).toMatchObject({
    候选题: [{ id: "b" }],
  });
});
