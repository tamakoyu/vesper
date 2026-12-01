/**
 * 从学习会话入口走一遍“函数基础”摸底（假模型按剧本调用工具，题目是合成题）：
 * 缺主考题的细点拿到单步诊断 → 答错讲解后再做对记为提示后做对 → 无提示复验 →
 * 提前结束保留余项 → 新会话接着测，上次结论带入、改判后撤回。
 */
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  getCurrentTools,
} from "@earendil-works/pi-ai";
import { exactPoints, topicScope } from "@vesper/core";
import { type Database, migrate, openDatabase, questions, SettingsRepo } from "@vesper/db";
import { MemorySecretStore, ModelService } from "@vesper/models";
import { afterEach, expect, it } from "vitest";
import { SessionEngine } from "./engine.ts";
import { setScopeRoutePin } from "./scope.ts";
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
