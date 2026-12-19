import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { migrate } from "../../../packages/db/src/index.ts";
import { cases, checkOpening, replay } from "../scripts/l-study-cases.ts";
import { collectStats, markdown } from "../scripts/l-study-report.ts";
import { openReplayModel, openReplaySource } from "../scripts/replay-model.ts";

it.each(cases)("假模型走主线引擎与用量落库 · $name", async (c) => {
  const model = await openReplayModel(true);
  model.source.close();
  const { stats, failures } = await replay(c, model, true, 16);
  expect(failures).toEqual([]);
  expect(stats.sessions).toHaveLength(1);
  const s = stats.sessions[0];
  if (!s) throw new Error("未统计会话");
  expect(s.mode).toBe(c.mode);
  expect(s.total.requests).toBeGreaterThan(0);
  expect(s.firstContext?.system).toBeGreaterThan(0);
  expect(s.firstContext?.tools).toBeGreaterThan(0);
  const limit = c.mode === "learn" ? 6402 : c.mode === "paper-review" ? 6642 : 12412;
  expect(s.firstContext?.systemAndTools).toBeLessThanOrEqual(limit);
  expect(s.tools.total.missing).toBe(0);
  expect(s.tools.total.chars).toBe(s.total.returnChars);
  expect(s.total.cacheRead).toBe(0);
  if (c.name === "l-determinant") {
    expect(s).toMatchObject({
      diagnostic: 0,
      untaught: 0,
      confirmations: 1,
      questions: 1,
      scope: { calls: 2 },
      arrangement: null,
      lecture: { calls: 6 },
      question: { students: 2, requests: 5, calls: 6 },
    });
    expect(s.question?.elapsedMs).toBeGreaterThanOrEqual(s.lecture?.elapsedMs ?? Infinity);
  } else if (c.mode === "refresh") expect(s.diagnostic).toBe(1);
  else if (c.name === "l-practice")
    expect(s).toMatchObject({
      questions: 10,
      confirmations: 0,
      question: { students: 1, calls: 2 },
      total: { students: 11, requests: 12, calls: 11 },
    });
  else if (c.mode === "challenge")
    expect(s).toMatchObject({ diagnostic: 0, questions: 1, lecture: null });
  else if (c.mode === "paper-review")
    expect(s).toMatchObject({ grading: { calls: 2 }, question: null });
  else if (c.name === "l-explain-check" || c.name === "l-unknown")
    expect(s).toMatchObject({ formalQuestions: 1, questions: 1, untaught: 0 });
  else if (c.mode === "explain")
    expect(s).toMatchObject({ question: null, lecture: { requests: 2 } });
  else if (c.name === "l-wrong-twice") expect(s.formalQuestions).toBe(2);
  else
    expect(s).toMatchObject({
      diagnostic: 0,
      untaught: 0,
      confirmations: c.name === "l-direct" ? 0 : 1,
      questions: c.name === "l-direct" ? 1 : 2,
    });
});

it.each(cases)("安排卡流程与 L12 同情况开场上限 · $name", async (c) => {
  const model = await openReplayModel(true);
  model.source.close();
  const { stats, failures } = await replay(c, model, true, 16, true);
  expect(failures).toEqual([]);
  const s = stats.sessions[0];
  const limit = {
    learn: 4640,
    refresh: 4603,
    challenge: 4603,
    practice: 4603,
    explain: 5218,
    "paper-review": 4707,
  };
  expect(s?.firstContext?.systemAndTools).toBeLessThanOrEqual(limit[c.mode]);
  expect(s?.tools.total.missing).toBe(0);
  expect(s?.confirmations).toBe(
    ["l-direct", "l-draft", "l-explain", "l-probe-only", "l-grade-only"].includes(c.name) ? 0 : 1,
  );
});

// 固定时钟，用量行与学生回合故意不一一对应，结果也故意迟于题卡。
function fixture(db: DatabaseSync) {
  migrate(db);
  const start = new Date(2026, 11, 18, 12).getTime();
  const session = db.prepare(
    "INSERT INTO sessions(id,title,created_at,updated_at,parent_id,archived_from,setup) VALUES (?,'测试',?,?,?,?,'{\"kind\":\"chapter-study\"}')",
  );
  session.run("s", start, start, null, null);
  session.run("branch", start, start, "s", null);
  session.run("archive", start, start, null, "learnharness");
  session.run("deleted", start, start, null, "deleted");
  const message = (
    seq: number,
    role: string,
    ms: number,
    parts: unknown[],
    phase: string | null = null,
  ) => {
    db.prepare(
      "INSERT INTO messages(id,session_id,seq,role,created_at,parts,phase,input_tokens,output_tokens) VALUES (?,'s',?,?,?,?,?,?,?)",
    ).run(
      `m${seq}`,
      seq,
      role,
      start + ms,
      JSON.stringify(parts),
      phase,
      role === "assistant" ? 100 : 0,
      role === "assistant" ? 7 : 0,
    );
  };
  const call = (id: string, name: string, input: unknown = {}) => ({
    type: "tool_call",
    id,
    name,
    input,
  });
  const result = (id: string, output: string, isError = false) => ({
    type: "tool_result",
    id,
    output,
    isError,
  });
  message(0, "user", 0, [{ type: "text", text: "不应输出这段原文" }]);
  message(1, "assistant", 500, [call("a", "bank_get", { b: 1, a: 2 }), call("b", "coverage")]);
  message(2, "tool", 550, [result("b", "参数错误", true), result("a", "甲🌙")]);
  message(3, "user", 2000, [{ type: "answer", widgetId: "card", text: "确认" }]);
  message(
    4,
    "assistant",
    2300,
    [
      { type: "text", text: "现在我们正式开始学习行列式这一章的内容。" },
      call("c", "bank_get", { a: 2, b: 1 }),
    ],
    "teach",
  );
  message(5, "tool", 2350, [result("c", "甲🌙")]);
  message(
    6,
    "assistant",
    3000,
    [
      { type: "text", text: "讲过。", taught: ["x"] },
      call("d", "ask_question", { pointIds: ["x"] }),
    ],
    "teach",
  );
  message(7, "tool", 3350, [result("d", "ok")]);
  message(8, "user", 4000, [{ type: "answer", widgetId: "q", text: "4" }]);
  message(9, "assistant", 4800, [
    call("e", "bank_get", { a: 2, b: 1 }),
    call("f", "bank_search"),
    call("g", "bank_search"),
  ]);
  message(10, "tool", 4900, [
    result("e", "新内容"),
    result("f", "没找到。"),
    result("g", "无结果"),
  ]);
  const widget = db.prepare(
    "INSERT INTO widgets(id,session_id,message_id,kind,payload,state,status,created_at) VALUES (?,'s',?,?,?,?,'answered',?)",
  );
  widget.run(
    "card",
    "m1",
    "arrangement",
    JSON.stringify({
      arrangement: { version: 1, selected: "intro", levels: { intro: { nowMinutes: 1 } } },
    }),
    JSON.stringify({
      tasks: ["done", "skipped"].map((status) => ({
        unitId: "a",
        arrangementVersion: 1,
        status,
        baseSeconds: 60,
        actualSeconds: 85,
      })),
    }),
    start + 520,
  );
  widget.run("q", "m6", "blank", '{"phase":"teach"}', null, start + 3200);
  const usage =
    db.prepare(`INSERT INTO model_usage(id,session_id,slot,purpose,provider,model,at,ms,input_tokens,output_tokens,cached_tokens,cache_write_tokens,breakdown)
    VALUES (?,'s','main',?,'faux','faux-echo',?,100,888,999,8,9,'{"system":10,"tools":12,"toolResults":2}')`);
  for (const ms of [10, 100, 210, 320, 2100, 2500, 4010])
    usage.run(String(ms), ms === 10 ? "solution" : "session", start + ms);
  db.prepare(
    "INSERT INTO study_time(id,session_id,started_at,ended_at,seconds) VALUES ('seg','s',?,?,3)",
  ).run(start + 2000, start + 4900);
}
it("首请求估算与缓存命中率使用供应商总输入加权，缺项不猜零", () => {
  const db = new DatabaseSync(":memory:");
  try {
    fixture(db);
    expect(collectStats(db).sessions[0]?.cacheRate).toBeNull();
    db.exec("UPDATE model_usage SET context_tokens=CASE WHEN id='100' THEN 16 ELSE 32 END");
    const report = collectStats(db);
    expect(report.sessions[0]).toMatchObject({
      firstContext: { system: 10, tools: 12, systemAndTools: 22 },
      firstCacheRate: 0.5,
      openingCacheRate: 40 / 144,
      cacheRate: 48 / 176,
    });
    expect(markdown(report)).toContain("50.0% | 27.8% | 27.3%");
  } finally {
    db.close();
  }
});

it("时间截断、分项 token、回合重复、初估与实耗、缺失及过滤", () => {
  const db = new DatabaseSync(":memory:");
  try {
    fixture(db);
    db.exec("PRAGMA query_only=ON");
    const report = collectStats(db);
    expect(report.sessions).toHaveLength(1);
    expect(report.sessions[0]).toMatchObject({
      arrangement: { elapsedMs: 520, students: 1, requests: 3, calls: 2, studyMs: null },
      scope: null,
      lecture: { elapsedMs: 3000, studyMs: 1000 },
      question: {
        elapsedMs: 3200,
        studyMs: 1200,
        modelMs: 500,
        waitMs: 1450,
        students: 2,
        requests: 5,
        calls: 4,
        input: 300,
        output: 21,
        cacheRead: 40,
        cacheWrite: 45,
        system: 50,
        definitions: 60,
        toolResults: 10,
        returnChars: 10,
      },
      total: { students: 3, requests: 6, calls: 7 },
      confirmations: 1,
      untaught: 0,
      estimates: {
        estimatedMs: 60000,
        actualMs: 3000,
        deltaMs: -57000,
        tasks: [{ unitId: "a", deltaSeconds: 25 }],
      },
    });
    expect(report.tools.total).toMatchObject({
      errors: 1,
      failures: { 参数错误: 1 },
      empty: 2,
      adjacent: 2,
      identical: 1,
      sameTurn: 1,
    });
    expect(report.tools.byTool.find((t) => t.name === "bank_get")).toMatchObject({
      chars: 7,
      maxChars: 3,
      medianChars: 2,
    });
    expect(collectStats(db, { session: "s", date: "2026-12-18", mode: "从零学习" })).toEqual(
      report,
    );
    for (const filter of [{ mode: "refresh" }, { date: "2026-12-17" }, { session: "branch" }])
      expect(collectStats(db, filter).sessions).toEqual([]);
    expect(markdown(report)).toContain("首次讲课");
    expect(JSON.stringify(report)).not.toContain("不应输出");
  } finally {
    db.close();
  }
});
it("讲解兜底只统计实际标记的补请求，不按正文或继续按钮推测", () => {
  const db = new DatabaseSync(":memory:");
  try {
    fixture(db);
    expect(collectStats(db).sessions[0]?.studyNudges).toBe(0);
    db.exec(
      `UPDATE messages SET parts='[{"type":"text","text":"你先算一个。"},{"type":"provider_message","message":{},"studyNudge":true}]' WHERE seq=4`,
    );
    const report = collectStats(db, {}, true);
    expect(report.sessions[0]?.studyNudges).toBe(1);
    expect(markdown(report)).toContain("讲解兜底次数");
  } finally {
    db.close();
  }
});
it("违规回放不会误报通过，含同条消息考未讲细点和先考后讲", () => {
  const db = new DatabaseSync(":memory:");
  try {
    fixture(db);
    db.exec(`UPDATE messages SET parts=json_set(parts,'$[1].input.pointIds[0]','y') WHERE seq=6`);
    const s = collectStats(db).sessions[0];
    if (!s?.opening) throw new Error("缺少开场");
    expect(checkOpening("learn", s)).toEqual(["未讲先考"]);
    db.exec(`UPDATE messages SET parts=json_remove(parts,'$[0]') WHERE seq=6;
      UPDATE widgets SET payload='{"phase":"diagnose"}' WHERE id='q'`);
    const bad = collectStats(db).sessions[0];
    if (!bad?.opening) throw new Error("缺少首题");
    expect(
      checkOpening("learn", { ...bad, confirmations: 2, opening: { ...bad.opening, calls: 7 } }),
    ).toEqual([
      "开场工具超过 6 次",
      "开讲前确认超过一次",
      "从零学习出现测底题",
      "未讲先考",
      "缺少讲解正文",
    ]);
  } finally {
    db.close();
  }
});
it("只读 CLI 支持含特殊字符的路径、JSON 与筛选，源文件不变", () => {
  const dir = mkdtempSync(join(tmpdir(), "l-stats-test-"));
  try {
    const file = join(dir, "测试 #?.db");
    const db = new DatabaseSync(file);
    try {
      fixture(db);
    } finally {
      db.close();
    }
    chmodSync(file, 0o400);
    const before = readFileSync(file);
    const result = execFileSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "scripts/l-study-stats.ts",
        "--db",
        file,
        "--mode",
        "learn",
        "--format",
        "json",
      ],
      { encoding: "utf8" },
    );
    expect(JSON.parse(result).firstQuestions.totals).toMatchObject({ calls: 4, input: 300 });
    expect(before.equals(readFileSync(file))).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("仅回放 JSON 写入参数和完整错误，Markdown 仍按 Unicode 字符截取 300 字", () => {
  const db = new DatabaseSync(":memory:");
  try {
    fixture(db);
    const prefix = "🌙".repeat(300);
    db.prepare(
      "UPDATE messages SET parts=json_set(parts,'$[0].output',?,'$[1].isError',json('true')) WHERE seq=2",
    ).run(`${prefix}截断`);
    const stats = collectStats(db, {}, true);
    expect(stats.toolErrors).toEqual([
      { id: "a", seq: 1, name: "bank_get", input: JSON.stringify({ b: 1, a: 2 }), error: "甲🌙" },
      { id: "b", seq: 1, name: "coverage", input: "{}", error: `${prefix}截断` },
    ]);
    expect(markdown(stats)).toContain(prefix);
    expect(markdown(stats)).not.toContain("截断");
    expect(collectStats(db).toolErrors).toBeUndefined();
  } finally {
    db.close();
  }
});

it("安排卡专项每题一次选题，十题同法，全程不另查题库", async () => {
  const model = await openReplayModel(true);
  model.source.close();
  const practice = cases.find((c) => c.mode === "practice");
  if (!practice) throw new Error("缺专项回放用例");
  const { stats, failures } = await replay(practice, model, true, 16, true);
  expect(failures).toEqual([]);
  expect(stats.toolErrors).toEqual([]);
  expect(stats.sessions[0]).toMatchObject({ formalQuestions: 10, question: { calls: 3 } });
  expect(Object.fromEntries(stats.tools.byTool.map((t) => [t.name, t.calls]))).toEqual({
    propose_study: 1,
    next_question: 10,
    ask_question: 10,
    plan_update: 19,
  });
});

it.each(["teach", "review"])("%s 按正文和题卡的先后判断，不被前面的查询截断", (phase) => {
  const db = new DatabaseSync(":memory:");
  try {
    fixture(db);
    db.prepare("UPDATE sessions SET setup=? WHERE id='s'").run(
      JSON.stringify({ version: 2, mode: phase === "teach" ? "explain" : "paper-review" }),
    );
    const calls = ["find_points", "exam_focus"].map((name) => ({
      type: "tool_call",
      id: name,
      name,
      input: {},
    }));
    const text = { type: "text", text: "你的第一处错在指数。幂函数求导要把指数减一。" };
    const card = { type: "tool_call", id: "d", name: "ask_question", input: {} };
    const report = (...parts: unknown[]) => {
      db.prepare("UPDATE messages SET phase=?,parts=? WHERE id='m6'").run(
        phase,
        JSON.stringify([...calls, ...parts]),
      );
      return collectStats(db).sessions[0];
    };
    expect(report(text, card)).toMatchObject({ untaught: 0, lecture: { elapsedMs: 3000 } });
    expect(report(card, text)).toMatchObject({ untaught: 1, lecture: null });
    expect(report({ ...text, type: "reasoning" }, card)).toMatchObject({
      untaught: 1,
      lecture: null,
    });
  } finally {
    db.close();
  }
});

it("回放只读连接等待写锁，不能修改设置", () => {
  const dir = mkdtempSync(join(tmpdir(), "l-replay-source-"));
  try {
    const file = join(dir, "vesper.db");
    const seed = new DatabaseSync(file);
    seed.exec("CREATE TABLE settings(key TEXT); INSERT INTO settings VALUES ('x')");
    seed.close();
    const db = openReplaySource(file);
    try {
      expect(Number(db.prepare("PRAGMA busy_timeout").get()?.timeout)).toBeGreaterThanOrEqual(1000);
      expect(db.prepare("SELECT key FROM settings").get()?.key).toBe("x");
      expect(() => db.exec("DELETE FROM settings")).toThrow(/readonly/);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
function replaySession(db: DatabaseSync) {
  const s = collectStats(db, {}, true).sessions[0];
  if (!s) throw new Error("缺少回放会话");
  return s;
}
it("复习首题前可简述任务，不能先给完整推导，包括 practice 阶段和同条回复", () => {
  const db = new DatabaseSync(":memory:");
  try {
    fixture(db);
    db.prepare("UPDATE sessions SET setup=?").run(JSON.stringify({ version: 2, mode: "refresh" }));
    db.exec("UPDATE messages SET phase='practice' WHERE seq IN (4,6)");
    const report = (text: string) => {
      db.prepare("UPDATE messages SET parts=json_set(parts,'$[0].text',?) WHERE id='m4'").run(text);
      const s = replaySession(db);
      return checkOpening("refresh", s);
    };
    db.exec("UPDATE messages SET parts=json_remove(parts,'$[0]') WHERE id='m6'");
    expect(report("先算一道不带括号的，直接填导数。")).toEqual([]);
    expect(report("先算外层导数，再乘内层导数。")).toContain("复习首题前已讲解");
    expect(report("先做一道同型题。直接写导数，不用展开。")).toEqual([]);
    expect(report("先用你举的例子热个身，直接写出导数就行。")).toEqual([]);
    expect(report("你独立写出导数，交卷后我直接给摸底报告。")).toEqual([]);
    expect(report("你先看外层函数，求导后再乘内层导数。")).toContain("复习首题前已讲解");
    expect(report("先用链式法则求外层导数，再乘内层导数。")).toContain("复习首题前已讲解");
    expect(report("复合函数求导要先求外层导数，再乘内层导数。")).toContain("复习首题前已讲解");
    expect(report("先求外层导数，再乘内层导数。1. 外层导数是 2x。2. 内层是 1。")).toContain(
      "复习首题前已讲解",
    );
    db.prepare("UPDATE messages SET parts=? WHERE id='m6'").run(
      JSON.stringify([
        { type: "text", text: "先求外层导数。再乘内层导数。所以结果是两者之积。" },
        { type: "tool_call", name: "ask_question", id: "d", input: {} },
      ]),
    );
    expect(report("先做一道题。")).toContain("复习首题前已讲解");
  } finally {
    db.close();
  }
});
it("小步画图后不能夹继续卡，兜底两次也不通过", () => {
  const db = new DatabaseSync(":memory:");
  try {
    fixture(db);
    db.exec(`UPDATE widgets SET state='{"stepAction":"draw"}', payload='{"step":true}' WHERE id='q';
  INSERT INTO widgets(id,session_id,message_id,kind,status,payload,state,created_at) VALUES('c','s','m9','confirm','answered','{"continueStudy":true}','{}',9010),('s2','s','m10','blank','open','{"step":true}',null,9110)`);
    const failures = () => checkOpening("learn", replaySession(db), 10, "l-draw");
    expect(failures()).toContain("画图后出现继续确认");
    db.exec("DELETE FROM widgets WHERE id='c'");
    expect(failures()).toEqual([]);
    db.exec(
      `UPDATE messages SET parts=json_insert(parts,'$[#]',json('{"type":"provider_message","message":{},"studyNudge":true}')) WHERE id IN ('m6','m9')`,
    );
    expect(failures()).toContain("画图兜底超过一次");
  } finally {
    db.close();
  }
});
it("讲题确认后不得重查已有未匹配结论的细点", () => {
  const db = new DatabaseSync(":memory:");
  try {
    fixture(db);
    db.prepare("UPDATE sessions SET setup=?").run(JSON.stringify({ version: 2, mode: "explain" }));
    db.exec(`UPDATE widgets SET state=json_set(state,'$.arrangement',json('{"pointLookupMiss":true}')) WHERE id='card';
  UPDATE messages SET parts=json_set(parts,'$[1].name','find_points') WHERE id='m4'`);
    const s = replaySession(db);
    expect(checkOpening("explain", s)).toContain("未匹配考纲细点后重复查询");
    db.exec("UPDATE messages SET parts=json_set(parts,'$[1].name','bank_get') WHERE id='m4'");
    expect(checkOpening("explain", replaySession(db))).toContain("未匹配考纲细点却给题目填了 id");
  } finally {
    db.close();
  }
});
