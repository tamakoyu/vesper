import { exactPoints, type StudyMode, type StudyUnitDraft } from "@vesper/core";
import { type Database, migrate, openDatabase } from "@vesper/db";
import { afterEach, expect, it } from "vitest";
import { listUnfinishedRoutes } from "./route-data.ts";
import { currentScope } from "./scope.ts";
import {
  arrangementCommand,
  previewArrangement,
  proposeStudy,
  readArrangement,
  submitArrangement,
} from "./study-arrangement.ts";
import { studyDenial } from "./study-flow.ts";
import { loadPlan } from "./tools.ts";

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
