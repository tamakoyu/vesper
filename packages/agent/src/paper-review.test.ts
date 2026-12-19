import { type Database, loadScoreInputs, migrate, openDatabase } from "@vesper/db";
import { afterEach, expect, it } from "vitest";
import { logPaper, markReviewed, paperResult, reviewTarget } from "./paper-review.ts";
import {
  arrangementCommand,
  arrangementSummary,
  previewArrangement,
  proposeStudy,
  readArrangement,
  studyContinuation,
  submitArrangement,
} from "./study-arrangement.ts";
import { studyBrief } from "./study-brief.ts";
import { studyDenial } from "./study-flow.ts";
import { studySummary } from "./study-summary.ts";
import type { SessionEvent } from "./types.ts";
import { correctWidget, getWidget } from "./widgets.ts";

let db: Database;
afterEach(() => db.close());
function setup(text = "批改这份练习", mode = "paper-review", probeOnly = false) {
  db = openDatabase(":memory:");
  migrate(db.sqlite);
  const parts = [
    { type: "text" as const, text },
    ...["1", "2"].map((path) => ({ type: "image" as const, path, mime: "image/png" })),
    { type: "command" as const, name: arrangementCommand, text: "" },
  ];
  db.sqlite
    .prepare(
      "INSERT INTO sessions(id,title,subject,setup,updated_at) VALUES ('s','合成题','数学',?,0)",
    )
    .run(JSON.stringify({ version: 2, mode, probeOnly }));
  db.sqlite
    .prepare(
      "INSERT INTO messages(id,session_id,seq,role,parts,created_at) VALUES('m','s',0,'user',?,100)",
    )
    .run(JSON.stringify(parts));
  const events: SessionEvent[] = [];
  return {
    ctx: {
      database: db,
      sessionId: "s",
      messageId: "assistant",
      emit: (e: SessionEvent) => events.push(e),
      now: () => 1000,
    },
    events,
    parts,
  };
}
const wrong = {
  no: "1",
  part: "1",
  type: "填空",
  stem: "求二阶行列式",
  answer: "3",
  correct: "-3",
  point: "行列式",
  difficulty: 1,
  result: "wrong" as const,
  diagnosis: "漏负号",
  errorType: "计算失误",
  score: 0,
  maxScore: 5,
};
const right = {
  ...wrong,
  no: "2",
  part: "",
  result: "correct" as const,
  answer: "-3",
  score: 5,
  diagnosis: "",
  errorType: "",
};
const paper = {
  title: "合成卷",
  subject: "数学",
  rows: [
    wrong,
    { ...wrong, part: "2" },
    { ...wrong, no: "3", part: "", diagnosis: "漏一项" },
    right,
  ],
};
const count = (table: string) => db.sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n;
function current() {
  const a = readArrangement(db, "s");
  if (!a?.gradingId) throw new Error("缺少批改表");
  return a;
}
it.each([
  ["只讲这道题，我卡在展开", "只有题面就讲原题"],
  ["只讲原题。我的草稿写到第二行就变号了", "第一处错"],
])("单题按原题和草稿确定起点：%s", async (text, hint) => {
  const { ctx, parts } = setup(text, "explain");
  expect(JSON.parse(await studyBrief(db, "s", parts, 1000)).材料用途).toContain(hint);
  const result = await proposeStudy.run(ctx, {
    mode: "explain",
    title: "讲原题",
    reason: "先讲清展开",
    recommended: "solid",
    units: [
      {
        id: "u",
        goal: "展开",
        kind: "lesson",
        pointIds: [],
        leaves: [],
        materials: ["图片1"],
        required: [],
        optional: [],
        completion: "能展开",
        additions: { intro: "原题", solid: "同类", deep: "变式", advanced: "难题" },
      },
    ],
  });
  expect(result.isError).not.toBe(true);
  expect(readArrangement(db, "s")).toMatchObject({ confirmed: true, selected: "intro" });
  for (const name of ["ask_question", "open_question", "log_paper", "next_question"])
    expect(studyDenial(ctx, name, {})).toBeTruthy();
  expect(count("answer_events")).toBe(0);
});
it("多页卷同题号小问、同错因合并，按题号或按组选择，正确题仅全部讲评档对照", async () => {
  const { ctx, events } = setup();
  const result = await logPaper.run(ctx, paper);
  expect(result.terminal).toBe(true);
  expect(result.output).toContain("漏负号");
  expect(events.flatMap((e) => (e.type === "widget" ? [e.widget.kind] : []))).toEqual([
    "grading",
    "arrangement",
  ]);
  const a = current();
  expect(a.gradingWaitMs).toBe(900);
  expect(a.units.map((u) => u.review?.questionIds)).toEqual([["1(1)", "1(2)"], ["3"], ["2"]]);
  expect(a.levels.solid.now).toHaveLength(2);
  expect(a.levels.advanced.now).toHaveLength(2);
  expect(a.levels.deep.now).toHaveLength(3);
  const version = a.version;
  const group = previewArrangement(db, "s", { version, unitIds: [a.units[0]?.id ?? ""] });
  expect(group.units.map((u) => u.review?.questionIds)).toEqual([["1(1)", "1(2)"]]);
  submitArrangement(db, "s", { version, questionNos: ["1(2)", "3"] });
  const complete = () =>
    studyDenial(ctx, "plan_update", { nodeId: current().active, status: "done" });
  expect(complete()).toContain("还没有讲解");
  expect(reviewTarget(db, "s")?.nos).toEqual(["1(2)"]);
  expect(markReviewed(db, reviewTarget(db, "s"))?.state?.rows?.map((r) => !!r.explained)).toEqual([
    false,
    true,
    false,
    false,
  ]);
  expect(complete()).toBeUndefined();
  expect(markReviewed(db, reviewTarget(db, "s"))).toBeUndefined();
  expect(count("answer_events")).toBe(4);
});
it("同批并发、顺序或估分变化、断线重发不重记，部分重叠拒绝", async () => {
  const { ctx } = setup();
  await Promise.all([
    logPaper.run(ctx, paper),
    logPaper.run(
      { ...ctx, messageId: "retry" },
      { ...paper, title: "新标题", rows: paper.rows.toReversed().map((r) => ({ ...r, score: 1 })) },
    ),
  ]);
  expect(count("answer_events")).toBe(4);
  expect(count("questions")).toBe(4);
  expect(count("mistakes")).toBe(3);
  expect(count("widgets")).toBe(2);
  await expect(
    logPaper.run(ctx, { ...paper, rows: [right, { ...wrong, no: "9" }] }),
  ).rejects.toThrow(/记过分/);
  expect(count("answer_events")).toBe(4);
});
it("校验拒绝重复行和同答案误判，写到中途失败整批回滚，重试只记一次", async () => {
  const { ctx } = setup();
  for (const rows of [
    [wrong, wrong],
    [{ ...wrong, answer: wrong.correct }],
    Array.from({ length: 81 }, (_, i) => ({ ...wrong, no: String(i) })),
  ]) {
    expect((await logPaper.run(ctx, { ...paper, rows })).isError).toBe(true);
  }
  db.sqlite.exec(
    "CREATE TRIGGER fail_second BEFORE INSERT ON answer_events WHEN (SELECT count(*) FROM answer_events)>0 BEGIN SELECT RAISE(ABORT,'中断'); END",
  );
  await expect(logPaper.run(ctx, paper)).rejects.toThrow("中断");
  for (const table of [
    "widgets",
    "mistakes",
    "questions",
    "answer_events",
    "question_points",
    "question_difficulty",
  ])
    expect(count(table)).toBe(0);
  db.sqlite.exec("DROP TRIGGER fail_second");
  await logPaper.run(ctx, paper);
  expect(count("answer_events")).toBe(4);
});
it.each([
  ["只批改", false, false],
  ["帮我批改", true, false],
  ["批改并讲评", false, true],
] as const)("只批改和全对不排讲评 %s", async (text, probeOnly, allRight) => {
  const { ctx, events } = setup(text, "paper-review", probeOnly);
  const result = await logPaper.run(ctx, { ...paper, rows: allRight ? [right] : [wrong] });
  expect(result.terminal).not.toBe(true);
  expect(result.output).toContain("错因分布");
  expect(events.flatMap((e) => (e.type === "widget" ? [e.widget.kind] : []))).toEqual(["grading"]);
  expect(current()).toMatchObject({ selected: "intro", confirmed: true });
  expect(count("plans")).toBe(0);
  expect(db.sqlite.prepare("SELECT phase FROM sessions").get()?.phase).toBe("settle");
  expect(studyDenial(ctx, "settle", {})).toBeTruthy();
});
it("改判部分正确时表、作答和拾星都不使用原零分，补分不动其他行，再改回原判", async () => {
  const { ctx } = setup();
  await logPaper.run(ctx, paper);
  const id = current().gradingId ?? "";
  const old = await getWidget(db, id);
  const { widget } = await correctWidget(db, id, "partial", 1100, "1(1)");
  expect(widget.state?.rows?.slice(1)).toEqual(old?.state?.rows?.slice(1));
  expect(widget.state?.gradingSummary).toMatchObject({ known: 5, unknown: 1 });
  expect(paperResult(widget)).toContain("1 题得分未知");
  const eventId = widget.state?.rows?.[0]?.eventId ?? "";
  expect(
    db.sqlite.prepare("SELECT result,score FROM answer_events WHERE id=?").get(eventId),
  ).toEqual({ result: "partial", score: null });
  const input = () => loadScoreInputs(db.sqlite).loose.find((q) => q.id === eventId);
  expect(input()?.q).toBe(0.5);
  await correctWidget(db, id, "partial", 1200, "1(1)", 3);
  expect(input()?.q).toBe(0.6);
  await expect(correctWidget(db, id, "partial", 1300, "1(1)", 8)).rejects.toThrow();
  await correctWidget(db, id, "wrong", 1400, "1(1)");
  expect(input()).toBeUndefined();
  expect((await getWidget(db, id))?.state?.rows?.[0]).toMatchObject({ score: 0, corrected: false });
  expect(count("answer_events")).toBe(4);
});
it("纠正只更新未开讲错因组，保留已开始单元和版本冲突保护", async () => {
  const { ctx } = setup();
  await logPaper.run(ctx, paper);
  const a = submitArrangement(db, "s", { version: current().version }).arrangement;
  await correctWidget(db, a.gradingId ?? "", "correct", 2000, "3");
  const b = current();
  expect(b.active).toBe(a.active);
  expect(b.levels.solid.now).toEqual([a.active]);
  expect(b.units[0]).toEqual(a.units[0]);
  expect(submitArrangement(db, "s", { version: a.version }).applied).toBe(false);
});
it("多批次断点重试复用同一张表，最后一批才生成讲评安排", async () => {
  const { ctx } = setup();
  const first = { ...paper, more: true, rows: [wrong] };
  for (let i = 0; i < 2; i++)
    expect((await logPaper.run(ctx, first)).output).toContain("继续用 log_paper");
  expect(count("answer_events")).toBe(1);
  expect(readArrangement(db, "s")).toBeNull();
  const last = { ...paper, rows: paper.rows.slice(1) };
  for (let i = 0; i < 2; i++)
    expect((await logPaper.run({ ...ctx, messageId: "last" }, last)).terminal).toBe(true);
  expect(count("widgets")).toBe(2);
  expect(count("answer_events")).toBe(4);
  expect(current().units[0]?.review?.questionIds).toEqual(["1(1)", "1(2)"]);
});
// 期望值取自 884b604 的 loadScoreInputs，同一组作答分别放在题库和会话里。
it.each([
  ["wrong", undefined, 5],
  ["wrong", 2, undefined],
  ["wrong", 2, 5],
  ["careless", undefined, 5],
] as const)("未纠正的 %s（得分 %s，满分 %s）保留原判错证据", async (result, score, maxScore) => {
  const { ctx } = setup();
  db.sqlite.exec(
    "INSERT INTO questions(id,subject,source,type,stem,created_at) VALUES('bank','数学','真题','填空','求二阶行列式',10)",
  );
  const { score: _score, maxScore: _max, ...base } = wrong;
  const row = {
    ...base,
    result,
    ...(score == null ? {} : { score }),
    ...(maxScore == null ? {} : { maxScore }),
  };
  // 历史库可有仅得分而无满分的事件。新批卷已拒绝这种输入，仍须验证旧数据的计分读取。
  const historical = score != null && maxScore == null;
  const input = historical ? { ...row, maxScore: 5 } : row;
  await logPaper.run(ctx, { ...paper, rows: [input, { ...input, no: "2", questionId: "bank" }] });
  if (historical) db.sqlite.exec("UPDATE answer_events SET max_score=NULL");
  const inputs = loadScoreInputs(db.sqlite);
  expect(inputs.bankEvents.get("bank")).toEqual([
    {
      at: 1000,
      correct: false,
      score: score ?? null,
      max: maxScore ?? null,
      source: "学习会话",
      chatId: "s",
      difficulty: 1,
      hinted: false,
      careless: result === "careless",
    },
  ]);
  expect(inputs.mistakes.map((m) => [m.bankId, m.createdAt, m.errorType, m.history])).toEqual([
    [null, 1000, "计算失误", []],
    ["bank", 1000, "计算失误", []],
  ]);
  expect(inputs.loose).toEqual([]);
});

it.each([
  ["correct", 1],
  ["partial", 0.5],
] as const)("错改 %s 只替换首错，保留独立重做", async (result, q) => {
  const { ctx } = setup();
  await logPaper.run(ctx, { ...paper, rows: [wrong] });
  db.sqlite.exec(`INSERT INTO answer_events(id,question_id,mistake_id,at,result,context)
    SELECT 'redo',question_id,id,1050,'correct','review' FROM mistakes`);
  const { widget } = await correctWidget(db, current().gradingId ?? "", result, 1100, "1(1)");
  const inputs = loadScoreInputs(db.sqlite);
  expect(inputs.mistakes).toMatchObject([
    { createdAt: 0, history: [{ at: 1050, correct: true, rating: null }] },
  ]);
  expect(inputs.loose).toMatchObject([{ id: widget.state?.rows?.[0]?.eventId, at: 1000, q }]);
});

it.each([
  ["填空", "wrong", 5, 0],
  ["单选", "careless", 5, 0],
  ["多选", "wrong", 5, 0],
  ["填空", "wrong", undefined, null],
  ["解答", "wrong", 5, null],
  ["解答", "careless", 5, null],
] as const)(
  "对改错 %s %s 满分 %s，得分 %s，立即计入首错",
  async (type, result, maxScore, score) => {
    const { ctx } = setup();
    const { score: _score, maxScore: _max, ...base } = right;
    const row = { ...base, type, ...(maxScore == null ? {} : { maxScore, score: maxScore }) };
    await logPaper.run(ctx, { ...paper, rows: [row] });
    const { widget } = await correctWidget(db, current().gradingId ?? "", result, 1100, "2");
    expect(widget.state?.rows?.[0]).toMatchObject({ score, result, corrected: true });
    expect(widget.state?.gradingSummary).toMatchObject({
      known: score,
      unknown: score == null ? 1 : 0,
    });
    expect(db.sqlite.prepare("SELECT result,score FROM answer_events").get()).toEqual({
      result,
      score,
    });
    const inputs = loadScoreInputs(db.sqlite);
    expect(inputs.mistakes).toMatchObject([{ bankId: null, createdAt: 1100, history: [] }]);
    expect(inputs.loose).toEqual([]);
    await correctWidget(db, widget.id, "correct", 1200, "2");
    const back = loadScoreInputs(db.sqlite);
    expect(back.mistakes[0]?.createdAt).toBe(0);
    expect(back.loose).toMatchObject([{ at: 1000, q: 1 }]);
  },
);

it("解答题判错后补 2/5 按得分率计一次，清空分数仍算错", async () => {
  const { ctx } = setup();
  const { score: _score, ...base } = wrong;
  await logPaper.run(ctx, { ...paper, rows: [{ ...base, type: "解答" }] });
  const { widget } = await correctWidget(db, current().gradingId ?? "", "wrong", 1100, "1(1)", 2);
  const inputs = loadScoreInputs(db.sqlite);
  expect(inputs.mistakes[0]?.createdAt).toBe(0);
  expect(inputs.loose).toMatchObject([{ id: widget.state?.rows?.[0]?.eventId, q: 0.4 }]);
  await correctWidget(db, widget.id, "wrong", 1200, "1(1)", null);
  const cleared = loadScoreInputs(db.sqlite);
  expect(cleared.mistakes[0]?.createdAt).toBe(1000);
  expect(cleared.loose).toEqual([]);
});

it("安排未开始时改判为全对，直接结束", async () => {
  const { ctx } = setup();
  await logPaper.run(ctx, { ...paper, rows: [wrong] });
  await correctWidget(db, current().gradingId ?? "", "correct", 1100, "1(1)");
  expect(current()).toMatchObject({ confirmed: true, selected: "intro" });
  expect(count("plans")).toBe(0);
  expect(db.sqlite.prepare("SELECT phase FROM sessions").get()?.phase).toBe("settle");
});

it("进行中一题改对，讲解和已讲状态都只涉及组里剩下的错题", async () => {
  const { ctx } = setup();
  await logPaper.run(ctx, paper);
  const a = submitArrangement(db, "s", { version: current().version }).arrangement;
  const { widget } = await correctWidget(db, a.gradingId ?? "", "correct", 1100, "1(1)");
  expect(arrangementSummary(current(), widget)).toContain("本组仅讲第 1(2) 题");
  const target = reviewTarget(db, "s");
  expect(target?.nos).toEqual(["1(2)"]);
  expect(markReviewed(db, target)?.state?.rows?.map((r) => !!r.explained)).toEqual([
    false,
    true,
    false,
    false,
  ]);
});

it("批改判错但无分值，计入正确率，得分单列未知", async () => {
  const { ctx } = setup("只批改");
  const { score: _score, maxScore: _max, ...unscored } = wrong;
  await logPaper.run(ctx, { ...paper, rows: [unscored, right] });
  expect(studySummary(db, "s")).toMatchObject({
    kind: "grading",
    stats: {
      correct: 1,
      denominator: 2,
      accuracy: 0.5,
      scoreUnknownNos: ["1(1)"],
      unjudgedNos: [],
      grading: { known: 5, unknown: 1, total: null },
    },
  });
});

it("改判部分正确后得分未知，仍计入分母。批改后续讲原错因组不再判卷", async () => {
  const { ctx } = setup();
  await logPaper.run(ctx, paper);
  const a = current();
  const first = submitArrangement(
    db,
    "s",
    { version: a.version, depth: "solid" },
    1200,
  ).arrangement;
  await correctWidget(db, a.gradingId ?? "", "partial", 1300, "1(1)");
  const report = studySummary(db, "s");
  expect(report).toMatchObject({
    kind: "summary",
    stats: {
      issued: 4,
      answered: 4,
      scoreUnknownNos: ["1(1)"],
      grading: { known: 5, unknown: 1 },
      unjudgedNos: [],
      correct: 1,
      denominator: 4,
      accuracy: 1 / 4,
      frequent: ["漏负号"],
    },
  });
  const next = studyContinuation(db, "s");
  expect(next?.units[0]?.questionNos).toEqual(["1(1)", "1(2)"]);
  if (!next) throw new Error();
  const resumed = submitArrangement(
    db,
    "s",
    { version: next.version, resume: next },
    86400000,
  ).arrangement;
  expect(resumed).toMatchObject({
    active: first.active,
    gradingId: a.gradingId,
    mode: "paper-review",
  });
  expect(count("answer_events")).toBe(4);
  expect(db.sqlite.prepare("SELECT phase FROM sessions").get()?.phase).toBe("review");
});
