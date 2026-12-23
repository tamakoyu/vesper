import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exactPoints, type StudyMode, type StudyUnitDraft } from "@vesper/core";
import { type Database, migrate, openDatabase, SettingsRepo } from "@vesper/db";
import { afterEach, expect, it } from "vitest";
import { NoteTurn } from "./note-session.ts";
import { listUnfinishedRoutes } from "./route-data.ts";
import { currentScope } from "./scope.ts";
import { pointPriors } from "./scope-evidence.ts";
import {
  advanceUnit,
  arrangementCommand,
  arrangementSummary,
  previewArrangement,
  proposeStudy,
  readArrangement,
  startFollowingLesson,
  studyContinuation,
  submitArrangement,
} from "./study-arrangement.ts";
import { studyBrief } from "./study-brief.ts";
import { studyDenial } from "./study-flow.ts";
import { completedLesson, finishedLessons } from "./study-history.ts";
import { tasksFor, updateTask } from "./study-tasks.ts";
import { buildTools, loadPlan } from "./tools.ts";

let d: Database;
afterEach(() => d?.close());
const point = exactPoints("数学", ["行列式的概念"])[0]?.id ?? "";
function unit(id: string): StudyUnitDraft {
  return {
    id,
    kind: "lesson",
    goal: `目标${id}`,
    pointIds: [point],
    leaves: [point.split("#")[0] ?? ""],
    required: [],
    optional: [],
    materials: ["原话"],
    completion: "能独立计算",
    additions: { intro: "认符号", solid: "独立计算", deep: "判断易错点", advanced: "综合应用" },
  };
}
function setup(mode: StudyMode = "learn", text = "按笔记学") {
  d = openDatabase(":memory:");
  migrate(d.sqlite);
  d.sqlite
    .prepare(
      "INSERT INTO sessions(id,title,subject,setup,updated_at) VALUES('s','学习','数学',?,0)",
    )
    .run(JSON.stringify({ version: 2, mode }));
  d.sqlite
    .prepare("INSERT INTO messages(id,session_id,seq,role,parts) VALUES('m','s',0,'user',?)")
    .run(
      JSON.stringify([
        { type: "text", text },
        { type: "command", name: arrangementCommand, text: "" },
      ]),
    );
  const ctx = { database: d, sessionId: "s", messageId: "m", emit: () => {}, now: () => 1000 };
  return {
    ctx,
    propose: (units: StudyUnitDraft[]) =>
      proposeStudy.run(ctx, {
        mode,
        title: "行列式",
        recommended: "intro",
        reason: "先掌握定义",
        units,
      }),
  };
}
const preview = (options: Parameters<typeof previewArrangement>[2]) =>
  previewArrangement(d, "s", options);
const submit = (options: Parameters<typeof submitArrangement>[2]) =>
  submitArrangement(d, "s", options, 2000);
const changes = () => d.sqlite.prepare("SELECT total_changes() AS n").get()?.n;
it("从零学习只带当前单元的达标判断，切换后不沿用旧目标", async () => {
  const { ctx, propose } = setup();
  await propose([
    { ...unit("a"), completion: "逐项说明符号的来源" },
    { ...unit("b"), completion: "独立判断按哪一行展开" },
  ]);
  const a = submit({ version: 1 }).arrangement;
  expect(arrangementSummary(a)).toContain("逐项说明符号的来源");
  expect(arrangementSummary(a)).not.toContain("独立判断按哪一行展开");
  advanceUnit(ctx, "a", "done");
  advanceUnit(ctx, "b", "doing");
  const next = readArrangement(d, "s");
  if (!next) throw new Error("缺学习安排");
  expect(arrangementSummary(next)).toContain("独立判断按哪一行展开");
  expect(arrangementSummary(next)).not.toContain("逐项说明符号的来源");
});

it("拒绝无效细点、虚构材料和前置环，失败不留半份安排", async () => {
  const { propose } = setup();
  await expect(propose([{ ...unit("a"), pointIds: ["未知"] }])).rejects.toThrow(/超出范围/);
  await expect(propose([{ ...unit("a"), materials: ["假笔记"] }])).rejects.toThrow(/超出范围/);
  await expect(
    propose([
      { ...unit("a"), required: ["b"] },
      { ...unit("b"), required: ["a"] },
    ]),
  ).rejects.toThrow(/循环/);
  expect(readArrangement(d, "s")).toBeNull();
});
it("四档反复预览与读取路线无写入，失败回滚，重复点击返回最新版本", async () => {
  const { propose, ctx } = setup();
  await propose([unit("a"), unit("b"), unit("c")]);
  const old = changes();
  for (const depth of ["intro", "advanced", "deep", "solid", "intro"] as const) {
    const a = preview({ version: 1, minutes: 30, depth });
    expect(a.selected).toBe(depth);
    expect(a.levels.advanced.later).toHaveLength(3);
    expect(a.levels.intro.now).toHaveLength(3);
  }
  expect(changes()).toBe(old);
  expect(() => submit({ version: 1, probe: "full" })).toThrow();
  expect(() => submit({ version: 1, minutes: 4 })).toThrow();
  expect(d.sqlite.prepare("SELECT count(*) n FROM messages").get()?.n).toBe(1);
  const first = submit({ version: 1, depth: "solid", minutes: 30 });
  expect(first.arrangement.version).toBe(2);
  const after = changes();
  expect(submit({ version: 1, minutes: 60 })).toEqual({
    applied: false,
    continueTurn: false,
    arrangement: first.arrangement,
  });
  expect((await currentScope(ctx))?.state?.scope?.route?.minutes).toBe(
    first.arrangement.targetMinutes,
  );
  expect(listUnfinishedRoutes(d)[0]).toMatchObject({ remainingMinutes: 50, targetMinutes: 17 });
  expect(changes()).toBe(after);
  expect(studyDenial(ctx, "set_phase", { phase: "diagnose" })).toBeTruthy();
  expect(studyDenial(ctx, "ask_confirm", {})).toBeTruthy();
});
it("修改时长沿用计划和节点，保留已完成、当前任务、作答和用时", async () => {
  const { propose } = setup();
  await propose([unit("a"), unit("b"), unit("c"), unit("d")]);
  const { arrangement: a } = submit({ version: 1 });
  d.sqlite.exec(`UPDATE plan_nodes SET status='done',done_at=42,message_id='m' WHERE ord=0;
 UPDATE plan_nodes SET status='doing' WHERE ord=1;
 INSERT INTO study_time(id,session_id,started_at,ended_at,seconds,node_id) SELECT 't','s',0,60000,60,id FROM plan_nodes WHERE ord=1;
 INSERT INTO widgets(id,session_id,message_id,kind,status,payload,state) VALUES('answer','s','m','blank','answered','{}','{"text":"42"}')`);
  const before = await loadPlan(d, "s");
  const changed = submit({ version: 2, depth: "advanced", minutes: 20 });
  expect(changed.arrangement).toMatchObject({
    planId: a.planId,
    version: 3,
    done: ["a"],
    active: "b",
    spent: 1,
  });
  expect((await loadPlan(d, "s"))?.nodes).toEqual(before?.nodes.slice(0, 2));
  expect(d.sqlite.prepare("SELECT state FROM widgets WHERE id='answer'").get()?.state).toBe(
    '{"text":"42"}',
  );
  expect(d.sqlite.prepare("SELECT seconds FROM study_time").get()?.seconds).toBe(60);
  expect(() => submit({ version: 3, unitIds: ["c", "d"] })).toThrow(/开始/);
  expect(preview({ version: 3, minutes: 20 }).levels.advanced.nowMinutes).toBe(
    changed.arrangement.levels.advanced.nowMinutes,
  );
  expect(changed.arrangement.startedDepths).toEqual({ a: "intro", b: "intro" });
});
it("专项按题型调整题量和时间，正式题与复验分别统计", async () => {
  const { propose } = setup("practice", "专项练习");
  await propose([
    { ...unit("q"), kind: "question", exercise: { type: "blank", retest: "choice" } },
  ]);
  const { levels } = preview({ version: 1, questionCount: 10, minutes: 30 });
  expect(levels.solid.questions?.later).toBeGreaterThan(0);
  expect(levels.solid.retests?.now).toBe(levels.solid.questions?.now);
  expect(preview({ version: 1, questionCount: 5, minutes: null }).levels.solid.now).toHaveLength(5);
});
it("复习查漏支持直接复习、快速查漏、全面摸底，确认直接进入所选阶段", async () => {
  const { propose, ctx } = setup("refresh", "复习行列式");
  await propose([unit("a"), unit("b"), unit("c")]);
  expect(preview({ version: 1, probe: "none" }).levels.intro.probe.count).toBe(0);
  expect(preview({ version: 1, minutes: 60 }).levels.intro.probe.count).toBeGreaterThan(0);
  const a = submit({ version: 1, minutes: 60, probe: "full" }).arrangement;
  expect((await currentScope(ctx))?.state?.scope?.progress?.cap).toBe(a.levels.intro.probe.count);
  expect(d.sqlite.prepare("SELECT phase FROM sessions").get()?.phase).toBe("diagnose");
});

it("跨天按来源版本和单元恢复半节，保留已讲细点，同名目标不混，重算有效时间", async () => {
  const { propose, ctx } = setup();
  const p = exactPoints("数学", ["行列式的基本性质"])[0]?.id ?? "";
  const first = unit("a");
  const second = {
    ...unit("b"),
    goal: "同名 · 计算",
    pointIds: [point, p],
    leaves: [...new Set([first.leaves[0] ?? "", p.split("#")[0] ?? ""])],
  };
  await propose([{ ...first, goal: "同名 · 定义" }, second, unit("c")]);
  submit({ version: 1, depth: "solid", minutes: 60 });
  advanceUnit(ctx, "a", "done");
  advanceUnit(ctx, "b", "doing");
  const a = readArrangement(d, "s");
  if (!a) throw new Error();
  updateTask(d, a, (t) => {
    t.taught = [point];
    t.resumeMessageId = "m";
  });
  d.sqlite.exec(`INSERT INTO study_time(id,session_id,started_at,ended_at,seconds,node_id) SELECT 'time','s',0,180000,180,id FROM plan_nodes WHERE status='doing';
    UPDATE sessions SET phase='settle'`);
  const next = listUnfinishedRoutes(d, 86400000)[0]?.continuation;
  expect(next).toMatchObject({
    version: a.version,
    arrangementId: a.id,
    unitId: "b",
    completed: ["a"],
    mode: "learn",
    depth: "solid",
    units: [
      { goal: "同名 · 计算", status: "partial", taught: [point], remainingPoints: [p] },
      { unitId: "c", status: "todo" },
    ],
  });
  if (!next) throw new Error();
  expect(next.remainingMinutes).toBe(30);
  expect(() =>
    submit({ version: a.version, resume: { ...next, arrangementId: "另一份" } }),
  ).toThrow(/位置/);
  expect(() => submit({ version: a.version, resume: { ...next, unitId: "a" } })).toThrow(/位置/);
  const change = { version: a.version, resume: next };
  const previewed = preview(change);
  const result = submitArrangement(d, "s", change, 86400000);
  expect(result.continueTurn).toBe(true);
  expect(result.arrangement).toMatchObject({
    active: "b",
    selected: "solid",
    mode: "learn",
    targetMinutes: 30,
    spent: 0,
    probe: "none",
    offsetSeconds: 180,
  });
  expect(result.arrangement.levels).toEqual(previewed.levels);
  expect(submit(change).applied).toBe(false);
  expect(tasksFor(d, a.id).map((t) => t.unitId)).toEqual(["a", "b"]);
  expect(d.sqlite.prepare("SELECT phase FROM sessions").get()?.phase).toBe("teach");
  expect(
    d.sqlite.prepare("SELECT parts FROM messages ORDER BY seq DESC LIMIT 1").get()?.parts,
  ).toContain("已讲细点不重复");
});

it("跳过的前置和已经独立完成的后续单元分开，跳过的内容续学仍可完成", async () => {
  const { propose, ctx } = setup();
  await propose([unit("a"), { ...unit("b"), required: ["a"] }]);
  const a = submit({ version: 1 }).arrangement;
  updateTask(d, a, (t) => {
    t.excluded = "skip";
  });
  advanceUnit(ctx, "a", "done");
  expect((await currentScope(ctx))?.state?.scope?.route?.details?.done).toEqual([]);
  advanceUnit(ctx, "b", "doing");
  advanceUnit(ctx, "b", "done");
  const next = studyContinuation(d, "s");
  expect(next).toMatchObject({ completed: ["b"], units: [{ unitId: "a", status: "skipped" }] });
  if (!next) throw new Error();
  expect(submit({ version: next.version, resume: next }).arrangement.active).toBe("a");
  expect(tasksFor(d, a.id).find((t) => t.unitId === "a")?.status).toBe("doing");
  advanceUnit(ctx, "a", "done");
  expect(studyContinuation(d, "s")).toBeUndefined();
});

it("题目讲解纠正错误推荐，四档仍可手动选择，solid 已预算正式检查题", async () => {
  const { propose } = setup("explain", "这道题怎么做");
  await propose([unit("q")]);
  const a = readArrangement(d, "s");
  expect(a).toMatchObject({ recommended: "solid", selected: "solid", confirmed: false });
  expect(a?.units[0]?.levels.solid.minutes.practice).toBeGreaterThan(0);
  expect(a?.units[0]?.levels.intro.minutes.practice).toBe(0);
  for (const depth of ["intro", "solid", "deep", "advanced"] as const)
    expect(preview({ version: 1, depth }).selected).toBe(depth);
});

it("材料只认本会话实际给过的路径，兼容旧搜索和旧阅读，受限时全部拒绝", async () => {
  const { ctx, propose } = setup();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "n3-material-")));
  try {
    await new SettingsRepo(d.db).set("notes.vaultPath", root);
    mkdirSync(join(root, "数学"));
    const paths = [
      "数学/老搜索.md",
      "数学/老阅读.md",
      "数学/新搜索.md",
      "数学/开场.md",
      "数学/单元.md",
    ];
    for (const p of paths)
      writeFileSync(join(root, p), p === "数学/单元.md" ? "单元证据" : "普通内容");
    const add = (n: number, role: string, parts: unknown[]) =>
      d.sqlite
        .prepare("INSERT INTO messages(id,session_id,seq,role,parts) VALUES (?,'s',?,?,?)")
        .run(`item${n}`, n, role, JSON.stringify(parts));
    add(1, "assistant", [
      { type: "tool_call", name: "notes_read", id: "r", input: { path: "数学/老阅读" } },
    ]);
    add(2, "tool", [
      {
        type: "tool_result",
        name: "notes_search",
        id: "s",
        output: JSON.stringify([{ path: paths[0], snippet: "旧" }]),
      },
      {
        type: "tool_result",
        name: "notes_read",
        id: "r",
        output: JSON.stringify({ 正文: "原文" }),
      },
      {
        type: "tool_result",
        name: "notes_search",
        id: "n",
        output: JSON.stringify({ status: "hit", blocks: [{ path: paths[2], body: "原句" }] }),
      },
    ]);
    const turn = new NoteTurn(d, "s", root, 0);
    const opening = turn.opening(
      JSON.stringify({ 笔记: [{ path: paths[3], version: "a", 重点: [] }] }),
      400,
    );
    add(3, "assistant", [{ type: "provider_message", message: {}, noteReceipt: opening.receipt }]);
    const u = { ...unit("唯一"), goal: "单元证据" };
    const a = {
      id: "a",
      units: [u],
      active: u.id,
      mode: "learn",
      confirmed: true,
      selected: "intro",
      done: [],
    } as unknown as NonNullable<ReturnType<typeof readArrangement>>;
    const delivery = turn.forUnit(a, "数学", 400);
    expect(delivery.text).toContain("单元证据");
    add(4, "assistant", [{ type: "provider_message", message: {}, noteReceipt: delivery.receipt }]);
    const next = new NoteTurn(d, "s", root, 5);
    expect(next.forUnit({ ...a, id: "b" }, "数学", 400).text).not.toContain("单元证据");
    await expect(propose([{ ...u, materials: ["数学/猜的.md"] }])).rejects.toThrow(/超出范围/);
    Object.assign(ctx, { allowNotes: false });
    await expect(propose([{ ...u, materials: paths }])).rejects.toThrow(/超出范围/);
    Object.assign(ctx, { allowNotes: true });
    await propose([{ ...u, materials: paths }]);
    expect(readArrangement(d, "s")?.units[0]?.materials).toEqual(paths);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function formal(card: string, key: string, difficulty: number) {
  const db = d.sqlite;
  db.prepare(
    "INSERT INTO questions(id,subject,source,type,stem) VALUES (?,'数学','习题','填空','合成')",
  ).run(key);
  db.prepare("INSERT INTO question_points VALUES (?,?,'tested',0,'ai')").run(key, point);
  db.prepare(
    "INSERT INTO answer_events(id,question_id,at,result,context,session_id,difficulty) VALUES (?,?,1000,'correct','quick','s',?)",
  ).run(key, key, difficulty);
  db.prepare(
    "INSERT INTO widgets(id,session_id,message_id,kind,status,payload,state,event_id,question_id) VALUES (?,'s','m','blank','answered',?,'{}',?,?)",
  ).run(key, JSON.stringify({ unitId: key, arrangementId: card }), key, key);
}
function taught(key: string, answer = false) {
  const a = readArrangement(d, "s");
  if (!a || a.active !== key) throw new Error("没有当前单元");
  updateTask(d, a, (t) => {
    t.teachingIds = ["m"];
    t.taught = [point];
    if (answer) t.answerIds = [key];
  });
}

it("按实际单元分开独立、只讲和增量，正式题订正、撤销和新错会重新计算", async () => {
  const { ctx, propose } = setup();
  await propose([
    unit("a"),
    { ...unit("b"), additions: { ...unit("b").additions, intro: "认图" } },
  ]);
  const a = submit({ version: 1 }).arrangement;
  formal(a.id, "a", 2);
  taught("a", true);
  advanceUnit(ctx, "a", "done");
  expect(completedLesson(d, "s", 3000)).toBeUndefined();
  expect(() => startFollowingLesson(d, "s", false, 3000)).toThrow("还没学完");
  advanceUnit(ctx, "b", "doing");
  taught("b");
  d.sqlite.exec(
    `INSERT INTO widgets(id,session_id,message_id,kind,status,payload,state) VALUES('step','s','m','blank','answered','{"unitId":"b","step":true}','{"result":"correct"}')`,
  );
  advanceUnit(ctx, "b", "done");
  const before = changes();
  const report = () => completedLesson(d, "s", 3000);
  expect(report()).toMatchObject({
    link: { depth: "intro", next: "solid" },
    independent: ["目标a"],
    taught: ["目标b"],
  });
  expect(studyContinuation(d, "s")).toBeUndefined();
  expect(finishedLessons(d)).toHaveLength(1);
  expect(changes()).toBe(before);
  d.sqlite.exec("UPDATE answer_events SET result='wrong' WHERE id='a'");
  expect(report()?.independent).toEqual([]);
  d.sqlite.exec("UPDATE answer_events SET result='correct' WHERE id='a'");
  expect(report()?.independent).toEqual(["目标a"]);
  d.sqlite.exec(
    "INSERT INTO answer_events(id,question_id,at,result,context) VALUES('later','a',2100,'wrong','quick')",
  );
  expect(report()?.independent).toEqual([]);
  d.sqlite.exec("DELETE FROM answer_events WHERE id='later'");
  const next = startFollowingLesson(d, "s", false, 3000).sessionId;
  const draft = readArrangement(d, next);
  expect(draft).toMatchObject({
    mode: "learn",
    selected: "solid",
    confirmed: false,
    previousLesson: { sessionId: "s" },
  });
  expect(draft?.units.map((u) => u.levels.solid.estimatedMinutes)).toEqual([6, 11]);
  expect(draft?.units[0]?.levels.solid.content).not.toContain("认符号");
  expect(draft?.units[1]?.levels.solid.content).toContain("认图");
  expect(
    previewArrangement(d, next, { version: 1, depth: "deep" }, 3000).units.map(
      (u) => u.levels.deep.estimatedMinutes,
    ),
  ).toEqual([13, 18]);
  expect(readArrangement(d, startFollowingLesson(d, "s", true, 3001).sessionId)?.mode).toBe(
    "refresh",
  );
  const brief = await studyBrief(
    d,
    next,
    [{ type: "text", text: "学行列式" }],
    3002,
    undefined,
    true,
    false,
  );
  expect(brief.length).toBeLessThanOrEqual(4800);
  expect(JSON.parse(brief).接着学).toMatchObject({
    学完: "intro",
    本次参考: "solid",
    不再重讲直接用: ["认符号"],
  });
  expect(
    JSON.parse(
      await studyBrief(d, next, [{ type: "text", text: "学函数" }], 3003, undefined, true, false),
    ).接着学,
  ).toBeUndefined();
  const result = submitArrangement(d, next, { version: 1 }, 3004).arrangement;
  expect(arrangementSummary(result)).toContain("做对就过");
  expect(studyDenial({ ...ctx, sessionId: next }, "ask_question", { pointIds: [point] })).toContain(
    "讲解",
  );
  const select = buildTools().find((t) => t.name === "next_question");
  if (!select) throw new Error("缺选题工具");
  expect((await select.run({ ...ctx, sessionId: next }, { pointId: point })).isError).toBe(true);
  advanceUnit({ ...ctx, sessionId: next }, "a", "done");
  advanceUnit({ ...ctx, sessionId: next }, "b", "doing");
  expect((await select.run({ ...ctx, sessionId: next }, { pointId: point })).output).toMatchObject({
    细点: [point],
  });
  expect(
    studyDenial({ ...ctx, sessionId: next }, "ask_question", { pointIds: [point] }),
  ).toBeUndefined();
  expect(
    studyDenial({ ...ctx, sessionId: next }, "ask_question", { pointIds: [point], step: true }),
  ).toContain("正式题");
});
it("切档只改未开始的目标，缺少实际档位、暂停和跳过不推断已学完", async () => {
  const { ctx, propose } = setup();
  await propose([unit("a"), unit("b")]);
  const a = submit({ version: 1 }).arrangement;
  formal(a.id, "a", 5);
  taught("a", true);
  submit({ version: a.version, depth: "advanced" });
  advanceUnit(ctx, "a", "done");
  advanceUnit(ctx, "b", "doing");
  taught("b");
  advanceUnit(ctx, "b", "done");
  expect(completedLesson(d, "s", 3000)?.link).toMatchObject({ depth: "intro", next: "solid" });
  expect(pointPriors(d, [point], 3000, "solid")[point]?.tier).toBe("likely");
  for (const [path, value] of [
    ["paused", "{}"],
    ["startedDepths", "{}"],
    ["skipped", '["a"]'],
  ] as const) {
    d.sqlite.exec("SAVEPOINT partial");
    d.sqlite
      .prepare("UPDATE widgets SET state=json_set(state,?,json(?)) WHERE id=?")
      .run(`$.arrangement.${path}`, value, a.id);
    expect(completedLesson(d, "s", 3000)).toBeUndefined();
    d.sqlite.exec("ROLLBACK TO partial; RELEASE partial");
  }
});
it("只有排过、没有讲过不算完成；综合学完可开综合训练", async () => {
  const { ctx, propose } = setup();
  await propose([unit("a")]);
  const a = submit({ version: 1, depth: "advanced" }).arrangement;
  advanceUnit(ctx, "a", "done");
  expect(completedLesson(d, "s", 3000)).toBeUndefined();
  d.sqlite
    .prepare(
      "UPDATE widgets SET state=json_set(state,'$.tasks[0].teachingIds',json_array('m')) WHERE id=?",
    )
    .run(a.id);
  expect(completedLesson(d, "s", 3000)?.link.next).toBeUndefined();
  expect(readArrangement(d, startFollowingLesson(d, "s", false, 3000).sessionId)).toMatchObject({
    mode: "challenge",
    selected: "advanced",
  });
});
it("同一道低难度题仅压缩入门，推荐档和切档分别估时", async () => {
  const { propose } = setup();
  formal("old", "a", 2);
  await propose([unit("a")]);
  const u = preview({ version: 1, depth: "solid" }).units[0];
  expect(u?.tiers).toEqual({ intro: "known", solid: "likely", deep: "likely", advanced: "likely" });
  expect(u && Object.values(u.levels).map((l) => l.estimatedMinutes)).toEqual([3, 15, 22, 30]);
});
