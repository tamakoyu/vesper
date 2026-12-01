import { migrate, openDatabase } from "@vesper/db";
import { beforeEach, describe, expect, it } from "vitest";
import { paceFactor, StudyTimer, studyTimeSummary, timerTarget } from "./study-time.ts";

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
    expect(timer.state("s")?.due).toBeNull();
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
    // 已经 36 分钟：从现在起再加 15
    expect(timer.extend("s", 15)).toBe(51);
    await pass(14 * M, input);
    expect(timer.state("s")?.due).toBeNull();
    await pass(2 * M, input);
    expect(timer.state("s")?.due).toMatchObject({ kind: "time", targetMinutes: 51 });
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
    timer.questionShown("s", "w");
    await pass(4 * M, input);
    expect(timer.questionTime("w")).toBe(4 * M);
    expect(await timer.note("s", "w")).toBe(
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
