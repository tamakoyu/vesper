import { exactPoints, type StudyMode, type StudyUnitDraft } from "@vesper/core";
import { migrate, openDatabase } from "@vesper/db";
import { beforeEach, describe, expect, it } from "vitest";
import {
  advanceUnit,
  arrangeGrading,
  arrangementCommand,
  pauseForPaper,
  proposeStudy,
  readArrangement,
  submitArrangement,
} from "./study-arrangement.ts";
import { studyDenial } from "./study-flow.ts";
import { recordTaskAnswer, tasksFor } from "./study-tasks.ts";
import { paceFactor, StudyTimer, studyTimeSummary, timerTarget } from "./study-time.ts";
import type { WidgetView } from "./types.ts";

const S = 1000;
const M = 60 * S;
const T0 = new Date("2026-12-01T09:00:00").getTime();

let at: number;
let database: ReturnType<typeof openDatabase>;
let timer: StudyTimer;
let changes: string[];
let enabled: boolean;

const make = () =>
  new StudyTimer({
    database,
    now: () => at,
    enabled: () => enabled,
    changed: (id) => changes.push(id),
    routeProgress: async () => ({ done: 3, total: 8 }),
  });

/** 每 15 秒走一次表，act 是每分钟做一次动静 */
async function pass(ms: number, act?: () => void) {
  const end = at + ms;
  let next = at + M;
  while (at < end) {
    at = Math.min(end, at + 15 * S);
    if (act && at >= next) {
      act();
      next += M;
    }
    await timer.tick();
  }
}
const seconds = (id = "s") => timer.state(id)?.seconds;
const rows = () =>
  database.sqlite
    .prepare("SELECT session_id, seconds, phase, node_id FROM study_time ORDER BY started_at")
    .all();
const widget = (id: string, status = "open") =>
  database.sqlite
    .prepare(
      "INSERT INTO widgets(id,session_id,message_id,kind,payload,status,created_at) VALUES (?,'s','m','choice','{}',?,?)",
    )
    .run(id, status, at);

beforeEach(() => {
  at = T0;
  changes = [];
  enabled = true;
  database = openDatabase(":memory:");
  migrate(database.sqlite);
  database.sqlite
    .prepare(
      "INSERT INTO sessions(id,title,subject,phase,setup,updated_at) VALUES ('s','学','数学','teach',?,?)",
    )
    .run(JSON.stringify({ kind: "chapter-study", depth: "solid", minutes: 30 }), at);
  timer = make();
});

const input = () => timer.activity("s", "mac", "input");

describe("计时", () => {
  it("发消息才开始，只打开不走；手动暂停不自动继续", async () => {
    timer.activity("s", "mac", "view");
    await pass(3 * M, input);
    expect(timer.state("s")).toMatchObject({ running: false, paused: "off", seconds: 0 });
    timer.start("s");
    await pass(3 * M, input);
    expect(seconds()).toBe(180);
    timer.set("s", "pause");
    await pass(10 * M, input);
    expect(timer.state("s")).toMatchObject({ paused: "manual", seconds: 180 });
    timer.set("s", "resume");
    await pass(M, input);
    expect(seconds()).toBe(240);
    // 忘了点继续就发消息、作答：自动走
    timer.set("s", "pause");
    timer.start("s");
    expect(timer.state("s")?.running).toBe(true);
  });

  it("没动静自动停，只算动静之后一分钟；回来提示离开多久，能算进去", async () => {
    timer.activity("s", "mac", "view");
    timer.start("s");
    await pass(2 * M, input);
    await pass(20 * M);
    expect(timer.state("s")).toMatchObject({ paused: "idle", seconds: 180 });
    input();
    expect(timer.state("s")).toMatchObject({ running: true, awaySeconds: 19 * 60 });
    timer.set("s", "reclaim");
    expect(timer.state("s")).toMatchObject({ seconds: 180 + 19 * 60, awaySeconds: 0 });
    timer.set("s", "reclaim");
    expect(seconds()).toBe(180 + 19 * 60);
  });

  it("有题开着等 15 分钟", async () => {
    timer.activity("s", "mac", "view");
    timer.start("s");
    widget("w");
    await pass(14 * M);
    expect(timer.state("s")).toMatchObject({ running: true, seconds: 14 * 60 });
    await pass(2 * M);
    expect(timer.state("s")?.paused).toBe("idle");
  });

  it("两端都离开才停；夕星在回复时不停", async () => {
    timer.activity("s", "mac", "view");
    timer.activity("s", "ipad", "view");
    timer.start("s");
    timer.activity("s", "mac", "hidden");
    await pass(M, () => timer.activity("s", "ipad", "input"));
    expect(timer.state("s")?.running).toBe(true);
    timer.busy("s", true);
    timer.disconnect("ipad");
    expect(timer.state("s")?.running).toBe(true);
    timer.busy("s", false);
    expect(timer.state("s")?.paused).toBe("away");
    timer.activity("s", "mac", "view");
    expect(timer.state("s")?.running).toBe(true);
  });

  it("电脑睡了不算；换阶段和节点切段；重启后接着累计", async () => {
    timer.activity("s", "mac", "view");
    timer.start("s");
    await pass(2 * M, input);
    at += 40 * M;
    await timer.tick();
    expect(timer.state("s")).toMatchObject({ paused: "away", seconds: 120 });
    input();
    database.sqlite.exec("UPDATE sessions SET phase='practice'");
    await pass(M, input);
    timer.flush();
    expect(rows().map((r) => r.phase)).toEqual(["teach", "teach", "practice"]);
    const total = seconds();
    timer = make();
    expect(seconds()).toBe(total);
    expect(Object.values(studyTimeSummary(database, T0 - M, at + M).days)).toEqual([total]);
  });

  it("空闲回退撤销跨午夜和换阶段的暂记；补记按真实离开区间分天", async () => {
    const midnight = new Date(T0);
    midnight.setHours(24, 0, 0, 0);
    at = midnight.getTime() - 2 * M;
    timer.activity("s", "mac", "view");
    timer.start("s");
    await pass(90 * S);
    database.sqlite.exec("UPDATE sessions SET phase='practice'");
    await pass(4 * M);
    expect(timer.state("s")).toMatchObject({ paused: "idle", seconds: 60 });
    expect(rows()).toMatchObject([{ seconds: 60, phase: "teach" }]);
    input();
    const returnAt = at;
    await pass(30 * S);
    timer.set("s", "reclaim");
    timer.flush();
    expect(Object.values(studyTimeSummary(database, T0, at + M).days)).toEqual([120, 240]);
    expect(
      database.sqlite
        .prepare(
          "SELECT ended_at FROM study_time WHERE started_at < ? ORDER BY ended_at DESC LIMIT 1",
        )
        .get(returnAt)?.ended_at,
    ).toBe(returnAt);
    expect(make().state("s")?.seconds).toBe(seconds());
  });

  it("睡眠跨过空闲阈值时也撤回睡眠前的暂记", async () => {
    timer.activity("s", "mac", "view");
    timer.start("s");
    await pass(4 * M);
    expect(seconds()).toBe(240);
    at += 2 * M;
    await timer.tick();
    expect(timer.state("s")).toMatchObject({ paused: "away", seconds: 60 });
    expect(rows()).toMatchObject([{ seconds: 60 }]);
  });

  it("时钟往回拨不重复计算；精确在午夜按天切段", async () => {
    const midnight = new Date(T0);
    midnight.setHours(24, 0, 0, 0);
    at = midnight.getTime() - 20 * S;
    timer.activity("s", "mac", "view");
    timer.start("s");
    await pass(10 * S);
    at -= 30 * S;
    expect(seconds()).toBe(10);
    await pass(30 * S);
    expect(seconds()).toBe(10);
    await pass(17 * S);
    timer.flush();
    expect(Object.values(studyTimeSummary(database, T0, at + M).days)).toEqual([20, 7]);
  });

  it("同一个连接看主线和支线，两个回复各自结束；删支线清掉可见性", async () => {
    database.sqlite.exec(
      "INSERT INTO sessions(id,title,parent_id,updated_at) VALUES ('b','支线','s',1)",
    );
    timer.activity("s", "mac", "view");
    timer.activity("b", "mac", "view");
    timer.start("s");
    timer.busy("s", true);
    timer.busy("b", true);
    timer.activity("s", "mac", "leave");
    timer.busy("s", false);
    await pass(M);
    expect(timer.state("s")).toMatchObject({ running: true, seconds: 60 });
    timer.busy("b", false);
    expect(timer.state("s")?.running).toBe(true);
    database.sqlite.exec("UPDATE sessions SET archived_from='deleted' WHERE id='b'");
    timer.forget(["b"]);
    expect(timer.state("s")?.paused).toBe("away");
    timer.activity("s", "new-mac", "view");
    expect(timer.state("s")?.running).toBe(true);
  });

  it("补记过期会发状态；关掉期间的时长和旧题不会带回", async () => {
    timer.activity("s", "mac", "view");
    timer.start("s");
    await pass(20 * S);
    timer.disconnect("mac");
    await pass(3 * M);
    timer.activity("s", "mac-new", "view");
    expect(timer.state("s")?.awaySeconds).toBe(180);
    timer.questionShown("s", "w");
    await pass(11 * M, () => timer.activity("s", "mac-new", "input"));
    expect(timer.state("s")?.awaySeconds).toBe(0);
    timer.flush();
    timer.reset();
    enabled = false;
    expect(timer.questionTime("w")).toBeUndefined();
    expect(timer.firstNote()).toBeUndefined();
    const saved = make();
    await pass(10 * M);
    enabled = true;
    expect(timer.state("s")).toMatchObject({ paused: "off", seconds: saved.state("s")?.seconds });
    expect(timer.questionTime("w")).toBeUndefined();
  });

  it("iPad 笔迹从自动暂停恢复，手动暂停的状态继续保留；已关闭的题释放起点", async () => {
    timer.activity("s", "ipad", "view");
    timer.start("s");
    widget("paper");
    timer.questionShown("s", "paper");
    await pass(16 * M);
    expect(timer.state("s")?.paused).toBe("idle");
    timer.paperInput("s");
    expect(timer.state("s")).toMatchObject({ running: true, awaySeconds: 15 * 60 });
    expect(timer.questionTime("paper")).toBe(M);
    timer.set("s", "pause");
    timer.paperInput("s");
    expect(timer.state("s")?.paused).toBe("manual");
    database.sqlite.exec("UPDATE widgets SET status='expired' WHERE id='paper'");
    await timer.tick();
    expect(timer.questionTime("paper")).toBeUndefined();
  });

  it("关掉、存档、支线", async () => {
    database.sqlite.exec(`INSERT INTO sessions(id,title,parent_id,updated_at) VALUES ('b','支线','s',1);
      INSERT INTO sessions(id,title,archived_from,updated_at) VALUES ('a','存档','x',1)`);
    timer.activity("b", "mac", "view");
    timer.start("b");
    await pass(M, () => timer.activity("b", "mac", "input"));
    expect(seconds("s")).toBe(60);
    expect(timer.state("a")).toBeNull();
    enabled = false;
    expect(timer.state("s")).toBeNull();
    expect(await timer.note("s")).toBeUndefined();
  });
});

describe("到时间", () => {
  it("题答完、回完才出，同一目标只出一次，再学之后重新算", async () => {
    timer.activity("s", "mac", "view");
    timer.start("s");
    widget("w");
    await pass(31 * M, input);
    expect(timer.state("s")).toMatchObject({
      paused: "target",
      running: false,
      seconds: 1800,
      due: null,
    });
    expect(rows()).toMatchObject([{ seconds: 1800 }]);
    expect(make().state("s")).toMatchObject({ paused: "target", seconds: 1800 });
    timer.start("s"); // 提交这道题也不重新走表
    expect(timer.state("s")?.running).toBe(false);
    database.sqlite.exec("UPDATE widgets SET status='answered'");
    timer.busy("s", true);
    await timer.tick();
    expect(timer.state("s")?.due).toBeNull();
    timer.busy("s", false);
    await timer.tick();
    expect(timer.state("s")?.due).toMatchObject({
      kind: "time",
      targetMinutes: 30,
      done: 3,
      total: 8,
    });
    timer.dismiss("s");
    await pass(5 * M, input);
    expect(timer.state("s")?.due).toBeNull();
    expect(seconds()).toBe(1800);
    expect(timer.extend("s", 15)).toBe(45);
    expect(timer.state("s")).toMatchObject({ seconds: 1800, running: true });
    at += 7 * S;
    expect(seconds()).toBe(1807);
    await pass(14 * M, input);
    expect(timer.state("s")?.due).toBeNull();
    await pass(2 * M, input);
    expect(timer.state("s")?.due).toMatchObject({ kind: "time", targetMinutes: 45 });
  });

  it("跨过目标的检查按目标秒落库，结算回合和后续操作保持停止", async () => {
    database.sqlite.exec(`UPDATE sessions SET setup = '{"minutes":1}'`);
    timer.activity("s", "mac", "view");
    timer.start("s");
    at += 67 * S;
    await timer.tick();
    expect(timer.state("s")?.due?.kind).toBe("time");
    expect(database.sqlite.prepare("SELECT ended_at FROM study_time").get()?.ended_at).toBe(T0 + M);
    timer.dismiss("s");
    database.sqlite.exec("UPDATE sessions SET phase='settle'");
    timer.busy("s", true);
    await pass(2 * M, input);
    timer.busy("s", false);
    timer.set("s", "resume");
    timer.start("s");
    await pass(M, input);
    expect(timer.state("s")).toMatchObject({ running: false, seconds: 60, due: null });
    expect(rows()).toMatchObject([{ seconds: 60 }]);
  });

  it("不限继续累计；历史会话超出的有效用时保留并从原累计加时", async () => {
    database.sqlite.exec(`UPDATE sessions SET setup = '{"minutes":null}'`);
    timer.activity("s", "mac", "view");
    timer.start("s");
    await pass(36 * M, input);
    expect(timer.state("s")).toMatchObject({ running: true, seconds: 2160, due: null });
    database.sqlite.exec(`UPDATE sessions SET setup = '{"minutes":30}'`);
    await timer.tick();
    expect(timer.state("s")).toMatchObject({ paused: "target", seconds: 2160 });
    expect(timer.extend("s", 15)).toBe(51);
  });

  it("暂记到点后仍可跨午夜回退，补记也只记到目标", async () => {
    database.sqlite.exec(`UPDATE sessions SET setup = '{"minutes":2}'`);
    const midnight = new Date(T0);
    midnight.setHours(24, 0, 0, 0);
    at = midnight.getTime() - 90 * S;
    timer.activity("s", "mac", "view");
    timer.start("s");
    await pass(4 * M);
    expect(timer.state("s")).toMatchObject({ paused: "target", seconds: 120, due: null });
    await pass(M);
    expect(timer.state("s")).toMatchObject({ paused: "idle", seconds: 60, due: null });
    input();
    timer.set("s", "reclaim");
    await pass(M, input);
    expect(timer.state("s")).toMatchObject({ paused: "target", seconds: 120, awaySeconds: 0 });
    expect(Object.values(studyTimeSummary(database, T0, at).days)).toEqual([90, 30]);
  });

  it("暂记的空闲时间不会触发到时；目标调低后仍可提示不同目标", async () => {
    database.sqlite.exec(`UPDATE sessions SET setup = '{"minutes":2}' WHERE id='s'`);
    timer.activity("s", "mac", "view");
    timer.start("s");
    await pass(4 * M);
    expect(timer.state("s")?.due).toBeNull();
    input();
    await timer.tick();
    expect(timer.state("s")?.due?.targetMinutes).toBe(2);
    database.sqlite.exec(`UPDATE sessions SET setup = '{"minutes":1}' WHERE id='s'`);
    expect(timer.state("s")?.due).toBeNull();
    await timer.tick();
    expect(timer.state("s")?.due?.targetMinutes).toBe(1);
    database.sqlite.exec(`UPDATE sessions SET setup = '{"minutes":2}' WHERE id='s'`);
    await timer.tick();
    expect(timer.state("s")?.due).toBeNull();
  });

  it("异步检查到时期间删除后不补写提醒和旧时长", async () => {
    let release: (() => void) | undefined;
    timer = new StudyTimer({
      database,
      now: () => at,
      enabled: () => enabled,
      routeProgress: () =>
        new Promise((resolve) => {
          release = () => resolve({ done: 1, total: 1 });
        }),
    });
    database.sqlite.exec(`UPDATE sessions SET setup = '{"minutes":1}' WHERE id='s'`);
    timer.activity("s", "mac", "view");
    timer.start("s");
    at += M;
    input();
    const pending = timer.checkDue("s");
    expect(release).toBeTypeOf("function");
    database.sqlite.exec(
      "DELETE FROM study_time; UPDATE sessions SET archived_from='deleted',timer=NULL WHERE id='s'",
    );
    timer.forget(["s"]);
    release?.();
    await pending;
    await timer.tick();
    expect(rows()).toEqual([]);
    expect(
      database.sqlite.prepare("SELECT timer FROM sessions WHERE id='s'").get()?.timer,
    ).toBeNull();
  });

  it("计划提前学完提示一次；不限不提示", async () => {
    database.sqlite.exec(`INSERT INTO plans(id,session_id,title,created_at,updated_at) VALUES ('p','s','计划',1,1);
      INSERT INTO plan_nodes(id,plan_id,label,status,ord) VALUES ('n','p','点','done',0)`);
    timer.activity("s", "mac", "view");
    timer.start("s");
    await pass(5 * M, input);
    expect(timer.state("s")?.due).toMatchObject({ kind: "early", spareMinutes: 30 });
    timer.dismiss("s");
    await pass(M, input);
    expect(timer.state("s")?.due).toBeNull();
    expect(timerTarget({ minutes: null }, null, true)).toBeNull();
    expect(timerTarget(null, { extra: 30 }, true)).toBe(90);
    expect(timerTarget(null, null, false)).toBeNull();
  });
});

describe("给模型的时间行、用时和速度", () => {
  it("写已学、进度、当前节点和这题用时", async () => {
    database.sqlite.exec(`INSERT INTO plans(id,session_id,title,created_at,updated_at) VALUES ('p','s','计划',1,1);
      INSERT INTO plan_nodes(id,plan_id,label,point_ids,status,ord) VALUES ('n','p','换元法','["x"]','doing',0)`);
    expect(await timer.note("s")).toBeUndefined();
    timer.activity("s", "mac", "view");
    timer.start("s");
    await pass(6 * M, input);
    widget("w");
    timer.questionShown("s", "w");
    await pass(4 * M, input);
    expect(timer.questionTime("w")).toBe(4 * M);
    expect(await timer.note("s", 4 * M)).toBe(
      "〔已学 10 / 30 分钟；这次 3 / 8 个点；当前「换元法」用了 10 分，预估 12；这题用时 4 分〕",
    );
    expect(timer.questionTime("没出现过")).toBeUndefined();
  });

  it("速度取最近节点的中位数，满 5 个才用", () => {
    database.sqlite.exec(
      "INSERT INTO plans(id,session_id,title,created_at,updated_at) VALUES ('p','s','计划',1,1)",
    );
    const node = (i: number, minutes: number) => {
      database.sqlite
        .prepare(
          "INSERT INTO plan_nodes(id,plan_id,label,point_ids,status,ord) VALUES (?,'p','点','[\"x\"]','done',?)",
        )
        .run(`n${i}`, i);
      database.sqlite
        .prepare("INSERT INTO study_time VALUES (?,'s',?,?,?,'teach',?)")
        .run(`t${i}`, T0 + i, T0 + i + 1, minutes * 60, `n${i}`);
    };
    for (const i of [1, 2, 3, 4]) node(i, 18);
    expect(paceFactor(database, "数学", "chapter-study")).toBe(1);
    node(5, 6);
    expect(paceFactor(database, "数学", "chapter-study")).toBe(1.5);
    expect(paceFactor(database, "数学", "chapter-review")).toBe(1);
    expect(paceFactor(database, "408", "chapter-study")).toBe(1);
  });
});

describe("确认学习安排后的计时", () => {
  const ctx = () => ({ database, sessionId: "s", messageId: "m", emit: () => {}, now: () => at });
  function enable(mode: StudyMode, text: string) {
    database.sqlite
      .prepare("UPDATE sessions SET setup=? WHERE id='s'")
      .run(JSON.stringify({ version: 2, mode }));
    database.sqlite
      .prepare(
        "INSERT INTO messages(id,session_id,seq,role,parts,created_at) VALUES('m','s',0,'user',?,?)",
      )
      .run(
        JSON.stringify([
          { type: "text", text },
          { type: "command", name: arrangementCommand, text: "" },
        ]),
        at,
      );
    timer.start("s");
    timer.activity("s", "mac", "view");
  }
  const current = () => {
    const a = readArrangement(database, "s");
    if (!a) throw new Error("缺少安排");
    return a;
  };
  function submit(minutes?: number, depth?: "solid", probe?: "none") {
    timer.checkpoint("s");
    const { arrangement } = submitArrangement(
      database,
      "s",
      {
        version: current().version,
        ...(minutes ? { minutes } : {}),
        ...(depth ? { depth } : {}),
        ...(probe ? { probe } : {}),
      },
      at,
    );
    timer.locationChanged("s");
    return arrangement;
  }
  async function propose(count: number, mode: StudyMode = "learn", text = "开始学") {
    enable(mode, text);
    const pointIds = exactPoints("数学", ["行列式的概念", "行列式的基本性质"]).map((p) => p.id);
    const units = Array.from(
      { length: count },
      (_, i): StudyUnitDraft => ({
        id: `u${i}`,
        goal: `目标${i}`,
        kind: mode === "practice" ? "question" : "lesson",
        pointIds,
        leaves: [...new Set(pointIds.map((p) => p.split("#")[0] ?? ""))],
        materials: ["原话"],
        required: [],
        optional: [],
        completion: "独立完成",
        additions: { intro: "理解", solid: "练习", deep: "变式", advanced: "综合" },
        ...(mode === "practice" ? { exercise: { type: "essay" } } : {}),
      }),
    );
    await proposeStudy.run(ctx(), {
      mode,
      title: "安排",
      reason: "合成单元",
      recommended: "intro",
      units,
    });
    timer.locationChanged("s");
  }
  function move(key: string, status = "done") {
    timer.checkpoint("s");
    const result = advanceUnit(ctx(), key, status);
    timer.locationChanged("s");
    return result;
  }
  const tasks = () => tasksFor(database, current().id);
  const answer = (id: string): WidgetView => ({
    id,
    kind: "choice",
    messageId: "m",
    questionId: null,
    eventId: id,
    status: "answered",
    payload: { stem: "合成题" },
    state: {},
  });
  it("等待十分钟，发话、手动继续、两端操作和支线都不能启动，确认后共用一张表", async () => {
    await propose(3);
    database.sqlite.exec(
      "INSERT INTO sessions(id,title,parent_id,updated_at) VALUES('b','支线','s',1)",
    );
    timer.activity("s", "ipad", "view");
    await pass(10 * M, () => {
      input();
      timer.start("b");
      timer.paperInput("s");
      timer.set("s", "resume");
    });
    expect(timer.state("s")).toMatchObject({
      paused: "waiting",
      seconds: 0,
      targetMinutes: null,
      awaySeconds: 0,
    });
    expect(await timer.note("s")).toBeUndefined();
    expect(rows()).toEqual([]);
    submit(30);
    timer.activity("s", "mac", "leave");
    await pass(2 * M, () => timer.paperInput("s"));
    timer.set("s", "pause");
    await pass(3 * M, () => timer.paperInput("s"));
    expect(seconds()).toBe(120);
    timer.set("s", "resume");
    at += 2 * M;
    expect(timer.state("s")).toMatchObject({ paused: "away", seconds: 120 });
    timer.paperInput("s");
    await pass(M);
    timer.disconnect("ipad");
    expect(timer.state("s")).toMatchObject({ paused: "away", seconds: 180 });
  });
  it("直接开始，跨午夜切段、改短时间和改档保留原始估时，重复完成只记一次", async () => {
    at = new Date("2026-12-01T23:59:00").getTime();
    await propose(4, "learn", "直接开始");
    await pass(2 * M, input);
    const a = submit(6, "solid");
    expect(a.targetMinutes).toBe(6);
    expect(a.levels.solid.now).toEqual(["u0"]);
    expect(tasks()[0]).toMatchObject({ baseSeconds: 540, estimatedSeconds: 540, status: "doing" });
    expect(await timer.note("s")).toContain("用了 2 分，预估 9");
    await pass(M, input);
    move("u0");
    move("u0");
    expect(tasks()).toHaveLength(1);
    expect(tasks()[0]).toMatchObject({ status: "done", actualSeconds: 180, baseSeconds: 540 });
    expect(rows().map((r) => r.seconds)).toEqual([60, 120]);
    expect(() => move("u1", "doing")).toThrow(/完整单元/);
  });
  it("超出 1.5 倍只提醒一次，重估不改正在学的任务，剩余不足不开新单元", async () => {
    await propose(5);
    submit(30);
    await pass(13.5 * M, input);
    expect(await timer.note("s")).not.toContain("超时");
    await pass(15 * S);
    expect(await timer.note("s")).toContain("本单元超时");
    expect(current().levels.intro.now).toEqual(["u0", "u1"]);
    expect(current().levels.intro.later).toEqual(["u2", "u3", "u4"]);
    expect(await timer.note("s")).not.toContain("超时");
    await pass(5 * M, input);
    expect(move("u0")).toContain("收尾");
    expect(studyDenial(ctx(), "ask_question", {})).toContain("没有可开始的完整单元");
    expect(current().levels.intro.now).toEqual([]);
    expect(() => move("u1", "doing")).toThrow(/完整单元/);
    expect(timer.extend("s", 15)).toBe(45);
    expect(current().levels.intro.now).toEqual(["u1", "u2"]);
    move("u1", "doing");
    expect(tasks()[1]).toMatchObject({ status: "doing", actualSeconds: 0 });
  });
  it.each([1, 2])("提前用 %i 分钟学完首项，扣除收尾后只补装得下的完整单元", async (minutes) => {
    await propose(4);
    submit(30);
    await pass(minutes * M, input);
    move("u0");
    move("u1", "doing");
    await pass(8 * M, input);
    move("u1");
    expect(current().levels.intro.now).toEqual(minutes === 1 ? ["u2", "u3"] : ["u2"]);
    expect(timer.state("s")?.targetMinutes).toBe(30);
  });
  it("明确限定题量不补，删掉章节路线和计划仍可提前收尾和加时", async () => {
    await propose(4, "practice", "只练四道");
    const a = submit(27);
    expect(a.levels.intro.now).toHaveLength(2);
    database.sqlite.exec("DELETE FROM plans; DELETE FROM widgets WHERE kind='scope'");
    expect(submit(27).active).toBe("u0");
    expect(database.sqlite.prepare("SELECT count(*) n FROM plans").get()?.n).toBe(0);
    await pass(M, input);
    move("u0");
    expect(current().levels.intro.now).toEqual(["u1"]);
    move("u1", "doing");
    await pass(M, input);
    move("u1");
    await timer.tick();
    expect(timer.state("s")?.due).toMatchObject({
      kind: "early",
      done: 2,
      total: 2,
      hasLater: false,
    });
    expect(timer.extend("s", 15)).toBe(36);
    expect(current().levels.intro.now).toEqual(["u2", "u3"]);
    expect(tasks().map((t) => t.actualSeconds)).toEqual([60, 60]);
  });
  it.each(["refresh", "practice", "challenge"] as const)(
    "%s 等安排不走表，缩短目标后到点只扣有效用时",
    async (mode) => {
      await propose(3, mode);
      await pass(2 * M, input);
      expect(seconds()).toBe(0);
      submit(30, "solid", mode === "refresh" ? "none" : undefined);
      await pass(M, input);
      const a = submit(5);
      expect(a.targetMinutes).toBe(5);
      await pass(5 * M, input);
      await timer.checkDue("s");
      expect(timer.state("s")).toMatchObject({
        seconds: 300,
        paused: "target",
        due: { kind: "time", targetMinutes: 5 },
      });
    },
  );
  it("查漏中缩到排不下完整单元，保留后续单元和已用时间，收尾不再叠到点卡", async () => {
    await propose(3, "refresh");
    submit(30, "solid");
    expect(database.sqlite.prepare("SELECT phase FROM sessions WHERE id='s'").get()?.phase).toBe(
      "diagnose",
    );
    await pass(M, input);
    const a = submit(5);
    expect(a.levels.solid).toMatchObject({
      now: [],
      later: ["u0", "u1", "u2"],
      probe: { count: 0 },
    });
    expect(seconds()).toBe(60);
    expect(a.targetMinutes).toBe(3);
    expect(database.sqlite.prepare("SELECT phase FROM sessions WHERE id='s'").get()?.phase).toBe(
      "settle",
    );
    await pass(5 * M, input);
    await timer.checkDue("s");
    expect(timer.state("s")).toMatchObject({ seconds: 180, paused: "target", due: null });
  });
  it.each(["learn", "refresh", "practice", "challenge", "explain", "paper-review"] as const)(
    "%s 到点重开仍可调出到点卡，加时后不计离开时间",
    async (mode) => {
      if (mode === "paper-review") {
        enable(mode, "请批改讲评");
        arrangeGrading(ctx(), { ...answer("paper"), kind: "grading" }, [
          { no: "1", type: "填空", result: "wrong", errorType: "概念" },
        ]);
      } else await propose(1, mode);
      const a = submit(30, "solid", mode === "refresh" ? "none" : undefined);
      const target = a.targetMinutes ?? 0;
      expect(target).toBeGreaterThan(0);
      await pass(target * M, input);
      await timer.checkDue("s");
      expect(timer.state("s")?.due?.kind).toBe("time");
      timer.flush();
      at += 8 * 60 * M;
      timer = make();
      timer.activity("s", "ipad", "view");
      expect(timer.state("s")).toMatchObject({ seconds: target * 60, paused: "target" });
      await timer.checkDue("s", true);
      expect(timer.state("s")?.due).toMatchObject({ targetMinutes: target, kind: "time" });
      expect(timer.extend("s", 15)).toBe(target + 15);
      await pass(M, input);
      expect(timer.state("s")).toMatchObject({
        seconds: target * 60 + 60,
        running: true,
        due: null,
      });
    },
  );
  it("原题到点有题未答，交卷和回复结束后出卡，延长从已用时间算", async () => {
    await propose(1, "explain", "只讲这道");
    database.sqlite.exec("DELETE FROM plans; DELETE FROM widgets WHERE kind='scope'");
    widget("q");
    await pass(15 * M, input);
    expect(timer.state("s")).toMatchObject({ seconds: 840, paused: "target", due: null });
    timer.busy("s", true);
    database.sqlite.exec("UPDATE widgets SET status='answered' WHERE id='q'");
    await timer.checkDue("s");
    expect(timer.state("s")?.due).toBeNull();
    timer.busy("s", false);
    await timer.checkDue("s");
    expect(timer.state("s")?.due?.kind).toBe("time");
    expect(timer.extend("s", 15)).toBe(29);
    await pass(M, input);
    expect(seconds()).toBe(900);
  });
  it("插卷不让暂停中的原题挡住讲评到点，接回原题扣掉讲评用时", async () => {
    await propose(2, "learn", "直接开始");
    const route = current().routeId ?? "";
    database.sqlite
      .prepare("UPDATE widgets SET state=json_set(state,'$.scope.marks.test','weak') WHERE id=?")
      .run(route);
    widget("original");
    database.sqlite
      .prepare(
        "UPDATE widgets SET payload=json_set(payload,'$.arrangementId',?) WHERE id='original'",
      )
      .run(current().id);
    timer.questionShown("s", "original");
    await pass(M, input);
    timer.checkpoint("s");
    database.sqlite
      .prepare(
        "INSERT INTO messages(id,session_id,seq,role,parts,created_at) VALUES('paper','s',1,'user','[]',?)",
      )
      .run(at);
    pauseForPaper(database, "s", "批改新试卷", "paper", at);
    timer.locationChanged("s");
    arrangeGrading(ctx(), { ...answer("paper"), kind: "grading" }, [
      { no: "1", type: "填空", result: "wrong", errorType: "概念" },
    ]);
    const paper = submit(30);
    const target = paper.targetMinutes ?? 0;
    expect(target).toBeGreaterThan(0);
    await pass(target * M, input);
    await timer.checkDue("s");
    expect.soft(timer.state("s")?.due?.kind).toBe("time");
    submitArrangement(database, "s", { version: current().version, restore: true }, at);
    timer.locationChanged("s");
    await pass(M, input);
    expect(seconds()).toBe(120);
    expect
      .soft(
        database.sqlite
          .prepare("SELECT state->>'$.scope.marks.test' mark FROM widgets WHERE id=?")
          .get(current().routeId ?? "")?.mark,
      )
      .toBe("weak");
    expect(timer.questionTime("original")).toBe(2 * M);
  });

  it("临时判卷等待与选卡不入账，讲评独立起表，恢复原安排不重复计时", async () => {
    await propose(2, "learn", "直接开始");
    await pass(3 * M, input);
    timer.checkpoint("s");
    database.sqlite
      .prepare(
        "INSERT INTO messages(id,session_id,seq,role,parts,created_at) VALUES('paper','s',1,'user','[]',?)",
      )
      .run(at);
    expect(pauseForPaper(database, "s", "这份新试卷帮我批改", "paper", at)).toBe(true);
    timer.locationChanged("s");
    await pass(2 * M, input);
    arrangeGrading(ctx(), { ...answer("paper"), kind: "grading" }, [
      { no: "1", type: "填空", result: "wrong", errorType: "概念" },
    ]);
    expect(current().gradingWaitMs).toBe(2 * M);
    await pass(10 * M, input);
    submit();
    expect(seconds()).toBe(0);
    await pass(2 * M, input);
    move(current().active ?? "");
    expect(tasks()[0]?.actualSeconds).toBe(120);
    submitArrangement(database, "s", { version: current().version, restore: true }, at);
    timer.locationChanged("s");
    expect(seconds()).toBe(180);
    await pass(M, input);
    timer.flush();
    expect(studyTimeSummary(database, T0, at).total).toBe(360);
    expect(seconds()).toBe(240);
  });
  it("多细点只出一个样本，跳过、秒选不会、关表和未完成均排除", async () => {
    await propose(9);
    submit();
    for (let i = 0; i < 9; i++) {
      const key = `u${i}`;
      if (i) move(key, "doing");
      if (i === 0)
        recordTaskAnswer(database, current(), { ...answer(key), state: { skipped: true } }, 2000);
      if (i === 1)
        recordTaskAnswer(database, current(), { ...answer(key), state: { unknown: true } }, 2000);
      await pass(3 * M, input);
      if (i === 2) {
        timer.reset();
        timer.start("s");
      }
      if (i < 8) move(key);
      expect(paceFactor(database, "数学", "learn")).toBe(i < 7 ? 1 : 0.5);
    }
    expect(
      tasks()
        .map((t) => t.excluded)
        .slice(0, 3),
    ).toEqual(["skip", "instant", "off"]);
    expect(tasks()[8]?.status).toBe("doing");
    expect(paceFactor(database, "408", "learn")).toBe(1);
    expect(paceFactor(database, "数学", "practice")).toBe(0.5);
  });

  it("按本情况、相近情况、同科回退，速度只乘一次，历史分母不随设置变化", async () => {
    const db = database.sqlite;
    db.exec(`INSERT INTO sessions(id,title,subject,updated_at) VALUES ('old','历史','数学',0);
    INSERT INTO messages(id,session_id,seq,role,parts) VALUES ('old-m','old',0,'user','[]')`);
    const samples = (mode: StudyMode, ratios: number[]) => {
      const tasks = ratios.map((ratio, i) => ({
        unitId: String(i),
        status: "done",
        baseSeconds: 120,
        actualSeconds: 120 * ratio,
        finishedAt: i + 1,
      }));
      db.prepare(
        "INSERT INTO widgets(id,session_id,message_id,kind,payload,state,status) VALUES(?,'old','old-m','arrangement','{}',?,'answered')",
      ).run(mode, JSON.stringify({ arrangement: { mode }, tasks }));
    };
    samples("practice", [3, 3, 3, 3, 3]);
    expect(paceFactor(database, "数学", "learn")).toBe(2);
    samples("explain", [0.75, 0.75, 0.75, 0.75, 0.75]);
    expect(paceFactor(database, "数学", "learn")).toBe(0.75);
    samples("learn", [1, 1.25, 1.25, 1.75, 2, 4]);
    expect(paceFactor(database, "数学", "learn")).toBe(1.5);
    await propose(2);
    submit(60);
    expect(tasks()[0]).toMatchObject({ baseSeconds: 540, estimatedSeconds: 810 });
    await pass(2 * M, input);
    submit(20, "solid");
    expect(tasks()[0]).toMatchObject({ baseSeconds: 540, estimatedSeconds: 810 });
    expect(await timer.note("s")).toContain("预估 14");
    move("u0");
    db.exec("UPDATE sessions SET setup=NULL");
    expect(paceFactor(database, "数学", "learn")).toBe(1.25);
  });
  it("从测底转入讲解不再分配一次测底，空闲回退后按实际秒数完成", async () => {
    await propose(5, "refresh");
    const a = submit(60, "solid");
    expect(a.levels.solid.probe.count).toBeGreaterThan(0);
    await pass(2 * M, input);
    database.sqlite.exec("UPDATE sessions SET phase='teach'");
    timer.locationChanged("s");
    move("u0", "doing");
    expect(current().levels.solid.probe.count).toBe(0);
    await pass(5 * M);
    expect(timer.state("s")).toMatchObject({ seconds: 180, paused: "idle" });
    timer.start("s");
    move("u0");
    expect(tasks()[0]?.actualSeconds).toBe(60);
  });
  it("只判卷单独保存等待时间，手动恢复也不走学习表", async () => {
    enable("paper-review", "只批改");
    await pass(M, input);
    arrangeGrading(ctx(), { ...answer("paper"), kind: "grading" }, [
      { no: "1", type: "填空", result: "correct" },
    ]);
    timer.set("s", "resume");
    await pass(2 * M, input);
    expect(current()).toMatchObject({ gradingWaitMs: M, confirmed: true, selected: "intro" });
    expect(seconds()).toBe(0);
    expect(tasks()).toHaveLength(0);
  });
});
