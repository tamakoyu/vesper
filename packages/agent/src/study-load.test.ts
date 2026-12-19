import { fauxToolCall } from "@earendil-works/pi-ai";
import { STUDY_MODES, type StudyMode } from "@vesper/core";
import { migrate, openDatabase } from "@vesper/db";
import { afterAll, describe, expect, it } from "vitest";
import { buildSystemPrompt, RULES } from "./prompt.ts";
import { arrangementCommand } from "./study-arrangement.ts";
import { arrangementFlow, studyFlow } from "./study-flow.ts";
import { requestTools, studyLoad } from "./study-load.ts";
import { runBatch, ToolTurn } from "./tool-turn.ts";
import { buildTools } from "./tools.ts";
import { PHASE_NAMES, type Phase } from "./types.ts";

const phases = [null, ...(Object.keys(PHASE_NAMES) as Phase[])];
const scope = ["notes_read", "notes_search", "find_points", "exam_focus", "coverage"];
const grade = [
  "log_paper",
  "ask_confirm",
  "find_points",
  "notes_read",
  "notes_search",
  "bank_get",
  "bank_search",
];
const answer = ["open_question", "ask_question", "open_probe", "grade_answer", "log_mistake"];
const teach = [
  ...answer,
  "notes_read",
  "notes_search",
  "plan_update",
  "mark_taught",
  "set_phase",
  "ask_confirm",
  "bank_search",
  "bank_get",
  "map_routes",
  "next_question",
  "draw_figure",
];
const tools = buildTools();
const database = openDatabase(":memory:");
afterAll(() => database.close());
migrate(database.sqlite);
database.sqlite.exec(
  "INSERT INTO sessions(id,title,subject,updated_at) VALUES('s','测试','数学',0)",
);
database.sqlite
  .prepare("INSERT INTO messages(id,session_id,seq,role,parts) VALUES('m','s',0,'user',?)")
  .run(JSON.stringify([{ type: "command", name: arrangementCommand, text: "" }]));

// 用持久化状态再检查实际发给模型的定义。讲练阶段模拟一个已经讲过的单元。
function definitions(mode: StudyMode, phase: Phase | null) {
  const db = database.sqlite;
  const reviewed = phase === "review" && mode === "paper-review";
  const grading = phase === "review" && !reviewed;
  const current = grading ? "paper-review" : mode;
  db.prepare("UPDATE sessions SET phase=?,setup=?").run(
    phase,
    JSON.stringify({ version: 2, mode: current }),
  );
  db.exec("DELETE FROM widgets; DELETE FROM plan_nodes; DELETE FROM plans");
  if (phase && !grading) {
    db.exec(`INSERT INTO plans(id,session_id,title,updated_at) VALUES('plan','s','计划',1);
     INSERT INTO plan_nodes(id,plan_id,label,point_ids,status,ord) VALUES('plan:u','plan','当前单元','["p"]','doing',0)`);
    const arrangement = {
      id: "a",
      mode,
      confirmed: true,
      selected: "solid",
      active: "u",
      units: [{ id: "u", pointIds: ["p"] }],
      probe: mode === "refresh" ? "quick" : "none",
      gradingId: reviewed ? "g" : undefined,
    };
    db.prepare(
      "INSERT INTO widgets(id,session_id,message_id,kind,status,payload,state,created_at) VALUES('a','s','m','arrangement','answered','{}',?,0)",
    ).run(
      JSON.stringify({
        arrangement,
        tasks: [{ unitId: "u", status: "doing", resumeMessageId: "m", taught: ["p"] }],
      }),
    );
  }
  const c = { phase, mode: current, reviewed, arranged: true, subject: "数学", knownPoints: true };
  const offered = requestTools(tools, c, arrangementFlow(database, "s"), studyFlow(database, "s"));
  expect(JSON.stringify(offered)).not.toMatch(/plan_init|show_scope/);
  return offered.map((t) => t.name).sort();
}
describe.each(Object.keys(STUDY_MODES) as StudyMode[])("%s 任务工具上限", (mode) => {
  it.each(phases)("%s 再与安排、讲解证据和阶段权限取交集", (phase) => {
    const { names } = studyLoad({
      mode,
      phase,
      subject: "数学",
      arranged: true,
      knownPoints: true,
    });
    const expected = () => {
      switch (phase) {
        case null:
          return mode === "paper-review"
            ? grade
            : [
                ...scope,
                "ask_confirm",
                "propose_study",
                ...(mode === "explain" ? ["bank_get", "bank_search"] : []),
              ];
        case "plan":
          return [...scope, "set_phase", "plan_update", "propose_study", "ask_confirm"];
        case "review":
          return grade;
        case "settle":
          return mode === "practice" ? [] : ["settle"];
        case "diagnose":
          return [
            ...answer,
            "set_phase",
            "scope_report",
            ...(mode === "refresh" ? ["scope_mark", "next_probe"] : []),
          ];
        default:
          return mode === "paper-review" || mode === "explain"
            ? teach
            : [...teach, "find_points", "record_question"];
      }
    };
    expect([...names].sort()).toEqual([...expected()].sort());
    // 中途插卷先暂存原模式；讲评模式在这里已有批改表。
    const available = new Set(phase === "review" && mode === "paper-review" ? teach : expected());
    if (phase === "plan") {
      available.delete("propose_study");
      available.delete("ask_confirm");
    }
    if (
      phase === "teach" ||
      phase === "practice" ||
      (phase === "review" && mode === "paper-review")
    ) {
      available.delete("ask_confirm");
      if (mode === "learn" || mode === "explain") available.delete("open_probe");
      if (mode === "practice") available.delete("record_question");
    }
    if (phase === "diagnose" && (mode === "learn" || mode === "explain")) {
      available.delete("open_probe");
      if (mode === "learn") {
        available.delete("open_question");
        available.delete("ask_question");
      }
    }
    expect(definitions(mode, phase)).toEqual([...available].sort());
  });
});

it("讲评、只批改、无新增证据、主支线与画图权限", () => {
  const ctx = {
    phase: "review",
    mode: "paper-review",
    subject: "408",
    reviewed: true,
    arranged: true,
  } as const;
  expect(studyLoad({ ...ctx, knownPoints: true }).names).toEqual(new Set(teach));
  expect(studyLoad({ ...ctx, gradingOnly: true }).names.size).toBe(0);
  expect(studyLoad({ ...ctx, phase: "settle", assessment: false }).names.size).toBe(0);
  for (const subject of ["数学", "408", "英语", "政治"]) {
    const c = { ...ctx, subject };
    expect(studyLoad(c).names.has("draw_figure")).toBe(["数学", "408"].includes(subject));
    for (const phase of phases)
      expect(studyLoad({ ...c, phase, manualDraw: true }).names.has("draw_figure")).toBe(true);
  }
  const branch = studyLoad({ ...ctx, branch: true }).names;
  expect(branch.has("ask_question")).toBe(true);
  for (const name of [
    "set_phase",
    "plan_init",
    "plan_update",
    "mark_taught",
    "log_paper",
    "settle",
    "propose_study",
    "scope_mark",
  ])
    expect(branch.has(name)).toBe(false);
});

it("相邻只读调用并行，写入按顺序隔开，返回仍按调用顺序", async () => {
  const calls = ["find_points", "notes_read", "plan_update", "set_phase", "coverage"].map((name) =>
    fauxToolCall(name, {}),
  );
  const events: string[] = [];
  const results = await runBatch(
    calls,
    async (c) => {
      events.push(c.name);
      await Promise.resolve();
      events.push(`完成${c.name}`);
      return { output: c.name };
    },
    () => {},
  );
  expect(events).toEqual([
    "find_points",
    "notes_read",
    "完成find_points",
    "完成notes_read",
    "plan_update",
    "完成plan_update",
    "set_phase",
    "完成set_phase",
    "coverage",
    "完成coverage",
  ]);
  expect(results.map((r) => r.output)).toEqual(calls.map((c) => c.name));
});

const taggedRules = Object.fromEntries(RULES.map((r) => [r, `【${r}】`]));
describe.each([...(Object.keys(STUDY_MODES) as StudyMode[]), undefined])(
  "%s 工具与规则一致",
  (mode) => {
    it.each(phases)("%s 安排卡、旧会话和支线的出题与讲法规则", (phase) => {
      for (const variant of [
        { arranged: true },
        { arranged: false },
        { arranged: false, directLesson: true },
        { arranged: false, branch: true },
        { arranged: true, reviewed: true },
        { arranged: true, manualDraw: true },
      ]) {
        const load = { phase, mode, subject: "数学", ...variant };
        const provided = requestTools(tools, load, undefined, undefined).map((t) => t.name);
        const prompt = buildSystemPrompt(
          {
            phase,
            load,
            subject: "数学",
            today: "2026-12-19",
            examDate: null,
            openWidgets: 0,
            plan: null,
            ...(variant.arranged ? { arrangement: "已确认" } : {}),
          },
          taggedRules,
        );
        if (provided.some((n) => ["ask_question", "open_question", "open_probe"].includes(n))) {
          expect(prompt).toContain("【rules/questions】");
          expect(prompt).toContain("【rules/solution】");
        }
        const lesson =
          variant.branch ||
          phase === "teach" ||
          phase === "practice" ||
          (phase === "review" && variant.reviewed) ||
          (!phase && mode === "paper-review" && variant.reviewed) ||
          (!phase && variant.directLesson && mode !== "paper-review");
        const legacyOpening =
          !phase && !variant.arranged && mode !== "learn" && mode !== "paper-review";
        if (lesson || variant.manualDraw || legacyOpening) {
          expect(prompt).toContain("【rules/method】");
          expect(prompt).toContain("【rules/formula】");
        }
        if (lesson) expect(prompt).toContain("【rules/after-wrong】");
      }
    });
  },
);

it("控件后只执行查询、画图与记录，所有工具均明确归类", async () => {
  const blocked = [
    "ask_confirm",
    "ask_question",
    "open_question",
    "open_probe",
    "propose_study",
    "show_scope",
    "settle",
    "log_paper",
    "set_phase",
    "plan_init",
  ];
  const allowed = [
    "notes_read",
    "notes_search",
    "find_points",
    "exam_focus",
    "coverage",
    "bank_get",
    "bank_search",
    "next_question",
    "next_probe",
    "scope_report",
    "draw_figure",
    "log_mistake",
    "record_question",
    "grade_answer",
    "scope_mark",
    "map_routes",
    "mark_taught",
    "plan_update",
  ];
  expect(tools.map((t) => t.name).sort()).toEqual([...allowed, ...blocked].sort());
  const calls = ["ask_confirm", ...allowed, ...blocked].map((name) => fauxToolCall(name, {}));
  const executed: string[] = [];
  const results = await runBatch(
    calls,
    async (c) => {
      executed.push(c.name);
      return { output: c.name, terminal: c.name === "ask_confirm" };
    },
    () => {},
  );
  expect(executed).toEqual(["ask_confirm", ...allowed]);
  expect(results.filter((r) => r.isError)).toHaveLength(blocked.length);
  expect(results).toHaveLength(calls.length);
});

it.each([true, false])(
  "历史题卡当前等待状态 %s 随返回一起复用，不误标同条回复的记录",
  (waiting) => {
    const turn = new ToolTurn(
      [
        {
          id: "a",
          role: "assistant",
          parts: [
            { type: "tool_call", name: "open_question", id: "q", input: { id: "q-polar" } },
            { type: "tool_call", name: "mark_taught", id: "m", input: { point: "积分" } },
          ],
        },
        {
          id: "b",
          role: "tool",
          parts: [
            { type: "tool_result", name: "open_question", id: "q", output: "已出题" },
            { type: "tool_result", name: "mark_taught", id: "m", output: "已记录" },
          ],
        },
      ],
      new Set(waiting ? ["a"] : []),
    );
    expect(turn.before(fauxToolCall("open_question", { id: "q-polar" }))).toEqual({
      output: "已出题",
      terminal: waiting,
    });
    expect(turn.before(fauxToolCall("mark_taught", { point: "积分" }))).toEqual({
      output: "已记录",
      terminal: false,
    });
  },
);

it("旧会话直接讲题首轮保留画图和检查，判分工具等作答后加载", () => {
  const load = {
    phase: null,
    subject: "数学",
    mode: "explain",
    directLesson: true,
    arranged: false,
  } as const;
  const first = studyLoad({ ...load, firstTurn: true }).names;
  for (const name of ["draw_figure", "ask_question", "open_question", "set_phase"])
    expect(first.has(name)).toBe(true);
  for (const name of ["grade_answer", "log_mistake", "plan_init", "record_question"]) {
    expect(first.has(name)).toBe(false);
    expect(studyLoad({ ...load, firstTurn: false }).names.has(name)).toBe(true);
  }
});

it("安排申报的模式与当前模式一致，标记讲过只接受已有考点路径的提示", () => {
  const load = { mode: "challenge", subject: "数学", phase: null, arranged: true } as const;
  const defs = requestTools(
    tools,
    load,
    { mode: "challenge", phase: null, a: null, waiting: false, clarified: false },
    undefined,
  );
  expect(defs.find((t) => t.name === "propose_study")?.parameters).toMatchObject({
    properties: { mode: { enum: ["challenge"] } },
  });
  const mark = tools.find((t) => t.name === "mark_taught");
  expect(mark?.description).toContain("没有就不调用");
  expect(JSON.stringify(mark?.parameters)).toContain("完整考点 id");
});
