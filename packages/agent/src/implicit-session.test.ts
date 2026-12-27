/**
 * 从学习会话入口走一遍“函数基础”摸底（假模型按剧本调用工具，题目是合成题）：
 * 缺主考题的细点拿到单步诊断 → 答错讲解后再做对记为提示后做对 → 无提示复验 →
 * 提前结束保留余项 → 新会话接着测，上次结论带入、改判后撤回。
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  getCurrentSystemPrompt,
  getCurrentTools,
} from "@earendil-works/pi-ai";
import { DIAGNOSTIC_DRILLS, exactPoints, topicScope } from "@vesper/core";
import {
  type Database,
  type MessagePart,
  migrate,
  openDatabase,
  questions,
  SettingsRepo,
} from "@vesper/db";
import { MemorySecretStore, ModelService } from "@vesper/models";
import { afterEach, expect, it } from "vitest";
import { SessionEngine } from "./engine.ts";
import { setScopeRoutePin } from "./scope.ts";
import { StudyTimer } from "./study-time.ts";
import type { SessionEvent, WidgetView } from "./types.ts";

let d: Database;
afterEach(() => d?.close());
const id = (name: string) => exactPoints("数学", [name])[0]?.id ?? "";
const drain = async (it: AsyncGenerator<SessionEvent>) => {
  const out: SessionEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
};
const widgetOf = (events: SessionEvent[]) => {
  const w = events.filter((e) => e.type === "widget" && !e.update).at(-1);
  if (w?.type !== "widget") throw new Error("没有控件");
  return w.widget;
};
const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
  fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
/** 判分时要用学生刚交的控件 id，从最后一条作答消息里取。 */
const grade =
  (result: string): FauxResponseFactory =>
  (context) => {
    const text = JSON.stringify(context.messages.at(-1));
    const widgetId = /控件 ([\w-]+)/.exec(text)?.[1] ?? "";
    return call("grade_answer", { widgetId, result, feedback: "合成剧本判分" });
  };

async function setup() {
  d = openDatabase(":memory:");
  migrate(d.sqlite);
  const settings = new SettingsRepo(d.db);
  await settings.set("models.slots", { main: { provider: "faux", model: "faux-echo" } });
  const models = new ModelService({
    secrets: new MemorySecretStore(),
    withFaux: { tokensPerSecond: 0 },
  });
  await d.db
    .insert(questions)
    .values({
      id: "implicit",
      subject: "数学",
      source: "真题",
      paper: "2013 数学一",
      year: 2013,
      number: "9",
      type: "填空",
      stem: "合成样题：由方程确定的函数，求数列差商的极限",
      answer: "1",
    })
    .run();
  let t = Date.parse("2026-11-24T02:00:00Z");
  const engine = new SessionEngine({ database: d, models, settings, now: () => (t += 1000) });
  return { engine, models };
}

const scopeState = (sessionId: string) => {
  const row = d.sqlite
    .prepare(
      "SELECT payload, state FROM widgets WHERE session_id=? AND kind='scope' ORDER BY rowid DESC LIMIT 1",
    )
    .get(sessionId);
  return {
    payload: JSON.parse(String(row?.payload)) as WidgetView["payload"],
    state: JSON.parse(String(row?.state)) as WidgetView["state"],
  };
};
const toolOutput = (sessionId: string, name: string) =>
  d.sqlite
    .prepare(
      "SELECT parts FROM messages WHERE session_id=? AND role='tool' AND parts LIKE ? ORDER BY seq DESC LIMIT 1",
    )
    .get(sessionId, `%"name":"${name}"%`)?.parts as string;

it("函数基础摸底：缺题细点单步诊断、提示后做对、提前结束，再在新会话接着测", async () => {
  const { engine, models } = await setup();
  const point = id("隐函数的概念");

  // 1. 学生要摸底，模型查专题后画范围
  models.scriptFaux([
    (context) => {
      expect(getCurrentTools(context.messages).some((tool) => tool.name === "next_probe")).toBe(
        false,
      );
      return call("set_phase", { phase: "diagnose", reason: "全面摸底函数基础" });
    },
    (context) => {
      expect(getCurrentTools(context.messages).some((tool) => tool.name === "next_probe")).toBe(
        true,
      );
      return call("exam_focus", { point: "函数基础" });
    },
    call("show_scope", { title: "函数基础", topic: "函数基础" }),
  ]);
  const start = await drain(
    engine.send({ text: "帮我对数学一的函数基础全面摸底，今天时间不多。", subject: "数学" }),
  );
  const sessionA = (start[0] as { sessionId: string }).sessionId;
  const focus = toolOutput(sessionA, "exam_focus");
  expect(focus).toContain("implicit-value");
  expect(focus).toContain("仅作前置");
  const scope = widgetOf(start);
  const why = scope.payload.scope?.flatMap((g) => g.points).find((p) => p.id === point)?.why;
  expect(why).toContain("可用单步诊断 implicit-value");
  // 学生指定优先确认这一点，把它移进本批后再出单步题。
  const pinned = await setScopeRoutePin(d, scope.id, point, "now");
  expect(pinned.state?.scope?.route?.now).toContain(point);

  // 2. 确认范围后出单步题，学生把 f(0) 当成 0
  models.scriptFaux([
    call("open_probe", { originalId: "implicit", drillId: "implicit-value", stage: "probe" }),
  ]);
  const probe = widgetOf(await drain(engine.answer(scope.id, { choice: ["就测这些"] })));
  expect(probe.payload.adaptation?.id).toBe("implicit");
  models.scriptFaux([
    grade("wrong"),
    fauxAssistantMessage([fauxText("不对。$y$ 是 $x$ 的函数，$f(0)$ 要从方程本身求。")]),
  ]);
  await drain(engine.answer(probe.id, { text: "0" }));

  // 3. 讲解后再出同一道，做对记为提示后做对，再无提示复验
  models.scriptFaux([
    call("open_probe", { originalId: "implicit", drillId: "implicit-value", stage: "probe" }),
  ]);
  const retry = widgetOf(await drain(engine.send({ sessionId: sessionA, text: "懂了，再来" })));
  models.scriptFaux([
    call("scope_mark", { marks: [{ id: point, mark: "hinted", reason: "讲解后代入 x=0 求出 1" }] }),
    call("open_probe", { originalId: "implicit", drillId: "implicit-value", stage: "transfer" }),
  ]);
  const transfer = widgetOf(await drain(engine.answer(retry.id, { text: "1" })));
  expect(d.sqlite.prepare("SELECT result FROM answer_events ORDER BY at").all()).toEqual([
    { result: "wrong" },
    { result: "hinted" },
  ]);
  expect(scopeState(sessionA).state?.scope?.marks[point]).toBe("hinted");
  await drain(engine.answer(transfer.id, { text: "y=2x+1" }));

  // 4. 无提示复验做对后定为会；学生提前结束，余项保留
  models.scriptFaux([
    call("scope_mark", {
      marks: [{ id: point, mark: "known", reason: "无提示复验先求出 y(0)=1 再写切线" }],
    }),
    call("plan_init", { title: "函数基础补测", nodes: [{ id: "n1", label: "测余下的函数基础" }] }),
    fauxAssistantMessage([fauxText("本次只测了隐函数的概念，其余留到下次。")]),
  ]);
  await drain(engine.send({ sessionId: sessionA, text: "今天到这里，直接给我报告。" }));
  const a = scopeState(sessionA).state?.scope;
  expect(a?.marks[point]).toBe("known");
  const total = scopeState(sessionA).payload.scope?.flatMap((g) => g.points).length ?? 0;
  expect(total).toBeGreaterThan(topicScope("数学", "函数基础").points.length);
  const thisTime = a?.route?.now ?? [];
  expect(thisTime).toContain(point);
  expect(thisTime.length).toBeLessThan(total);
  const skipped = thisTime.filter((id) => id !== point);
  expect(Object.keys(a?.marks ?? {}).filter((id) => a?.marks[id] === "skip")).toEqual(skipped);
  const closed = (await engine.getSession(sessionA))?.widgets.find((w) => w.kind === "scope");
  const closedMarks = closed?.state?.scope?.marks ?? {};
  expect(Object.keys(closedMarks).filter((id) => closedMarks[id] === "skip")).toEqual(skipped);

  // 5. 新会话接着测：上次有作答依据的结论带入，其余待测
  models.scriptFaux([call("show_scope", { title: "函数基础（续）", topic: "函数基础" })]);
  const next = await drain(engine.send({ text: "接着上次的函数基础摸底。", subject: "数学" }));
  const sessionB = (next[0] as { sessionId: string }).sessionId;
  const b = scopeState(sessionB);
  expect(b.payload.topic).toBe("函数基础");
  expect(b.state?.scope?.marks).toEqual({ [point]: "known" });
  expect(b.state?.scope?.reasons?.[point]?.session).toBe(sessionA);
  const output = JSON.parse(toolOutput(sessionB, "show_scope"))[0];
  const summary = JSON.parse(output.output);
  expect(summary.四档).toEqual({ 已会: 1, 已知不会: 0, 大概会: 0, 没测过: total - 1 });
  expect(summary.待测).toEqual(b.state?.scope?.route?.now);
  expect(summary.待测).not.toContain(point);

  // 6. 学生把上次那次复验改判为错，带入的结论随之撤回
  d.sqlite.exec("UPDATE answer_events SET result='wrong' WHERE result='correct'");
  const view = await engine.getSession(sessionB);
  const reopened = view?.widgets.find((w) => w.kind === "scope");
  expect(reopened?.state?.scope?.marks[point]).toBeUndefined();
});

const opening = "带我学一下行列式相关章节，在笔记里已经有相关内容，按那个来教就可以";
const chosen = { kind: "chapter-study", depth: "intro", minutes: 120 } as const;
const definition = id("行列式的概念");
const property = id("行列式的基本性质");
const determinantPlan = {
  title: "行列式",
  nodes: [
    { id: "a", label: "定义", pointIds: [definition] },
    { id: "b", label: "性质", pointIds: [property], after: ["a"] },
  ],
};
const task = {
  type: "填空",
  subject: "数学",
  stem: "合成题，填一步",
  answer: "1",
  pointIds: [definition],
  step: true,
};
const teaching =
  "二阶行列式等于主对角线两数的积减去副对角线两数的积。例如两条对角线的乘积是 6 和 5，结果就是 1。";
const batch = (...calls: ReturnType<typeof fauxToolCall>[]) =>
  fauxAssistantMessage(calls, { stopReason: "toolUse" });

it.each([chosen, null])("行列式开场，设置 %j，服务端拒绝测底和未讲先考", async (setupValue) => {
  const { engine, models } = await setup();
  expect(definition).toBeTruthy();
  const phase = (phase: string) => fauxToolCall("set_phase", { phase, reason: "测试" });
  const q = fauxToolCall("ask_question", task);
  const confirm = fauxToolCall("ask_confirm", { question: "先做一道？", options: ["选项"] });
  models.scriptFaux([
    (context) => {
      const names = getCurrentTools(context.messages).map((t) => t.name);
      expect(names).not.toContain("next_probe");
      expect(names).not.toContain("scope_mark");
      expect(names).not.toContain("ask_question");
      expect(getCurrentSystemPrompt(context.messages)).toContain("从零学习");
      return batch(
        phase("diagnose"),
        fauxToolCall("next_probe", {}),
        fauxToolCall("scope_mark", {}),
        fauxToolCall("open_probe", {}),
        fauxToolCall("open_question", { id: "implicit" }),
        q,
        confirm,
      );
    },
    batch(
      phase("plan"),
      fauxToolCall("show_scope", {
        topic: "行列式",
        title: "行列式",
        purpose: "diagnosis",
        question: "就测这些吗？",
        retest: [definition],
      }),
    ),
    call("plan_init", determinantPlan),
    fauxAssistantMessage([fauxText("这次按笔记先学定义，再学性质。"), confirm, confirm], {
      stopReason: "toolUse",
    }),
  ]);
  const start = await drain(engine.send({ text: opening, subject: "数学", setup: setupValue }));
  const sid = (start[0] as { sessionId: string }).sessionId;
  const view = await engine.getSession(sid);
  expect(view?.phase).toBe("plan");
  expect(view?.setupV2).toMatchObject({ version: 2, mode: "learn", probe: "none" });
  expect(view?.widgets.map((w) => w.kind)).toEqual(["scope", "confirm"]);
  const scope = view?.widgets[0];
  expect(scope?.payload.purpose).toBe("learning");
  expect(scope?.status).toBe("answered");
  expect(scope?.state?.scope?.progress).toBeUndefined();
  const route = scope?.state?.scope?.route;
  expect(route?.warmup).toBeUndefined();
  expect(route?.now).toContain(definition);
  expect([...(route?.now ?? []), ...(route?.later ?? [])]).toContain(property);
  expect(route?.minutes).toBe(setupValue ? 120 : 60);
  const timer = new StudyTimer({ database: d });
  expect(timer.state(sid)?.targetMinutes).toBe(setupValue ? 120 : 60);
  expect(toolOutput(sid, "show_scope")).not.toContain("就测这些");
  for (const name of ["next_probe", "scope_mark", "open_probe", "open_question", "ask_question"])
    expect(toolOutput(sid, name)).toContain('"isError":true');
  expect(
    start.filter((e) => e.type === "tool" && e.name === "set_phase" && e.status === "error"),
  ).toHaveLength(1);
  expect(widgetOf(start).payload.stem).toContain("计划");

  models.scriptFaux([
    batch(
      phase("teach"),
      fauxToolCall("plan_update", { nodeId: "a", status: "doing" }),
      q,
      phase("practice"),
      confirm,
    ),
    batch(q),
    fauxAssistantMessage([fauxText("现在我们正式开始学习行列式这一章的内容。"), q], {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage([fauxText("先来测一下你对行列式的掌握情况。"), q], {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage(
      [fauxText(teaching), fauxToolCall("ask_question", { ...task, pointIds: [property] }), q],
      { stopReason: "toolUse" },
    ),
  ]);
  const after = await drain(engine.answer(widgetOf(start).id, { choice: ["就按这个来"] }));
  expect(
    after.filter((e) => e.type === "tool" && e.name === "ask_question" && e.status === "error"),
  ).toHaveLength(5);
  expect(widgetOf(after).payload.step).toBe(true);
  expect((await engine.getSession(sid))?.widgets.map((w) => w.kind)).toEqual([
    "scope",
    "confirm",
    "blank",
  ]);
  models.scriptFaux([
    batch(
      fauxToolCall("grade_answer", {
        widgetId: widgetOf(after).id,
        result: "correct",
        feedback: "对",
      }),
      phase("practice"),
      fauxToolCall("ask_question", { ...task, step: false, difficulty: 2 }),
    ),
  ]);
  const check = widgetOf(await drain(engine.answer(widgetOf(after).id, { text: "1" })));
  expect(check.payload.step).toBeUndefined();
  expect(check.payload.phase).toBe("practice");
});

it("学习路线后断开可恢复，恢复时仍不能直接测底", async () => {
  const { engine, models } = await setup();
  models.scriptFaux([
    call("show_scope", { title: "行列式", topic: "行列式" }),
    fauxAssistantMessage("中断的回复", {
      stopReason: "error",
      errorMessage: "Insufficient Balance",
    }),
  ]);
  const events = await drain(engine.send({ text: opening, setup: chosen }));
  const sid = (events[0] as { sessionId: string }).sessionId;
  expect(await engine.prepareResume(sid)).toBeNull();
  models.scriptFaux([
    batch(
      fauxToolCall("set_phase", { phase: "diagnose", reason: "重试" }),
      fauxToolCall("next_probe", {}),
      fauxToolCall("ask_question", task),
    ),
    fauxAssistantMessage("接着安排计划"),
  ]);
  const again = await drain(engine.resume(sid));
  expect(again.filter((e) => e.type === "tool" && e.status === "error")).toHaveLength(3);
  expect((await engine.getSession(sid))?.widgets.map((w) => w.kind)).toEqual(["scope"]);
});

it("接着学半章，智能判断保留大量已会点，压缩讲解而不热身", async () => {
  const { engine, models } = await setup();
  const points = topicScope("数学", "行列式").points;
  expect(points.length).toBeGreaterThan(3);
  const previous = points.slice(0, Math.floor(points.length / 2));
  const route = call("show_scope", { title: "行列式", topic: "行列式" });
  models.scriptFaux([
    route,
    call("plan_init", {
      title: "行列式",
      nodes: previous.map((p, i) => ({
        id: String(i),
        label: p.name,
        pointIds: [p.id],
        status: "done",
      })),
    }),
    call("set_phase", { phase: "teach", reason: "继续讲" }),
    fauxAssistantMessage("先学完上半章。"),
  ]);
  const earlier = await drain(engine.send({ text: opening, setup: chosen, subject: "数学" }));
  const priorId = earlier.find((e) => e.type === "session")?.sessionId;
  const priorAt = Date.parse("2026-11-19T02:00:00Z");
  d.sqlite
    .prepare("UPDATE widgets SET created_at=? WHERE session_id=?")
    .run(priorAt, String(priorId));
  for (const [i, p] of previous.entries()) {
    for (let j = 0; j < 8; j++) {
      d.sqlite
        .prepare(
          "INSERT INTO answer_events(id,question_id,at,result,context,point_ids) VALUES (?,'implicit',?,'correct','quick',?)",
        )
        .run(`e${i}-${j}`, priorAt + 1000 + j, JSON.stringify([p.id]));
    }
  }
  models.scriptFaux([route, call("next_probe", {}), fauxAssistantMessage("沿用笔记顺序。")]);
  const start = await drain(
    engine.send({
      text: "接着学行列式，按笔记教",
      subject: "数学",
      setup: { depth: "intro", minutes: 30 },
    }),
  );
  const w = widgetOf(start);
  expect(w.payload.purpose).toBe("learning");
  expect(w.state?.scope?.progress).toBeUndefined();
  const r = w.state?.scope?.route;
  expect(r?.kind).toBe("chapter-study");
  expect(r?.warmup).toBeUndefined();
  expect(r?.details?.resume).toEqual({
    sessionId: priorId,
    learned: previous.length,
    mastered: previous.length,
    confirm: [],
  });
  expect(r?.details?.compressible).toEqual(expect.arrayContaining(previous.map((p) => p.id)));
  expect(r?.details?.completed).toEqual([]);
  expect(r?.details?.done).toEqual([]);
  expect(r?.details?.queue).toEqual(expect.arrayContaining(points.map((p) => p.id)));
  expect(start.filter((e) => e.type === "widget")).toHaveLength(1);
  expect(start).toContainEqual(
    expect.objectContaining({ type: "tool", name: "next_probe", status: "error" }),
  );
});

it("从零讲完后答错，open_probe 可以补强同一点", async () => {
  const { engine, models } = await setup();
  const drill = DIAGNOSTIC_DRILLS.find((d) => d.id === "implicit-value");
  const pointIds = [drill?.pointId ?? ""];
  expect(pointIds[0]).toBeTruthy();
  models.scriptFaux([
    call("set_phase", { phase: "plan", reason: "准备讲" }),
    call("plan_init", { title: "函数", nodes: [{ id: "a", label: "函数值", pointIds }] }),
    batch(
      fauxToolCall("set_phase", { phase: "teach", reason: "开始讲" }),
      fauxToolCall("plan_update", { nodeId: "a", status: "doing" }),
    ),
    fauxAssistantMessage(
      [
        fauxText("要求隐函数在零点的函数值，先把 x=0 代回原方程，解出 y 的值。"),
        fauxToolCall("ask_question", { ...task, pointIds, step: false, difficulty: 2 }),
      ],
      { stopReason: "toolUse" },
    ),
  ]);
  const start = await drain(engine.send({ text: "教我隐函数", subject: "数学" }));
  const correction =
    "先把自变量换成已知的数，等号另一边要跟着换。接着解方程，不能把因变量直接写成自变量的值。";
  models.scriptFaux([
    fauxAssistantMessage(
      [
        fauxText(correction),
        fauxToolCall("open_probe", {
          originalId: "implicit",
          drillId: "implicit-value",
          stage: "probe",
        }),
      ],
      { stopReason: "toolUse" },
    ),
  ]);
  const after = await drain(engine.answer(widgetOf(start).id, { unknown: true }));
  expect(widgetOf(after).payload.drill).toEqual({ id: "implicit-value", stage: "probe" });
  models.scriptFaux([
    fauxAssistantMessage(
      [
        fauxText(correction),
        fauxToolCall("ask_confirm", { question: "再测一下？", options: ["测底"] }),
      ],
      { stopReason: "toolUse" },
    ),
  ]);
  const stuck = await drain(engine.answer(widgetOf(after).id, { unknown: true }));
  expect(widgetOf(stuck).payload.options?.map((o) => o.text)).toEqual([
    "换一个点",
    "今天先到这，结算",
  ]);
});

it("旧会话保留诊断进度，含批改表的讲题只在读取时转换，存档只读", async () => {
  const { engine, models } = await setup();
  d.sqlite.exec(`INSERT INTO sessions(id,title,phase,setup,updated_at,archived_from) VALUES
   ('old','旧会话','diagnose','{"kind":"chapter-study"}',0,null),
   ('archive','讲题','review','{"kind":"question"}',0,'learnharness');
   INSERT INTO widgets(id,session_id,message_id,kind,payload,state,status,created_at)
   VALUES('grade','archive','old-message','grading','{"stem":"批改表","rows":[]}',NULL,'answered',0);`);
  const archive = await engine.getSession("archive");
  expect(archive?.setupV2?.mode).toBe("paper-review");
  expect(archive?.readOnly).toBe(true);
  expect((await drain(engine.send({ sessionId: "archive", text: "继续" })))[0]).toMatchObject({
    type: "error",
    message: expect.stringContaining("只读"),
  });
  expect((await engine.getSession("old"))?.setupV2?.mode).toBe("learn");
  models.scriptFaux([call("show_scope", { title: "行列式", topic: "行列式" })]);
  const old = widgetOf(await drain(engine.send({ sessionId: "old", text: "继续" })));
  expect(old.payload.purpose).toBe("diagnosis");
  expect(old.status).toBe("open");
  expect(d.sqlite.prepare("SELECT setup FROM sessions ORDER BY id").all()).toEqual([
    { setup: '{"kind":"question"}' },
    { setup: '{"kind":"chapter-study"}' },
  ]);
});

it("点选复习却明确要求从零，确认意图后不再确认计划", async () => {
  const { engine, models } = await setup();
  const start = await drain(
    engine.send({ text: opening, setup: { kind: "chapter-review", minutes: 60 } }),
  );
  const first = widgetOf(start);
  expect(first.payload.modeChoice).toBe(true);
  const sid = start.find((e) => e.type === "session")?.sessionId ?? "";
  models.scriptFaux([
    batch(
      fauxToolCall("set_phase", { phase: "plan", reason: "排计划" }),
      fauxToolCall("plan_init", determinantPlan),
      fauxToolCall("ask_confirm", { question: "再确认？", options: ["好"] }),
    ),
    call("set_phase", { phase: "diagnose", reason: "先测" }),
    fauxAssistantMessage("直接讲解。"),
  ]);
  const next = await drain(engine.answer(first.id, { choice: ["从零学习"] }));
  expect(next.filter((e) => e.type === "tool" && e.status === "error")).toHaveLength(2);
  const view = await engine.getSession(sid);
  expect(view?.setupV2).toMatchObject({ mode: "learn", probe: "none", minutes: 60 });
  expect(view?.widgets).toHaveLength(1);
  expect(view?.phase).toBe("plan");
});

it("明确只想测时先确认，选择复习可以进入诊断", async () => {
  const { engine, models } = await setup();
  const start = await drain(engine.send({ text: "我只想测一下行列式", setup: chosen }));
  const first = widgetOf(start);
  expect(first.payload.modeChoice).toBe(true);
  models.scriptFaux([
    call("set_phase", { phase: "diagnose", reason: "学生要求" }),
    call("show_scope", { title: "行列式", topic: "行列式" }),
  ]);
  const result = await drain(engine.answer(first.id, { choice: ["复习查漏"] }));
  const sid = start.find((e) => e.type === "session")?.sessionId ?? "";
  expect((await engine.getSession(sid))?.setupV2).toMatchObject({
    mode: "refresh",
    probeOnly: true,
  });
  expect(widgetOf(result).payload.purpose).toBe("diagnosis");
});

it("行列式按笔记从零学，到首张题卡（含）最多六次真实工具调用", async () => {
  const { engine, models } = await setup();
  const vault = mkdtempSync(join(tmpdir(), "l4-opening-"));
  try {
    writeFileSync(
      join(vault, "行列式.md"),
      `# 行列式\n## 定义\n==先看二阶==\n${"合成笔记".repeat(4000)}\n★ 副对角线前有负号`,
    );
    await new SettingsRepo(d.db).set("notes.vaultPath", vault);
    const requests: string[] = [];
    models.scriptFaux([
      (ctx) => {
        const user = String(ctx.messages.find((m) => m.role === "user")?.content);
        expect(user).toContain("【开场资料");
        expect(user).toContain("==先看二阶==");
        expect(user).toContain("★ 副对角线前有负号");
        expect(user).toContain(definition);
        expect(user.length - opening.length).toBeLessThan(2400);
        requests.push(user);
        return batch(
          fauxToolCall("set_phase", { phase: "plan", reason: "按笔记安排" }),
          fauxToolCall("show_scope", { topic: "行列式", title: "行列式" }),
        );
      },
      (ctx) => {
        expect(String(ctx.messages.find((m) => m.role === "user")?.content)).toEqual(requests[0]);
        return call("plan_init", {
          ...determinantPlan,
          nodes: determinantPlan.nodes.map((n, i) => ({ ...n, status: i ? "todo" : "doing" })),
        });
      },
      (ctx) => {
        expect(String(ctx.messages.find((m) => m.role === "user")?.content)).not.toContain(
          "开场资料",
        );
        return fauxAssistantMessage(
          [
            fauxText("按笔记先看二阶定义，再学性质。"),
            fauxToolCall("ask_confirm", {
              question: "按计划开始吗？",
              options: ["就按这个来", "调整"],
            }),
          ],
          { stopReason: "toolUse" },
        );
      },
    ]);
    const first = await drain(engine.send({ text: opening, setup: chosen }));
    expect(first.filter((e) => e.type === "error")).toEqual([]);
    const confirm = widgetOf(first);
    expect(confirm.kind).toBe("confirm");
    models.scriptFaux([
      call("set_phase", { phase: "teach", reason: "从定义开始" }),
      fauxAssistantMessage([fauxText(teaching), fauxToolCall("ask_question", task)], {
        stopReason: "toolUse",
      }),
    ]);
    const after = await drain(engine.answer(confirm.id, { choice: ["就按这个来"] }));
    expect(widgetOf(after).payload.step).toBe(true);
    const sid = String(first.find((e) => e.type === "session")?.sessionId);
    const question = d.sqlite
      .prepare(`SELECT m.seq FROM widgets w JOIN messages m ON m.id=w.message_id
      WHERE w.session_id=? AND w.question_id IS NOT NULL ORDER BY m.seq LIMIT 1`)
      .get(sid);
    expect(question).toBeDefined();
    // 原文 2.2 按消息里的 tool_call 计数，同批调用逐个计。最后一次调用的结果在下一条消息。
    const parts = d.sqlite
      .prepare(`SELECT seq,role,parts FROM messages WHERE session_id=? ORDER BY seq`)
      .all(sid);
    const untilFirst = parts.filter((m) => Number(m.seq) <= Number(question?.seq));
    expect(untilFirst.filter((m) => m.role === "user")).toHaveLength(2);
    const calls = untilFirst
      .flatMap((m) => JSON.parse(String(m.parts)) as MessagePart[])
      .filter((p) => p.type === "tool_call");
    const results = parts
      .flatMap((m) => JSON.parse(String(m.parts)) as MessagePart[])
      .filter((p) => p.type === "tool_result");
    expect(calls.map((c) => c.name)).toEqual([
      "set_phase",
      "show_scope",
      "plan_init",
      "ask_confirm",
      "set_phase",
      "ask_question",
    ]);
    expect(calls.length).toBeLessThanOrEqual(6);
    expect(results.map((r) => r.id)).toEqual(calls.map((c) => c.id));
    expect(results.every((r) => !r.isError)).toBe(true);
    expect(JSON.stringify(parts)).not.toContain("【开场资料");
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});

it("同回合跨请求、乱序参数和并行重复检索被拒，下一回合重新查", async () => {
  const { engine, models } = await setup();
  const q = { query: "隐函数", subject: "数学" };
  models.scriptFaux([
    call("bank_search", q),
    fauxAssistantMessage(
      [
        fauxToolCall("bank_search", { subject: q.subject, query: q.query }),
        fauxToolCall("bank_search", q),
      ],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("查过了。"),
  ]);
  const start = await drain(engine.send({ text: "看看题库里的隐函数", subject: "数学" }));
  const sid = (start[0] as { sessionId: string }).sessionId;
  expect(toolOutput(sid, "bank_search").match(/本回合已查过相同参数/g)).toHaveLength(2);
  models.scriptFaux([call("bank_search", q), fauxAssistantMessage("再查一次。")]);
  await drain(engine.send({ sessionId: sid, text: "再查一次" }));
  expect(toolOutput(sid, "bank_search")).not.toContain("本回合已查过相同参数");
});

it("练习一回合只查一次，换关键词或追加 bank_get 也不能反复查", async () => {
  const { engine, models } = await setup();
  // 只有拿到可用题面才消耗机会，放入一道确实命中的合成题。
  d.sqlite.exec(
    "INSERT INTO questions(id,subject,source,type,stem,answer) VALUES ('candidate','数学','习题','填空','合成题','1');INSERT INTO question_difficulty VALUES ('candidate',2,1,'ai',0)",
  );
  d.sqlite
    .prepare("INSERT INTO question_points VALUES ('candidate',?,'tested',0,'ai')")
    .run(id("奇偶性"));
  models.scriptFaux([
    call("set_phase", { phase: "practice", reason: "专项练习" }),
    call("next_question", { pointId: id("奇偶性") }),
    call("bank_search", { query: "奇偶性" }),
    call("bank_get", { id: "implicit" }),
    fauxAssistantMessage("本次自行出题。"),
  ]);
  const start = await drain(
    engine.send({ text: "专项练习", subject: "数学", setup: { version: 2, mode: "practice" } }),
  );
  const sid = (start[0] as { sessionId: string }).sessionId;
  expect(toolOutput(sid, "next_question")).toContain("AI 出题");
  for (const name of ["bank_search", "bank_get"])
    expect(toolOutput(sid, name)).toContain("本题已选过一次");
});
