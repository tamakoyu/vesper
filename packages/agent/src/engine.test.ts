/**
 * 会话引擎的端到端测试：用 pi-ai 的假模型按剧本回复（不联网、不花钱），走一遍
 * 测底出题 → 答错自动记录 → 补错因讲解 → 画计划图 → 自编填空题 → 模型判分 → 学生纠正。
 */
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  getCurrentSystemPrompt,
  getCurrentTools,
  type ToolCall,
} from "@earendil-works/pi-ai";
import { exactPoints, type PlotSpec, topicScope } from "@vesper/core";
import {
  type Database,
  migrate,
  openDatabase,
  questions,
  ScoreRepo,
  SettingsRepo,
} from "@vesper/db";
import { contentTokens, MemorySecretStore, ModelService } from "@vesper/models";
import { afterEach, describe, expect, it } from "vitest";
import { needsExplanation, SessionEngine } from "./engine.ts";
import { saveImage, saveTextFile } from "./files.ts";
import { studentNotePreference } from "./note-access.ts";
import { sessionTranscript } from "./note-draft.ts";
import { buildSystemPrompt } from "./prompt.ts";
import { PROMPTS } from "./prompts.gen.ts";
import { pointStats } from "./scope.ts";
import { leafCoverage } from "./study/sky.ts";
import {
  previewArrangement,
  readArrangement,
  studyContinuation,
  submitArrangement,
} from "./study-arrangement.ts";
import { studyFlow } from "./study-flow.ts";
import { studySummary } from "./study-summary.ts";
import { StudyTimer } from "./study-time.ts";
import { ToolTurn } from "./tool-turn.ts";
import { loadPlan } from "./tools.ts";
import type { SessionEvent, WidgetView } from "./types.ts";
import { createWidget } from "./widgets.ts";

let d: Database;
let open = false;
let sessionDir: string | undefined;
afterEach(() => {
  if (open) d.close();
  open = false;
  if (sessionDir) rmSync(sessionDir, { recursive: true, force: true });
  sessionDir = undefined;
});

function reopenStudy(models: ModelService) {
  sessionDir = mkdtempSync(join(tmpdir(), "vesper-resume-"));
  const path = join(sessionDir, "study.db");
  d.sqlite.prepare("VACUUM INTO ?").run(path);
  d.close();
  open = false;
  d = openDatabase(path);
  open = true;
  expect(migrate(d.sqlite)).toEqual([]);
  return new SessionEngine({ database: d, models, settings: new SettingsRepo(d.db) });
}

async function setup(filesDir?: string, timed = false) {
  d = openDatabase(":memory:");
  open = true;
  migrate(d.sqlite);
  const settings = new SettingsRepo(d.db);
  await settings.set("models.slots", { main: { provider: "faux", model: "faux-echo" } });
  await settings.set("exam.date", "2027-12-18");
  const models = new ModelService({
    secrets: new MemorySecretStore(),
    withFaux: { tokensPerSecond: 0 },
  });
  await d.db
    .insert(questions)
    .values({
      id: "q-polar",
      subject: "数学",
      source: "真题",
      paper: "2024 数学一",
      year: 2024,
      number: "3",
      type: "单选",
      stem: "设 $D=\\{x^2+y^2\\le 2x\\}$，则 $\\iint_D \\sqrt{x^2+y^2}\\,d\\sigma=$",
      options: [
        { key: "A", text: "16/9" },
        { key: "B", text: "32/9" },
      ],
      answer: "B",
      score: 5,
      topics: ["二重积分", "极坐标"],
    })
    .run();
  let t = Date.parse("2026-11-23T02:00:00Z");
  const engine = new SessionEngine({
    database: d,
    models,
    settings,
    now: () => (t += 1000),
    retryDelayMs: 0,
    ...(timed ? { timer: new StudyTimer({ database: d, now: () => t }) } : {}),
    ...(filesDir ? { filesDir } : {}),
  });
  return { engine, models };
}

const drain = async (it: AsyncGenerator<SessionEvent>) => {
  const out: SessionEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
};
const one = (sql: string, ...a: string[]) =>
  d.sqlite.prepare(sql).get(...a) as Record<string, unknown>;

describe("画图讲解", () => {
  const figure: PlotSpec = {
    type: "plot",
    x: ["-pi", "pi"],
    elements: [{ type: "func", expr: "tan(x)", hi: true }],
  };
  const draw = (caption = "注意渐近线两侧", spec: PlotSpec = figure) =>
    fauxToolCall("draw_figure", { figure: spec, caption });
  const call = (...blocks: (ReturnType<typeof fauxText> | ReturnType<typeof fauxToolCall>)[]) =>
    fauxAssistantMessage(blocks, { stopReason: "toolUse" });
  const sessionOf = (events: SessionEvent[]) =>
    events.find((e) => e.type === "session")?.sessionId as string;

  it("请求没给画图，同批进入讲解不能提前用；同批进入结算也不能沿用讲解权限", async () => {
    const { engine, models } = await setup();
    const phase = (phase: string) => fauxToolCall("set_phase", { phase, reason: "切换" });
    models.scriptFaux([
      (ctx) => {
        expect(getCurrentTools(ctx.messages).map((t) => t.name)).not.toContain("draw_figure");
        return call(phase("teach"), draw());
      },
      (ctx) => {
        expect(getCurrentTools(ctx.messages).map((t) => t.name)).toContain("draw_figure");
        expect(ctx.messages.at(-1)).toMatchObject({ role: "toolResult", isError: true });
        return call(
          phase("settle"),
          draw(),
          fauxToolCall("ask_question", { type: "填空", stem: "x", answer: "1", difficulty: 1 }),
        );
      },
      (ctx) => {
        const results = ctx.messages.filter((m) => m.role === "toolResult");
        expect(results.map((m) => m.isError)).toEqual([false, true, false, true, true]);
        expect(JSON.stringify(results.at(-1))).toContain("当前可用：settle");
        return fauxAssistantMessage("小结。");
      },
    ]);
    const events = await drain(engine.send({ text: "复习函数", subject: "数学" }));
    expect(events.at(-1)?.type).toBe("done");
    expect(events.filter((e) => e.type === "figure" || e.type === "widget")).toEqual([]);
    expect(one("SELECT count(*) n FROM widgets").n).toBe(0);
    expect(one("SELECT phase FROM sessions").phase).toBe("settle");
  });
  it("支线可判自己的题，不能用主线控件 id 判分或推进主线", async () => {
    const { engine, models } = await setup();
    models.scriptFaux([
      call(
        fauxToolCall("ask_question", {
          subject: "数学",
          type: "填空",
          stem: "二加三",
          answer: "5",
          difficulty: 1,
        }),
      ),
    ]);
    const ev = await drain(engine.send({ text: "讲加法", subject: "数学" }));
    const widget = ev.find((e) => e.type === "widget")?.widget;
    if (!widget) throw new Error("缺题卡");
    d.sqlite
      .prepare("UPDATE widgets SET status='answered',state=? WHERE id=?")
      .run(JSON.stringify({ pending: true, text: "4" }), widget.id);
    models.scriptFaux([
      (ctx) => {
        expect(getCurrentTools(ctx.messages).map((t) => t.name)).toContain("grade_answer");
        return call(
          fauxToolCall("grade_answer", { widgetId: widget.id, result: "correct", feedback: "对" }),
          fauxToolCall("set_phase", { phase: "practice", reason: "改主线" }),
        );
      },
      (ctx) => {
        const results = ctx.messages.filter((m) => m.role === "toolResult");
        expect(results.map((m) => m.isError)).toEqual([true, true]);
        expect(JSON.stringify(results[0])).toContain("只能判当前会话");
        return fauxAssistantMessage("接着说。");
      },
    ]);
    const branch = await drain(
      engine.send({ text: "能再讲讲吗", branch: { parentId: sessionOf(ev), quote: "二加三" } }),
    );
    expect(branch.at(-1)?.type).toBe("done");
    expect(one("SELECT count(*) n FROM answer_events").n).toBe(0);
    expect(one("SELECT count(*) n FROM session_phases").n).toBe(0);
    expect(
      one("SELECT state->>'$.pending' pending FROM widgets WHERE id=?", widget.id).pending,
    ).toBe(1);
  });
  it("同批只等一次，下一轮仍能重放每条调用及其配对结果", async () => {
    const { engine, models } = await setup();
    const ask = (id: string) =>
      fauxToolCall("ask_confirm", { question: id, options: ["继续"] }, { id });
    models.scriptFaux([
      call(ask("first"), ask("second")),
      (ctx) => {
        expect(ctx.messages.filter((m) => m.role === "toolResult")).toMatchObject([
          { toolCallId: "first", isError: false },
          { toolCallId: "second", isError: true },
        ]);
        return fauxAssistantMessage("接着讲。");
      },
    ]);
    const events = await drain(engine.send({ text: "讲二重积分", subject: "数学" }));
    const cards = events.flatMap((e) => (e.type === "widget" ? [e.widget] : []));
    expect(cards).toHaveLength(1);
    const result = await drain(engine.answer(cards[0]?.id ?? "", { choice: ["继续"] }));
    expect(result.at(-1)?.type).toBe("done");
    expect(one("SELECT count(*) n FROM widgets").n).toBe(1);
  });
  it("收到写入完成事件便断开，恢复时更换调用 id 及参数顺序仍只写一次", async () => {
    const { engine, models } = await setup();
    models.scriptFaux([
      call(fauxToolCall("mark_taught", { point: "二重积分", status: "taught" }, { id: "a" })),
    ]);
    let id = "";
    for await (const event of engine.send({ text: "讲二重积分", subject: "数学" })) {
      if (event.type === "session") id = event.sessionId;
      if (event.type === "tool" && event.status === "done") break;
    }
    expect(one("SELECT count(*) n FROM coverage").n).toBe(1);
    expect(await engine.prepareResume(id)).toBeNull();
    models.scriptFaux([
      (ctx) => {
        expect(ctx.messages.at(-1)).toMatchObject({ role: "toolResult", toolCallId: "a" });
        return call(
          fauxToolCall("mark_taught", { status: "taught", point: "二重积分" }, { id: "b" }),
        );
      },
      fauxAssistantMessage("继续。"),
    ]);
    expect((await drain(engine.resume(id))).at(-1)?.type).toBe("done");
    expect(one("SELECT count(*) n FROM coverage").n).toBe(1);
    expect(one("SELECT count(*) n FROM messages WHERE role='tool'").n).toBe(2);
  });
  it("同一批并行选题被拒三次，模型看完反馈仍能改为出题", async () => {
    const { engine, models } = await setup();
    models.scriptFaux([
      call(fauxToolCall("set_phase", { phase: "practice", reason: "练习" })),
      call(
        ...["二重积分", "极坐标", "定积分", "面积"].map((query) =>
          fauxToolCall("bank_search", { query }),
        ),
      ),
      (ctx) => {
        const results = ctx.messages.filter((m) => m.role === "toolResult").slice(-4);
        expect(results.map((m) => m.isError)).toEqual([false, true, true, true]);
        expect(JSON.stringify(results.slice(1)).match(/本题已选过一次/g)).toHaveLength(3);
        return call(fauxToolCall("open_question", { id: "q-polar" }));
      },
    ]);
    const events = await drain(engine.send({ text: "考我一道", subject: "数学" }));
    expect(events.at(-1)?.type).toBe("done");
    expect(events.filter((e) => e.type === "widget")).toHaveLength(1);
  });

  it("恢复后按回复重算失败，同一批两个越权查询只算一次，第三批才停止", async () => {
    const { engine, models } = await setup();
    const batch = () =>
      call(...["积分", "微分"].map((query) => fauxToolCall("find_points", { query })));
    models.scriptFaux([
      call(fauxToolCall("set_phase", { phase: "settle", reason: "总结" })),
      batch(),
    ]);
    let id = "";
    for await (const e of engine.send({ text: "复习高数", subject: "数学" })) {
      if (e.type === "session") id = e.sessionId;
      if (e.type === "tool" && e.name === "find_points" && e.status === "error") break;
    }
    expect(await engine.prepareResume(id)).toBeNull();
    models.scriptFaux([batch(), batch(), fauxAssistantMessage("不应走到这里")]);
    const events = await drain(engine.resume(id));
    expect(events.at(-1)).toMatchObject({
      type: "error",
      message: expect.stringContaining("连续失败"),
    });
    expect(
      one("SELECT count(*) n FROM messages WHERE role='tool' AND parts LIKE '%find_points%'").n,
    ).toBe(3);
  });

  it.each(["open", "expired"])(
    "恢复后复用题卡返回，按控件实时状态 %s 决定是否继续",
    async (status) => {
      const { engine, models } = await setup();
      const ask = () => call(fauxToolCall("open_question", { id: "q-polar" }));
      models.scriptFaux([ask()]);
      const id = sessionOf(await drain(engine.send({ text: "考我一道" })));
      d.sqlite.prepare("UPDATE widgets SET status=?").run(status);
      // 正常 prepareResume 会挡住已出题的回复，这里直接走恢复入口，模拟重发命中已保存返回。
      models.scriptFaux([ask(), fauxAssistantMessage("继续下一步。")]);
      const events = await drain(engine.resume(id));
      expect(events.at(-1)?.type).toBe("done");
      expect(events.some((e) => e.type === "text")).toBe(status !== "open");
      expect(one("SELECT count(*) n FROM messages WHERE role='assistant'").n).toBe(
        status === "open" ? 1 : 3,
      );
      expect(one("SELECT count(*) n FROM widgets").n).toBe(1);
    },
  );

  it("连续重复失败时不再执行，也不耗尽十二步", async () => {
    const { engine, models } = await setup();
    models.scriptFaux(
      Array.from({ length: 4 }, () => call(fauxToolCall("coverage", { point: "行列式" }))),
    );
    const events = await drain(engine.send({ text: "行列式", subject: "数学" }));
    expect(events.at(-1)).toMatchObject({
      type: "error",
      message: expect.stringContaining("连续失败"),
    });
    expect(one("SELECT count(*) n FROM messages WHERE role='tool'").n).toBe(3);
    expect(
      one("SELECT count(*) n FROM messages WHERE role='tool' AND parts LIKE '%相同参数已被拒绝%'")
        .n,
    ).toBe(2);
  });
  it("非终止画图按顺序推送和存储，下回合压成图注，笔记逐行保留", async () => {
    const { engine, models } = await setup();
    models.scriptFaux([
      call(fauxText("先看坐标轴。"), draw(), fauxText("再看每段的走向。")),
      (ctx) => {
        const input = JSON.stringify(ctx.messages);
        expect(input).toContain("已画出：注意渐近线两侧");
        expect(input).toContain("tan(x)");
        return fauxAssistantMessage("两边都没有连起来。");
      },
    ]);
    const events = await drain(engine.send({ text: "讲正切函数", subject: "数学" }));
    const sid = sessionOf(events);
    expect(events.filter((event) => event.type === "figure")).toMatchObject([
      { type: "figure", caption: "注意渐近线两侧", figure },
    ]);
    const index = events.findIndex((e) => e.type === "figure");
    const text = (events: SessionEvent[]) =>
      events.flatMap((e) => (e.type === "text" ? [e.delta] : [])).join("");
    expect(text(events.slice(0, index))).toBe("先看坐标轴。");
    expect(text(events.slice(index + 1))).toBe("再看每段的走向。两边都没有连起来。");

    const stored = await engine.getSession(sid);
    expect(stored?.messages.find((m) => m.role === "assistant")?.parts.map((p) => p.type)).toEqual([
      "text",
      "tool_call",
      "figure",
      "text",
    ]);
    expect(await sessionTranscript(d, sid, async () => [])).toContain(
      "老师：先看坐标轴。\n\n〔图1：注意渐近线两侧〕\n\n老师：再看每段的走向。",
    );

    models.scriptFaux([
      (ctx) => {
        const input = JSON.stringify(ctx.messages.filter((m) => m.role !== "system"));
        expect(input.match(/〔图：注意渐近线两侧〕/g)).toHaveLength(1);
        expect(input).not.toContain("tan(x)");
        expect(input).not.toContain("已画出：");
        return fauxAssistantMessage("渐近线不属于图像。");
      },
    ]);
    expect((await drain(engine.send({ sessionId: sid, text: "那渐近线呢？" }))).at(-1)?.type).toBe(
      "done",
    );
  });

  it("主线请求画矩阵，错误位置退回重画，支线和笔记保留图中信息", async () => {
    const { engine, models } = await setup();
    const panel = {
      type: "grid",
      frame: "det",
      cells: [
        [2, -3],
        [5, 4],
      ],
      focus: [
        [1, 1],
        [2, 2],
      ],
      path: [
        [1, 1],
        [2, 2],
      ],
      caption: "左上乘右下 $2\\times4=8$",
    };
    const matrix = { type: "matrix", panels: [panel] };
    const caption = "主对角线";
    const plot = fauxToolCall("draw_figure", { figure: matrix, caption });
    models.scriptFaux([
      call(
        fauxToolCall("draw_figure", {
          figure: { type: "matrix", panels: [{ ...panel, focus: [[1, 3]] }] },
          caption,
        }),
      ),
      (ctx) => {
        expect(JSON.stringify(ctx.messages)).toContain("focus 列号");
        return call(plot);
      },
      fauxAssistantMessage("左上乘右下。"),
    ]);
    const main = await drain(
      engine.send({ text: "【画图】二阶行列式怎么展开？", subject: "数学" }),
    );
    const id = sessionOf(main);
    expect(main.filter((e) => e.type === "figure")).toMatchObject([{ figure: matrix, caption }]);
    const transcript = await sessionTranscript(d, id, async () => []);
    expect(transcript).toContain("圈出第 1 行第 1 列、第 2 行第 2 列");
    expect(transcript).toContain(panel.caption);
    models.scriptFaux([call(plot), fauxAssistantMessage("看这条线。")]);
    const branch = await drain(
      engine.send({ branch: { parentId: id, quote: "左上乘右下" }, text: "再画一次" }),
    );
    expect(branch.filter((e) => e.type === "figure")).toMatchObject([{ figure: matrix, caption }]);
    const saved = await engine.getSession(sessionOf(branch));
    expect(saved?.messages.flatMap((m) => m.parts.filter((p) => p.type === "figure"))).toEqual([
      { type: "figure", figure: matrix, caption },
    ]);
  });

  it("压缩和笔记跳过时间行，原始消息和模型保留一次", async () => {
    const { engine, models } = await setup(undefined, true);
    models.scriptFaux([
      call(fauxText("先看函数。"), draw()),
      fauxAssistantMessage("连续的分支。".repeat(19_000)),
    ]);
    const opened = await drain(engine.send({ text: "讲正切" }));
    const sid = sessionOf(opened);
    const raw = () =>
      d.sqlite.prepare("SELECT parts FROM messages WHERE session_id=? AND seq=0").get(sid)?.parts;
    const original = raw();
    expect(original).toContain("〔已学 0 分钟〕");
    expect((await engine.getSession(sid))?.messages[0]?.parts).toEqual([
      { type: "text", text: "讲正切" },
    ]);
    const notes = await sessionTranscript(d, sid, async () => [], 200_000);
    expect(notes).toContain("学习者：讲正切");
    expect(notes).not.toContain("〔已学");
    let summaryInput = "";
    const script: FauxResponseFactory = (ctx) => {
      if (getCurrentTools(ctx.messages).length) {
        expect(String(ctx.messages.at(-1)?.content).match(/〔已学/g)).toHaveLength(1);
        return fauxAssistantMessage("接着讲。");
      }
      summaryInput += String(ctx.messages.at(-1)?.content);
      return fauxAssistantMessage("已讲正切的间断点。");
    };
    models.scriptFaux(Array(10).fill(script));
    const events = await drain(engine.send({ sessionId: sid, text: "接着讲" }));
    expect(events.at(-1)?.type).toBe("done");
    expect(summaryInput.match(/〔图：注意渐近线两侧〕/g)).toHaveLength(1);
    expect(summaryInput).not.toContain("tan(x)");
    expect(summaryInput).not.toContain("draw_figure");
    expect(summaryInput).not.toContain("〔已学");
    expect(raw()).toBe(original);
  });

  it("把校验错误交回模型修正，并按整条回复限制三张图", async () => {
    const { engine, models } = await setup();
    models.scriptFaux([
      call(draw("错图", { ...figure, elements: [{ type: "func", expr: "sin(t)" }] }), draw("图一")),
      (ctx) => {
        expect(JSON.stringify(ctx.messages)).toContain(
          "figure.elements[0].expr「sin(t)」：不支持的记号「t」",
        );
        return call(draw("图二"), draw("图三"), draw("图四"));
      },
      (ctx) => {
        expect(JSON.stringify(ctx.messages)).toContain("一条回复最多画 3 张图");
        return fauxAssistantMessage("看前三张图。");
      },
    ]);
    const events = await drain(engine.send({ text: "对比几个函数" }));
    expect(events.flatMap((e) => (e.type === "figure" ? [e.caption] : []))).toEqual([
      "图一",
      "图二",
      "图三",
    ]);
    expect(events.at(-1)?.type).toBe("done");
  });

  it("确认控件的次要操作保存成已回答，模型漏画一次后可以补画", async () => {
    const { engine, models } = await setup(undefined, true);
    models.scriptFaux([
      call(
        fauxToolCall("ask_confirm", {
          question: "看懂渐近线了吗？",
          options: ["看懂了"],
          explain: true,
        }),
      ),
    ]);
    const opened = await drain(engine.send({ text: "讲一下正切函数", subject: "数学" }));
    const widget = opened.find((e) => e.type === "widget")?.widget as WidgetView;
    expect(widget.payload).toMatchObject({
      explain: true,
      options: [{ key: "A", text: "看懂了" }],
    });
    let attempts = 0;
    models.scriptFaux([
      (ctx) => {
        attempts++;
        expect(ctx.messages.at(-1)?.content).toBe(
          "【画图】他在「看懂渐近线了吗？」这里点了「画图讲一下」：用 draw_figure 把刚才讲的内容画出来（需要的话先构造一个具体的函数或数据当模型再画），对着图讲清卡点，再按当前流程继续。\n\n〔已学 0 分钟〕",
        );
        return fauxAssistantMessage("正切函数有渐近线。");
      },
      (ctx) => {
        attempts++;
        expect(ctx.messages.at(-1)?.content).toContain("这次还没画出图");
        expect(ctx.messages.at(-1)?.content).not.toContain("〔已学");
        return call(draw());
      },
      (ctx) => {
        attempts++;
        expect(JSON.stringify(ctx.messages)).toContain("已画出：注意渐近线两侧");
        return call(
          fauxText("看线两侧，曲线没有连起来。"),
          fauxToolCall("ask_confirm", {
            question: "这次看懂了吗？",
            options: ["看懂了"],
            explain: true,
          }),
        );
      },
    ]);
    const events = await drain(engine.answer(widget.id, { draw: true }));
    expect(attempts).toBe(3);
    expect(events.filter((e) => e.type === "widget").map((e) => e.widget)).toMatchObject([
      { id: widget.id, status: "answered", state: { choice: ["画图讲一下"], draw: true } },
      { status: "open", payload: { explain: true } },
    ]);
    expect(events.filter((e) => e.type === "figure")).toHaveLength(1);
    expect(events.at(-1)?.type).toBe("done");
  });

  it.each([
    ["explain", "【没懂】", "数学"],
    ["draw", "【画图】", "408"],
    ["draw", "【画图】", null],
  ] as const)(
    "单步请求 %s 让模型重讲，只记控件状态（消息 %s，科目 %s）",
    async (stepAction, prefix, subject) => {
      const { engine, models } = await setup();
      models.scriptFaux([fauxAssistantMessage("先把关键量画出来。")]);
      const session = sessionOf(
        await drain(engine.send({ text: "讲例题", ...(subject ? { subject } : {}) })),
      );
      const view = await engine.getSession(session);
      const messageId = view?.messages.at(-1)?.id as string;
      if (!subject)
        d.sqlite.prepare("UPDATE sessions SET subject = NULL WHERE id = ?").run(session);
      const widget = await createWidget(d, {
        sessionId: session,
        messageId,
        kind: "choice",
        questionId: "q-polar",
        payload: { stem: "圈出变化的量\n再写这一行", step: true },
      });
      models.scriptFaux([
        (ctx) => {
          const input = String(ctx.messages.at(-1)?.content);
          expect(input.startsWith(prefix)).toBe(true);
          expect(input).toContain(`控件 ${widget.id}：圈出变化的量 再写这一行`);
          expect(input).toContain("再出一个「你来一步」");
          expect(input).toContain("拆小后仍留一个判断，别问刚演示过的答案");
          if (stepAction === "draw") {
            expect(input).toContain("用 draw_figure 把刚才讲的这一步画出来");
            expect(input).toContain("原题卡已关闭");
            expect(input).toContain("同一条回复");
            expect(input).not.toContain("仍需动手时");
            return call(fauxText("看图中的变化。"), draw());
          }
          return fauxAssistantMessage("我们只重新看这一行。");
        },
        fauxAssistantMessage("接下来练一次。"),
      ]);
      const events = await drain(engine.answer(widget.id, { stepAction }));
      expect(events.at(-1)?.type).toBe("done");
      expect(events.find((e) => e.type === "widget")?.widget).toMatchObject({
        status: "answered",
        state: { stepAction },
        eventId: null,
      });
      expect(events.some((e) => e.type === "figure")).toBe(stepAction === "draw");
      expect(d.sqlite.prepare("SELECT count(*) AS n FROM answer_events").get()).toEqual({ n: 0 });
      expect(d.sqlite.prepare("SELECT count(*) AS n FROM mistakes").get()).toEqual({ n: 0 });
    },
  );

  it("先出确认控件也会退回，第二次仍漏画时正常结束", async () => {
    const { engine, models } = await setup();
    let attempts = 0;
    models.scriptFaux([
      () => {
        attempts++;
        return call(fauxToolCall("ask_confirm", { question: "过早的确认", options: ["好"] }));
      },
      (ctx) => {
        attempts++;
        expect(JSON.stringify(ctx.messages)).toContain("这次还没画出图");
        return fauxAssistantMessage("只能用文字讲。");
      },
    ]);
    const events = await drain(
      engine.send({ text: "【画图】请画图讲这道题（控件 test）：tan(x)", subject: "数学" }),
    );
    expect(attempts).toBe(2);
    expect(
      events.filter((e) => e.type === "widget" || e.type === "figure" || e.type === "error"),
    ).toEqual([]);
    expect(events.at(-1)?.type).toBe("done");
  });

  it.each(["英语", "政治"] as const)("服务端拒绝 %s 确认控件上的手动画图", async (subject) => {
    const { engine, models } = await setup();
    models.scriptFaux([
      call(
        fauxToolCall("ask_confirm", {
          question: "看懂了吗？",
          options: ["看懂了"],
          explain: true,
        }),
      ),
    ]);
    const opened = await drain(engine.send({ text: "讲一点内容", subject }));
    const widget = opened.find((e) => e.type === "widget")?.widget as WidgetView;
    expect(await drain(engine.answer(widget.id, { draw: true }))).toEqual([
      { type: "error", message: "这个控件不能请求画图" },
    ]);
    expect((await engine.getSession(sessionOf(opened)))?.widgets[0]?.status).toBe("open");
  });
});

describe("学习会话引擎（假模型）", () => {
  it("复验答对后题解仍在原题，正文不复述，直接让学生选择是否继续", async () => {
    const { engine, models } = await setup();
    await d.db
      .insert(questions)
      .values({
        id: "limit",
        subject: "数学",
        source: "真题",
        paper: "2023 数学一",
        year: 2023,
        number: "11",
        type: "填空",
        stem: "合成样题",
      })
      .run();
    models.scriptFaux([
      fauxAssistantMessage(
        [
          fauxToolCall("open_probe", {
            originalId: "limit",
            drillId: "first-surviving-term",
            stage: "transfer",
          }),
        ],
        { stopReason: "toolUse" },
      ),
    ]);
    const issued = await drain(engine.send({ text: "做一道阶数复验", subject: "数学" }));
    const widget = issued.find((e) => e.type === "widget");
    if (widget?.widget.kind !== "blank") throw new Error("未打开复验题");
    const response = await drain(engine.answer(widget.widget.id, { text: "-8" }));
    expect(response).toContainEqual({
      type: "done",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    });
    expect(response.some((e) => e.type === "text")).toBe(false);
    expect(
      one("SELECT analysis FROM questions WHERE id=?", widget.widget.questionId ?? "").analysis,
    ).toContain("分母首项");
    expect(response.find((e) => e.type === "widget")?.widget).toMatchObject({
      id: widget.widget.id,
      status: "answered",
      state: { result: "correct" },
    });
    expect(
      response
        .filter((e) => e.type === "widget")
        .at(-1)
        ?.widget.payload.options?.map((o) => o.text),
    ).toEqual(["本次收尾", "继续综合运用"]);
  });

  it("测底出题 → 答错自动记录 → 计划图 → 填空判分 → 纠正", async () => {
    const { engine, models } = await setup();

    // ① 学生开口：模型进测底、搜题库（同一轮并行），再出题库原题（终止，等作答）
    models.scriptFaux([
      fauxAssistantMessage(
        [
          fauxText("先摸一下底。"),
          fauxToolCall("set_phase", { phase: "diagnose", reason: "先摸清会不会极坐标换元" }),
          // 出处写法也能找到：年份、卷别、题号按字段匹配
          fauxToolCall("bank_search", { query: "2024 数一 第3题 二重积分", subject: "数学" }),
        ],
        { stopReason: "toolUse" },
      ),
      (context) => {
        // 上一轮的工具结果要原样交回模型，搜到的题在里面
        const last = context.messages.at(-1);
        expect(last?.role).toBe("toolResult");
        expect(JSON.stringify(context.messages)).toContain("q-polar");
        return fauxAssistantMessage([fauxToolCall("open_question", { id: "q-polar" })], {
          stopReason: "toolUse",
        });
      },
    ]);
    const ev1 = await drain(engine.send({ text: "我想复习二重积分" }));
    expect(ev1.map((e) => e.type)).toEqual([
      "session",
      "text",
      "working",
      "working",
      "tool",
      "tool",
      "tool",
      "tool",
      "phase",
      "working",
      "tool",
      "tool",
      "widget",
      "done",
    ]);
    const sessionId = (ev1[0] as { sessionId: string }).sessionId;
    const widget = (
      ev1.find((e) => e.type === "widget") as {
        widget: { id: string; payload: { options?: unknown[] }; kind: string };
      }
    ).widget;
    expect(widget.kind).toBe("choice");
    expect(JSON.stringify(widget.payload)).not.toContain('"answer"'); // 标准答案不给界面
    expect(one("SELECT phase FROM sessions WHERE id = ?", sessionId).phase).toBe("diagnose");

    // ② 学生选 A（错）：服务端判错、记作答、进错题本；模型补错因再讲
    models.scriptFaux([
      fauxAssistantMessage(
        [
          fauxToolCall("log_mistake", {
            widgetId: widget.id,
            errorType: "概念不清",
            diagnosis: "漏了面积元素里的 r",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("这里最常见的错是漏掉面积元素里的 $r$。"),
    ]);
    const ev2 = await drain(engine.answer(widget.id, { choice: ["A"] }));
    const answered = (ev2[0] as { widget: { state: { result: string; correct: string[] } } })
      .widget;
    expect(answered.state).toMatchObject({ result: "wrong", correct: ["B"] });
    expect(ev2.at(-1)).toEqual({ type: "done", usage: expect.anything() });
    expect(
      one("SELECT result, session_id FROM answer_events WHERE question_id = 'q-polar'"),
    ).toMatchObject({ result: "wrong", session_id: sessionId });
    expect(
      one("SELECT error_type, diagnosis FROM mistakes WHERE question_id = 'q-polar'"),
    ).toMatchObject({ error_type: "概念不清", diagnosis: "漏了面积元素里的 r" });
    await expect(drain(engine.answer(widget.id, { choice: ["B"] }))).resolves.toEqual([
      { type: "error", message: "这道题已经答过了" },
    ]);

    // ③ 画计划图、进讲解、出一道自编填空题
    models.scriptFaux([
      fauxAssistantMessage(
        [
          fauxToolCall("plan_init", {
            title: "二重积分",
            nodes: [
              { id: "n1", label: "极坐标换元" },
              { id: "n2", label: "对称性", after: ["n1"] },
            ],
          }),
          fauxToolCall("set_phase", { phase: "teach", reason: "从极坐标换元讲起" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxText("面积元素是 $r\\,dr\\,d\\theta$。来一道填空："),
          fauxToolCall("plan_update", { nodeId: "n1", status: "doing" }),
          fauxToolCall("ask_question", {
            type: "填空",
            subject: "数学",
            stem: "极坐标下面积元素 $d\\sigma=$ ___",
            answer: "r\\,dr\\,d\\theta",
            difficulty: 1,
            topic: "面积元素",
          }),
        ],
        { stopReason: "toolUse" },
      ),
    ]);
    const ev3 = await drain(engine.send({ sessionId, text: "懂了，画个计划吧" }));
    const plan = ev3.filter((e) => e.type === "plan").at(-1) as {
      plan: { nodes: { id: string; status: string; after: string[] }[] };
    };
    expect(plan.plan.nodes).toEqual([
      expect.objectContaining({ id: "n1", status: "doing", after: [] }),
      expect.objectContaining({ id: "n2", status: "todo", after: ["n1"] }),
    ]);
    const blank = (
      ev3.find((e) => e.type === "widget") as {
        widget: { id: string; kind: string; payload: { source: string } };
      }
    ).widget;
    expect(blank).toMatchObject({ kind: "blank", payload: { source: "AI 出题" } });

    // ④ 填空和标准答案不一样：交给模型判（部分对），再纠正成对
    models.scriptFaux([
      (context) => {
        expect(JSON.stringify(context.messages.at(-1))).toContain("grade_answer");
        return fauxAssistantMessage(
          [
            fauxToolCall("grade_answer", {
              widgetId: blank.id,
              result: "partial",
              feedback: "少写了 r",
            }),
          ],
          { stopReason: "toolUse" },
        );
      },
      fauxAssistantMessage("面积元素里要带 $r$。"),
    ]);
    const ev4 = await drain(engine.answer(blank.id, { text: "dr dθ" }));
    expect(
      (ev4.filter((e) => e.type === "widget").at(-1) as { widget: { state: { result: string } } })
        .widget.state.result,
    ).toBe("partial");
    const fixed = await engine.correct(blank.id, "correct");
    expect(fixed.state).toMatchObject({ result: "correct", corrected: true });
    expect(
      one("SELECT result FROM answer_events WHERE id = ?", fixed.eventId as string).result,
    ).toBe("correct");

    // ⑤ 会话视图、拾星都能读到这些作答
    const view = await engine.getSession(sessionId);
    expect(view?.phase).toBe("teach");
    expect(view?.widgets.map((w) => w.status)).toEqual(["answered", "answered"]);
    expect(
      view?.messages.some((m) =>
        m.parts.some((p) => p.type === "answer" && p.text.startsWith("【纠正】")),
      ),
    ).toBe(true);
    const inputs = new ScoreRepo(d).engine(() => Date.parse("2026-11-24T00:00:00Z"));
    expect(inputs.collect().some((o) => o.qid === "q-polar")).toBe(true);
  });

  it("长会话分批压缩并跨引擎复用摘要，保留逐条原文、作答与计划节点", async () => {
    const { engine, models } = await setup();
    models.scriptFaux([
      fauxAssistantMessage(
        [
          fauxToolCall("plan_init", {
            title: "面积",
            nodes: [
              { id: "n1", label: "面积元素" },
              { id: "n2", label: "积分", after: ["n1"] },
            ],
          }),
          fauxToolCall("open_question", { id: "q-polar" }),
        ],
        { stopReason: "toolUse" },
      ),
    ]);
    const start = await drain(engine.send({ text: "从极坐标开始", subject: "数学" }));
    const sessionId = start.find((e) => e.type === "session")?.sessionId as string;
    const widget = start.find((e) => e.type === "widget")?.widget as WidgetView;
    const long = "讲解过程".repeat(30_000);
    models.scriptFaux([fauxAssistantMessage(long)]);
    await drain(engine.answer(widget.id, { choice: ["A"] }));
    const before = await engine.getSession(sessionId);
    const answer = one(
      "SELECT id, question_id, result FROM answer_events WHERE session_id = ?",
      sessionId,
    );
    expect(answer).toMatchObject({ question_id: "q-polar", result: "wrong" });
    expect(before?.plan?.nodes).toHaveLength(2);
    const summary = "学生答错 q-polar；n1 面积元素需要复习。";
    let chunks = 0;
    let prompt = "";
    const restart = new SessionEngine({ database: d, models, settings: new SettingsRepo(d.db) });
    const script: FauxResponseFactory = (ctx, _opts, _state, model) => {
      if (!getCurrentTools(ctx.messages).length) {
        const input = String(ctx.messages.at(-1)?.content);
        expect(Buffer.byteLength(input)).toBeLessThan(model.contextWindow);
        if (chunks) expect(input).toContain(summary);
        chunks++;
        prompt += input;
        return fauxAssistantMessage(summary);
      }
      const visibleHistory = ctx.messages.filter((m) => m.role !== "system");
      expect(JSON.stringify(visibleHistory[0])).toContain(summary);
      expect(JSON.stringify(visibleHistory)).not.toContain("讲解过程");
      expect(getCurrentSystemPrompt(ctx.messages)).toContain("n1 面积元素");
      return fauxAssistantMessage(
        visibleHistory.at(-1)?.content === "还有下一步吗？"
          ? "新讲解".repeat(25_000)
          : "现在继续。",
      );
    };
    models.scriptFaux(Array(10).fill(script));
    const events = await drain(engine.send({ sessionId, text: "继续学习" }));
    expect(events.filter((e) => e.type === "error")).toEqual([]);
    expect(events.at(-1)?.type).toBe("done");
    expect(chunks).toBeGreaterThan(1);
    expect(prompt).toContain("从极坐标开始");
    expect(prompt).toContain("q-polar");
    const through = before?.messages.at(-1)?.seq;
    expect(one("SELECT summary, summary_up_to FROM sessions WHERE id = ?", sessionId)).toEqual({
      summary,
      summary_up_to: through,
    });
    const after = await restart.getSession(sessionId);
    expect(after?.messages.slice(0, before?.messages.length)).toEqual(before?.messages);
    expect(after?.widgets).toEqual(before?.widgets);
    expect(after?.plan).toEqual(before?.plan);
    const n = chunks;
    expect((await drain(restart.send({ sessionId, text: "还有下一步吗？" }))).at(-1)?.type).toBe(
      "done",
    );
    expect(chunks).toBe(n);
    prompt = "";
    const more = await drain(restart.send({ sessionId, text: "请小结" }));
    expect(more.at(-1)?.type).toBe("done");
    expect(chunks).toBeGreaterThan(n);
    expect(prompt).toContain("新讲解");
    expect(prompt).not.toContain("从极坐标开始");
    expect(
      one("SELECT summary_up_to FROM sessions WHERE id = ?", sessionId).summary_up_to,
    ).toBeGreaterThan(through as number);
    expect(
      one("SELECT id, question_id, result FROM answer_events WHERE session_id = ?", sessionId),
    ).toEqual(answer);
  });

  it("接口临时报告窗口不足时，压缩后只重试被拒的请求", async ({ onTestFinished }) => {
    const dir = mkdtempSync(join(tmpdir(), "vesper-summary-image-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const { engine, models } = await setup(dir);
    const img = saveImage(dir, Buffer.from("合成图片"), "image/png");
    models.scriptFaux([fauxAssistantMessage("第一轮讲解")]);
    const start = await drain(engine.send({ text: "学习极限", images: [img] }));
    const sessionId = start.find((e) => e.type === "session")?.sessionId as string;
    models.scriptFaux([
      fauxAssistantMessage([fauxToolCall("bank_search", { query: "极坐标", subject: "数学" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "context_length_exceeded" }),
      (ctx) => {
        expect(ctx.messages.at(-1)?.content).toContainEqual({
          type: "image",
          mimeType: "image/png",
          data: Buffer.from("合成图片").toString("base64"),
        });
        return fauxAssistantMessage("第一轮已学习极限");
      },
      (ctx) => {
        const messages = ctx.messages.filter((m) => m.role !== "system");
        expect(messages.map((m) => m.role)).toEqual(["user", "user", "assistant", "toolResult"]);
        expect(JSON.stringify(messages[0])).toContain("第一轮已学习极限");
        expect(messages[1]?.content).toBe("接着讲");
        return fauxAssistantMessage("第二轮讲解");
      },
    ]);
    const events = await drain(engine.send({ sessionId, text: "接着讲" }));
    expect(events.filter((e) => e.type === "error")).toEqual([]);
    expect(events.at(-1)?.type).toBe("done");
    expect((await engine.getSession(sessionId))?.messages).toHaveLength(6);
  });

  it("两次截断无完整段落且超窗，临时保留最近对话和旧游标，下次可重试", async () => {
    const { engine, models } = await setup();
    const long = "历史材料".repeat(22_000);
    models.scriptFaux([fauxAssistantMessage(long)]);
    const start = await drain(engine.send({ text: "开始" }));
    const sessionId = start.find((e) => e.type === "session")?.sessionId as string;
    let actual = "";
    models.scriptFaux([
      fauxAssistantMessage("只写了一半", { stopReason: "length" }),
      fauxAssistantMessage("第二次也没写完", { stopReason: "length" }),
      (ctx) => {
        actual = JSON.stringify(ctx.messages);
        return fauxAssistantMessage("接着讲。");
      },
    ]);
    const interrupted = await drain(engine.send({ sessionId, text: "继续" }));
    expect(interrupted.at(-1)?.type).toBe("done");
    expect(actual).toContain("继续");
    expect(actual).not.toContain("历史材料");
    expect(actual).not.toContain("只写了一半");
    expect(one("SELECT summary, summary_up_to FROM sessions WHERE id = ?", sessionId)).toEqual({
      summary: null,
      summary_up_to: null,
    });
    models.scriptFaux(Array(5).fill(fauxAssistantMessage("已总结")));
    expect((await drain(engine.send({ sessionId, text: "再试一次" }))).at(-1)?.type).toBe("done");
    expect(one("SELECT summary FROM sessions WHERE id = ?", sessionId).summary).toBe("已总结");
    const view = await engine.getSession(sessionId);
    expect(
      view?.messages.some((m) => m.parts.some((p) => p.type === "text" && p.text === long)),
    ).toBe(true);
  });

  it("未超过真实窗口时摘要报错继续用原文，不向学生报工具失败", async () => {
    const { engine, models } = await setup();
    const long = "旧".repeat(70000);
    models.scriptFaux([fauxAssistantMessage(long)]);
    const sessionId = (await drain(engine.send({ text: "开始" }))).find((e) => e.type === "session")
      ?.sessionId as string;
    let replayed = false;
    models.scriptFaux([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "服务不可用" }),
      (ctx) => {
        replayed = JSON.stringify(ctx.messages).includes(long);
        return fauxAssistantMessage(
          [fauxToolCall("bank_search", { query: "极坐标", subject: "数学" })],
          { stopReason: "toolUse" },
        );
      },
      fauxAssistantMessage("继续讲。"),
    ]);
    const events = await drain(engine.send({ sessionId, text: "继续" }));
    expect(
      events.filter(
        (e) => e.type === "tool" && e.name === "compact_history" && e.status === "running",
      ),
    ).toHaveLength(1);
    expect(
      events.filter((e) => e.type === "error" || (e.type === "tool" && e.status === "error")),
    ).toEqual([]);
    expect(events.at(-1)?.type).toBe("done");
    expect(replayed).toBe(true);
    expect(
      one("select summary_up_to from sessions where id=?", sessionId).summary_up_to,
    ).toBeNull();
  });

  it("摘要时停止不再重写、降级或调用主模型", async () => {
    const { engine, models } = await setup();
    models.scriptFaux([fauxAssistantMessage("旧".repeat(120000))]);
    const sessionId = (await drain(engine.send({ text: "开始" }))).find((e) => e.type === "session")
      ?.sessionId as string;
    const controller = new AbortController();
    let called = false;
    models.scriptFaux([
      () => {
        controller.abort();
        return fauxAssistantMessage("未完", { stopReason: "length" });
      },
      () => {
        called = true;
        return fauxAssistantMessage("不应调用");
      },
    ]);
    expect(
      (await drain(engine.send({ sessionId, text: "继续" }, { signal: controller.signal }))).at(-1),
    ).toMatchObject({ type: "error", message: "已停止" });
    expect(called).toBe(false);
  });

  it("旧会话作答已落库，重启后重试即使摘要服务故障也只判一次", async () => {
    const { engine, models } = await setup();
    models.scriptFaux([
      fauxAssistantMessage(
        [fauxText("材料".repeat(50000)), fauxToolCall("open_question", { id: "q-polar" })],
        { stopReason: "toolUse" },
      ),
    ]);
    const start = await drain(engine.send({ text: "考我" }));
    const id = start.find((e) => e.type === "session")?.sessionId as string;
    const widget = start.find((e) => e.type === "widget")?.widget as WidgetView;
    const iter = engine.answer(widget.id, { choice: ["A"] });
    for await (const e of iter) if (e.type === "tool" && e.name === "compact_history") break;
    const answer = () =>
      one("select count(*) as n,id,result from answer_events where session_id=?", id);
    const before = answer();
    expect(before).toMatchObject({ n: 1, result: "wrong" });
    // 升级前写入的原始回复没有请求前缀信息。
    d.sqlite.exec(
      "update messages set parts=json_remove(parts,'$[#-1].request') where role='assistant'",
    );
    const restart = reopenStudy(models);
    expect(await restart.prepareResume(id)).toBeNull();
    let seen = "";
    models.scriptFaux([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "不可用" }),
      (ctx) => {
        seen = JSON.stringify(ctx.messages);
        return fauxAssistantMessage("回答有误，接着讲。");
      },
    ]);
    expect((await drain(restart.resume(id))).at(-1)?.type).toBe("done");
    expect(seen).toContain("q-polar");
    expect(seen).toContain("A");
    expect(seen).not.toContain("材料材料材料");
    expect(answer()).toEqual(before);
  });

  it("强制压缩两次截断，用完整段落和程序核对的节点、未答卡继续", async () => {
    const { engine, models } = await setup();
    models.scriptFaux([
      fauxAssistantMessage(
        [
          fauxToolCall("plan_init", {
            title: "面积",
            nodes: [
              { id: "n1", label: "面积元素", status: "doing" },
              { id: "n2", label: "积分", after: ["n1"] },
            ],
          }),
          fauxToolCall("open_question", { id: "q-polar" }),
        ],
        { stopReason: "toolUse" },
      ),
    ]);
    const start = await drain(engine.send({ text: "从极坐标开始", subject: "数学" }));
    const sessionId = start.find((e) => e.type === "session")?.sessionId as string;
    const widget = start.find((e) => e.type === "widget")?.widget as WidgetView;
    let first = "";
    models.scriptFaux([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "context_length_exceeded" }),
      fauxAssistantMessage("第一回未完", { stopReason: "length" }),
      fauxAssistantMessage("有完整记录。\n\n截断内容", { stopReason: "length" }),
      (ctx) => {
        first = JSON.stringify(ctx.messages.find((m) => m.role === "user"));
        return fauxAssistantMessage("接着讲。");
      },
    ]);
    const events = await drain(engine.send({ sessionId, text: "先给提示" }));
    expect(events.at(-1)?.type).toBe("done");
    expect(first).toContain("有完整记录。");
    expect(first).toContain("记录不完整");
    expect(first).not.toContain("截断内容");
    expect(first).toContain(widget.id);
    expect(first).toContain("q-polar");
    expect(first).toContain("n1");
  });

  it("接口真实拒绝后摘要报错仍裁剪，只重发保留完整思考与工具组的请求", async () => {
    const { engine, models } = await setup();
    models.scriptFaux([fauxAssistantMessage("旧的讲解")]);
    const sessionId = (await drain(engine.send({ text: "起点" }))).find((e) => e.type === "session")
      ?.sessionId as string;
    let received = "";
    models.scriptFaux([
      fauxAssistantMessage(
        [
          { type: "thinking", thinking: "思考过程" },
          fauxToolCall("bank_search", { query: "极坐标", subject: "数学" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "context_length_exceeded" }),
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "摘要失败" }),
      (ctx) => {
        received = JSON.stringify(ctx.messages);
        return fauxAssistantMessage("继续讲。");
      },
    ]);
    const events = await drain(engine.send({ sessionId, text: "接着学" }));
    expect(events.at(-1)?.type).toBe("done");
    expect(received).not.toContain("旧的讲解");
    expect(received).toContain("接着学");
    expect(received).toContain("思考过程");
    expect(received).toContain("toolResult");
    expect(received).toContain("bank_search");
    expect(one("select count(*) as n from messages where role='tool'").n).toBe(1);
  });

  it("旧摘要加本轮已超窗，只有一条新消息也能临时保留原话；单条仍超窗才报错", async () => {
    const { engine, models } = await setup();
    models.scriptFaux([fauxAssistantMessage("旧的讲解")]);
    const sessionId = (await drain(engine.send({ text: "起点" }))).find((e) => e.type === "session")
      ?.sessionId as string;
    d.sqlite
      .prepare("update sessions set summary=?,summary_up_to=1 where id=?")
      .run("旧".repeat(100000), sessionId);
    let seen = "";
    models.scriptFaux([
      (ctx) => {
        seen = JSON.stringify(ctx.messages);
        return fauxAssistantMessage("收到。");
      },
    ]);
    const events = await drain(engine.send({ sessionId, text: "新的原话" }));
    expect(events.at(-1)?.type).toBe("done");
    expect(seen).toContain("新的原话");
    expect(seen).not.toContain("旧旧旧");
    const error = await drain(engine.send({ sessionId, text: "整".repeat(100000) }));
    expect(error.at(-1)).toMatchObject({
      type: "error",
      message: expect.stringContaining("请缩短输入"),
    });
  });

  it("出了控件就结束这一回合，不再调用模型", async () => {
    const { engine, models } = await setup();
    models.scriptFaux([
      fauxAssistantMessage(
        [
          fauxToolCall("ask_confirm", {
            question: "看懂了吗？",
            options: ["看懂了", "第 2 步不懂"],
          }),
        ],
        { stopReason: "toolUse" },
      ),
    ]);
    const ev = await drain(engine.send({ text: "讲讲极坐标" }));
    expect(ev.at(-1)?.type).toBe("done");
    const w = (ev.find((e) => e.type === "widget") as { widget: { id: string } }).widget;
    models.scriptFaux([fauxAssistantMessage("好，接着讲。")]);
    const ev2 = await drain(engine.answer(w.id, { choice: ["第 2 步不懂"] }));
    expect((ev2[0] as { widget: { state: { choice: string[] } } }).widget.state.choice).toEqual([
      "第 2 步不懂",
    ]);
  });

  it("没选主模型、存档会话、坏工具调用都给出能看懂的错误", async () => {
    const { engine, models } = await setup();
    models.scriptFaux([
      fauxAssistantMessage([fauxToolCall("no_such_tool", {})], { stopReason: "toolUse" }),
      (context) => {
        expect(JSON.stringify(context.messages.at(-1))).toContain("没有这个工具");
        return fauxAssistantMessage("好的。");
      },
    ]);
    const ev = await drain(engine.send({ text: "你好" }));
    expect(
      ev.filter((e) => e.type === "tool").map((e) => (e as { status: string }).status),
    ).toEqual(["running", "error"]);
    d.sqlite.prepare("UPDATE sessions SET archived_from = 'learnharness'").run();
    const sid = (ev[0] as { sessionId: string }).sessionId;
    await expect(drain(engine.send({ sessionId: sid, text: "继续" }))).resolves.toEqual([
      { type: "error", message: "这是只读的存档会话，不能接着聊" },
    ]);
  });

  it("未并入的矩阵支线只把疑问类型带到下次主线讲解，答过不重复", async () => {
    const { engine, models } = await setup();
    models.scriptFaux([fauxAssistantMessage("以左乘 $P$ 表示这次行变换。")]);
    const first = await drain(engine.send({ text: "讲讲初等矩阵", subject: "数学" }));
    const main = (first[0] as { sessionId: string }).sessionId;
    const from = (await engine.getSession(main))?.messages.find((m) => m.role === "assistant")?.id;
    d.sqlite.prepare("UPDATE sessions SET phase='teach' WHERE id=?").run(main);
    models.scriptFaux([fauxAssistantMessage("支线私有回答")]);
    const branch = await drain(
      engine.send({
        text: "这个矩阵从哪里来？为什么要乘？和原来的结果有什么关系？私有内容",
        branch: { parentId: main, quote: "$P$", fromMessageId: from },
      }),
    );
    expect(branch.at(-1)?.type).toBe("done");
    models.scriptFaux([
      (ctx) => {
        const prompt = getCurrentSystemPrompt(ctx.messages);
        expect(prompt).toContain(
          "$P$ 的疑问涉及新对象的来源、这一步的目的和依据、与原题和结果的对应",
        );
        expect(prompt + JSON.stringify(ctx.messages)).not.toContain("私有");
        return fauxAssistantMessage("对照两行的系数，逐列计算，看它们如何组合成新的一行。");
      },
    ]);
    const next = await drain(engine.send({ sessionId: main, text: "这里再讲一次" }));
    expect(next.at(-1)?.type).toBe("done");
    models.scriptFaux([
      (ctx) => {
        expect(getCurrentSystemPrompt(ctx.messages)).not.toContain("近期支线追问");
        return fauxAssistantMessage("接下来换个例子。");
      },
    ]);
    const later = await drain(engine.send({ sessionId: main, text: "继续" }));
    expect(later.at(-1)?.type).toBe("done");
    expect(JSON.stringify((await engine.getSession(main))?.messages)).not.toMatch(
      /私有|近期支线追问/,
    );
  });

  it("划词追问：开支线 → 支线里不能切阶段 → 结论并入主线 → 撤销", async () => {
    const { engine, models } = await setup(undefined, true);
    models.scriptFaux([
      fauxAssistantMessage([
        fauxText("极坐标换元时面积元素是 $r\\,dr\\,d\\theta$，多出来的 r 很关键。"),
      ]),
    ]);
    const ev1 = await drain(engine.send({ text: "讲讲极坐标换元" }));
    const mainId = (ev1[0] as { sessionId: string }).sessionId;
    const main1 = await engine.getSession(mainId);
    const from = main1?.messages.find((m) => m.role === "assistant")?.id;

    // ① 开支线：上下文里有选中的那段和它出自的回复；没有切阶段 / 计划图的工具，硬调会报错
    models.scriptFaux([
      (context) => {
        const prompt = getCurrentSystemPrompt(context.messages);
        expect(prompt).toContain("一条支线追问");
        // 提示词里有一行举例（72 / 120），这里查的是主线真实的时间行
        const example = /〔已学 72 [^〕]*〕/g;
        expect(prompt.replace(example, "")).not.toContain("〔已学");
        expect(JSON.stringify(context.messages).replace(example, "")).not.toContain("〔已学");
        expect(prompt).toContain("> 多出来的 r");
        expect(prompt).toContain("面积元素是");
        expect(prompt).toContain("讲讲极坐标换元");
        const names = getCurrentTools(context.messages).map((t) => t.name);
        expect(names).not.toContain("set_phase");
        expect(names).not.toContain("plan_init");
        expect(names).toContain("ask_question");
        return fauxAssistantMessage(
          [fauxToolCall("set_phase", { phase: "teach", reason: "试试" })],
          { stopReason: "toolUse" },
        );
      },
      (context) => {
        const last = context.messages.at(-1);
        expect(last?.role === "toolResult" && last.isError).toBe(true);
        return fauxAssistantMessage([fauxText("结论：多出来的 r 是雅可比行列式的绝对值。")]);
      },
    ]);
    const ev2 = await drain(
      engine.send({
        text: "为什么会多一个 r？",
        branch: { parentId: mainId, quote: "多出来的 r", fromMessageId: from },
      }),
    );
    expect(ev2.at(-1)).toEqual({ type: "done", usage: expect.anything() });
    const branchId = (ev2[0] as { sessionId: string }).sessionId;
    expect(branchId).not.toBe(mainId);
    const branch = await engine.getSession(branchId);
    expect(branch).toMatchObject({ parentId: mainId, quote: "多出来的 r", branches: [] });
    expect(branch?.subject).toBe(main1?.subject);
    const main2 = await engine.getSession(mainId);
    expect(main2?.phase).toBeNull(); // 支线没动主线的阶段
    expect(main2?.branches).toMatchObject([
      { id: branchId, quote: "多出来的 r", fromMessageId: from, mergedAt: null },
    ]);

    // 支线里不能再开支线
    const nested = await drain(
      engine.send({ text: "再问", branch: { parentId: branchId, quote: "雅可比" } }),
    );
    expect(nested).toEqual([{ type: "error", message: "支线里不能再开支线" }]);

    // ② 并入主线：插一条引用消息，下一回合模型能看到
    const { messageId, parentId } = await engine.mergeBranch(branchId);
    expect(parentId).toBe(mainId);
    const main3 = await engine.getSession(mainId);
    expect(main3?.messages.at(-1)?.parts).toEqual([
      {
        type: "quote",
        branchId,
        quote: "多出来的 r",
        text: "结论：多出来的 r 是雅可比行列式的绝对值。",
      },
    ]);
    expect(main3?.branches[0]?.mergedAt).not.toBeNull();
    models.scriptFaux([
      (context) => {
        const users = context.messages.filter((m) => m.role === "user");
        expect(JSON.stringify(users)).toContain("【支线结论】");
        expect(JSON.stringify(users)).toContain("雅可比行列式");
        return fauxAssistantMessage([fauxText("好，接着讲。")]);
      },
    ]);
    expect((await drain(engine.send({ sessionId: mainId, text: "继续" }))).at(-1)?.type).toBe(
      "done",
    );

    // ③ 撤销并入：那条消息删掉，支线回到没并入
    d.sqlite
      .prepare(
        "UPDATE sessions SET summary = ?, summary_up_to = (SELECT seq FROM messages WHERE id = ?) WHERE id = ?",
      )
      .run("已并入的旧结论", messageId, mainId);
    await engine.unmergeBranch(messageId);
    expect(one("SELECT summary, summary_up_to FROM sessions WHERE id = ?", mainId)).toEqual({
      summary: null,
      summary_up_to: null,
    });
    const main4 = await engine.getSession(mainId);
    expect(main4?.messages.some((m) => m.id === messageId)).toBe(false);
    expect(main4?.branches[0]?.mergedAt).toBeNull();
    await expect(engine.unmergeBranch(messageId)).rejects.toThrow("不是并入的支线结论");
    await expect(engine.mergeBranch(mainId)).rejects.toThrow("这不是支线");
  });
  it("讲题：发卷子照片 → 模型看图判卷出批改表 → 逐题记分 → 讲这道 → 纠正一行 → 解答题拍照作答", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vesper-review-"));
    try {
      const { engine, models } = await setup(dir, true);
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
      );
      const photo = saveImage(dir, png, "image/png");

      // 图片引用不对：直接报错，不调用模型
      expect(
        await drain(
          engine.send({
            text: "批一下",
            images: [{ path: "uploads/nope.png", mime: "image/png" }],
          }),
        ),
      ).toEqual([{ type: "error", message: "图片找不到了，重新选一次" }]);

      // ① 发照片（不打字也行）：模型收到的用户消息里带着图片
      models.scriptFaux([
        (context) => {
          const user = context.messages.find((m) => m.role === "user");
          expect(Array.isArray(user?.content)).toBe(true);
          const img = (
            (user?.content ?? []) as { type: string; data?: string; mimeType?: string }[]
          ).find((c) => c.type === "image");
          expect(img).toMatchObject({ mimeType: "image/png", data: png.toString("base64") });
          expect(user?.content.at(-1)).toEqual({ type: "text", text: "〔已学 0 分钟〕" });
          return fauxAssistantMessage(
            [
              fauxToolCall("set_phase", { phase: "review", reason: "收到卷子照片" }),
              fauxToolCall("log_paper", {
                title: "模拟卷 · 选择填空",
                subject: "数学",
                rows: [
                  {
                    no: "1",
                    type: "单选",
                    stem: "等价无穷小",
                    point: "等价无穷小",
                    answer: "C",
                    correct: "C",
                    result: "correct",
                    maxScore: 5,
                    score: 5,
                    difficulty: 2,
                  },
                  {
                    no: "2",
                    type: "单选",
                    stem: "间断点",
                    point: "间断点类型",
                    answer: "A",
                    correct: "B",
                    result: "wrong",
                    maxScore: 5,
                    score: 0,
                    note: "跳跃间断点当成了可去",
                    errorType: "概念不清",
                    diagnosis: "没比较左右极限",
                    difficulty: 2,
                  },
                  {
                    no: "12",
                    type: "填空",
                    stem: "微分方程通解",
                    point: "一阶线性微分方程",
                    answer: "y=e^x",
                    correct: "y=Ce^x",
                    result: "partial",
                    maxScore: 5,
                    score: 2.5,
                    note: "少了常数",
                    difficulty: 3,
                  },
                ],
              }),
            ],
            { stopReason: "toolUse" },
          );
        },
        (context) => {
          const last = context.messages.at(-1);
          expect(JSON.stringify(last)).toContain("批改表已给学生");
          return fauxAssistantMessage([
            fauxText("判完了，错了第 2 题，第 12 题少了常数。可以在表里纠正判分。"),
          ]);
        },
      ]);
      const ev1 = await drain(engine.send({ text: "", images: [photo] }));
      expect(ev1.at(-1)?.type).toBe("done");
      const sid = (ev1[0] as { sessionId: string }).sessionId;
      const grading = (ev1.find((e) => e.type === "widget") as { widget: WidgetView }).widget;
      expect(grading.kind).toBe("grading");
      expect(grading.payload.rows?.map((r) => r.no)).toEqual(["1", "2", "12"]);
      expect(grading.state?.rows?.map((r) => r.result)).toEqual(["correct", "wrong", "partial"]);
      const view = await engine.getSession(sid);
      expect(view?.title).toBe("讲题 · 1 张照片");
      expect(view?.phase).toBe("review");
      expect(view?.messages[0]?.parts).toEqual([
        { type: "image", path: photo.path, mime: "image/png" },
      ]);
      // 逐题记了作答；错的那道带着错因进了错题本
      expect(one("SELECT count(*) AS n FROM answer_events WHERE session_id = ?", sid).n).toBe(3);
      const q2 = grading.payload.rows?.[1]?.questionId as string;
      expect(
        one("SELECT error_type, diagnosis, archived FROM mistakes WHERE question_id = ?", q2),
      ).toEqual({
        error_type: "概念不清",
        diagnosis: "没比较左右极限",
        archived: 0,
      });
      expect(one("SELECT number, paper FROM questions WHERE id = ?", q2)).toEqual({
        number: "2",
        paper: "模拟卷 · 选择填空",
      });

      // ② 点「讲这道」：先选中题号，正文讲完才标记；批改表不算「没作答的控件」
      models.scriptFaux([
        (context) => {
          const last = context.messages.at(-1);
          expect(JSON.stringify(last)).toContain("【批改】已选第 2 题");
          expect(JSON.stringify(last)).not.toContain("只讲这一道");
          expect(
            one(
              "SELECT state->>'$.rows[1].explained' AS explained FROM widgets WHERE id=?",
              grading.id,
            ).explained,
          ).toBeNull();
          expect(getCurrentSystemPrompt(context.messages)).not.toContain("控件学生没作答");
          return fauxAssistantMessage([
            fauxText("第 2 题先比较左右极限。两侧极限不相等，所以这是跳跃间断点。"),
          ]);
        },
      ]);
      const ev2 = await drain(engine.answer(grading.id, { choice: ["2"] }));
      expect(ev2.at(-1)?.type).toBe("done");
      const after = (ev2.find((e) => e.type === "widget") as { widget: WidgetView }).widget;
      expect(after.state?.rows?.map((r) => !!r.explained)).toEqual([false, true, false]);
      expect(after.status).toBe("open");

      // ③ 纠正第 2 题为对：作答事件改了，错题归档；没这道题报错
      const fixed = await engine.correct(grading.id, "correct", "2");
      expect(fixed.state?.rows?.[1]).toMatchObject({
        result: "correct",
        corrected: true,
        score: 5,
        explained: true,
      });
      // 第 12 题：部分对 → 对 → 改回部分对，得分回到 AI 原来给的 2.5，不再算「已纠正」
      await engine.correct(grading.id, "correct", "12");
      const back = await engine.correct(grading.id, "partial", "12");
      expect(back.state?.rows?.[2]).toMatchObject({
        result: "partial",
        score: 2.5,
        corrected: false,
      });
      expect(one("SELECT archived FROM mistakes WHERE question_id = ?", q2).archived).toBe(1);
      const evId = after.state?.rows?.[1]?.eventId as string;
      expect(one("SELECT result FROM answer_events WHERE id = ?", evId).result).toBe("correct");
      await expect(engine.correct(grading.id, "wrong", "99")).rejects.toThrow("没有第 99 题");

      // ④ 解答题拍照作答：不打字只交照片，模型看图后判分，作答记录带上照片路径
      models.scriptFaux([
        fauxAssistantMessage(
          [
            fauxToolCall("ask_question", {
              type: "解答",
              subject: "数学",
              stem: "求通解",
              answer: "y=Ce^x",
              difficulty: 3,
            }),
          ],
          { stopReason: "toolUse" },
        ),
      ]);
      const ev3 = await drain(engine.send({ sessionId: sid, text: "再来一道" }));
      const essay = (ev3.find((e) => e.type === "widget") as { widget: WidgetView }).widget;
      models.scriptFaux([
        (context) => {
          const last = context.messages.at(-1);
          expect(JSON.stringify(last)).toContain("附了 1 张手写 / 照片");
          expect(JSON.stringify(last)).toContain('"type":"image"');
          return fauxAssistantMessage(
            [
              fauxToolCall("grade_answer", {
                widgetId: essay.id,
                result: "correct",
                feedback: "对",
              }),
            ],
            { stopReason: "toolUse" },
          );
        },
        fauxAssistantMessage([fauxText("对。")]),
      ]);
      const strokes = [
        [
          [0, 0, 0.5],
          [10, 12, 0.6],
        ],
      ];
      const ev4 = await drain(
        engine.answer(essay.id, { images: [photo], ink: { strokes, width: 10, height: 12 } }),
      );
      expect(ev4.at(-1)?.type).toBe("done");
      const graded = (ev4.filter((e) => e.type === "widget").at(-1) as { widget: WidgetView })
        .widget;
      expect(graded.state).toMatchObject({ result: "correct", images: [photo] });
      expect(
        one("SELECT photo_path FROM answer_events WHERE id = ?", graded.eventId as string)
          .photo_path,
      ).toBe(photo.path);
      // 手写笔迹存进 ink 表，作答记录指向它
      const inkId = one("SELECT ink_id FROM answer_events WHERE id = ?", graded.eventId as string)
        .ink_id as string;
      expect(one("SELECT strokes, image_path FROM ink WHERE id = ?", inkId)).toMatchObject({
        strokes: JSON.stringify(strokes),
        image_path: photo.path,
      });

      // ⑤ 选择题在白板上打草稿：草稿图跟着选项一起交给模型，作答记录带上图和笔迹
      models.scriptFaux([
        fauxAssistantMessage([fauxToolCall("open_question", { id: "q-polar" })], {
          stopReason: "toolUse",
        }),
      ]);
      const ev5 = await drain(engine.send({ sessionId: sid, text: "来道选择" }));
      const choice = (ev5.find((e) => e.type === "widget") as { widget: WidgetView }).widget;
      expect(choice.kind).toBe("choice");
      models.scriptFaux([
        (context) => {
          const last = JSON.stringify(context.messages.at(-1));
          expect(last).toContain("在白板上手写了草稿");
          expect(last).not.toContain("他没写思路");
          expect(last).toContain('"type":"image"');
          return fauxAssistantMessage([fauxText("对，看你草稿也是这么算的。")]);
        },
      ]);
      const ev6 = await drain(
        engine.answer(choice.id, {
          choice: ["B"],
          images: [photo],
          ink: { strokes, width: 10, height: 12 },
        }),
      );
      expect(ev6.at(-1)?.type).toBe("done");
      const picked = (ev6.find((e) => e.type === "widget") as { widget: WidgetView }).widget;
      expect(picked.state).toMatchObject({ result: "correct", choice: ["B"], images: [photo] });
      const row = one(
        "SELECT photo_path, ink_id FROM answer_events WHERE id = ?",
        picked.eventId as string,
      );
      expect(row.photo_path).toBe(photo.path);
      expect(row.ink_id).toBeTruthy();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("结算：点「结算」进结算阶段 → 模型按考点目录给结算表 → 改评估预览拾星 → 确认写进结算记录 → 再结算替换", async () => {
    const { engine, models } = await setup();
    models.scriptFaux([
      fauxAssistantMessage([fauxText("二重积分用极坐标换元，面积元素多一个 r。")]),
    ]);
    const ev0 = await drain(engine.send({ text: "讲讲二重积分" }));
    const sid = (ev0[0] as { sessionId: string }).sessionId;

    let code = "";
    const settleOnce = async (point: string) =>
      models.scriptFaux([
        (context) => {
          const prompt = getCurrentSystemPrompt(context.messages);
          expect(prompt).toContain("现在的阶段：结算");
          expect(prompt).toContain("计分考点目录");
          code = /^(K\d+) 数学·[^\n]*·二重积分$/m.exec(prompt)?.[1] ?? "";
          expect(code).toMatch(/^K\d+$/);
          expect(JSON.stringify(context.messages.at(-1))).toContain("【结算】学生点了「结算」");
          return fauxAssistantMessage(
            [
              fauxText("这次讲了极坐标换元，做了两道口头题。"),
              fauxToolCall("settle", {
                summary: "讲了极坐标换元，下次练对称性",
                items: [
                  {
                    point,
                    kind: "practice",
                    result: "基本会",
                    n: 2,
                    level: 3,
                    note: "面积元素会了",
                  },
                ],
              }),
            ],
            { stopReason: "toolUse" },
          );
        },
      ]);

    // ① 考点写错：工具报错，模型按目录编号重来
    models.scriptFaux([
      fauxAssistantMessage(
        [
          fauxToolCall("settle", {
            summary: "x",
            items: [{ point: "没有这个考点", kind: "taught", result: "勉强", note: "" }],
          }),
        ],
        { stopReason: "toolUse" },
      ),
      (context) => {
        expect(JSON.stringify(context.messages.at(-1))).toContain("在目录里找不到");
        return fauxAssistantMessage([fauxText("我按目录重新给。")]);
      },
    ]);
    const bad = await drain(engine.command({ sessionId: sid, name: "settle" }));
    expect(bad[0]).toEqual({ type: "phase", phase: "settle", reason: "你点了「结算」" });
    expect(bad.some((e) => e.type === "widget")).toBe(false);

    // ② 正常结算：出结算表（终止这一回合），预览拾星会涨
    await settleOnce("二重积分");
    const ev1 = await drain(engine.command({ sessionId: sid, name: "settle" }));
    expect(ev1.at(-1)?.type).toBe("done");
    const w = (ev1.find((e) => e.type === "widget") as { widget: WidgetView }).widget;
    expect(w.kind).toBe("settle");
    expect(w.payload.settle?.items).toMatchObject([
      {
        leaf: expect.stringContaining("/二重积分"),
        name: "二重积分",
        kind: "practice",
        n: 2,
        level: 3,
      },
    ]);
    const p0 = w.state?.settle?.preview;
    expect(p0 && p0.after > p0.before).toBe(true);
    expect(p0?.deltas[0]).toBeGreaterThan(0);
    expect((await engine.getSession(sid))?.phase).toBe("settle");

    // 只听了讲解、没独立做对过题：模型写「基本会」也降为「勉强」，并告诉模型
    models.scriptFaux([
      fauxAssistantMessage(
        [
          fauxToolCall("settle", {
            summary: "讲了极坐标",
            items: [{ point: "二重积分", kind: "taught", result: "基本会", note: "听懂了" }],
          }),
        ],
        { stopReason: "toolUse" },
      ),
    ]);
    const evTaught = await drain(engine.command({ sessionId: sid, name: "settle" }));
    const taught = (evTaught.find((e) => e.type === "widget") as { widget: WidgetView }).widget;
    expect(taught.state?.settle?.ai).toEqual(["勉强"]);

    // ③ 改评估：重算拾星；乱填的拒绝
    const pLow = await engine.previewSettle(w.id, ["没懂"]);
    expect(pLow.after).toBeLessThan(p0?.after as number);
    await expect(engine.previewSettle(w.id, ["很好"])).rejects.toThrow("评估只能是");
    await expect(engine.previewSettle(w.id, [])).rejects.toThrow("对不上");

    // ④ 确认：写进结算记录（学生改过 → by user），拾星按它算；不能再确认一次
    const done = await engine.confirmSettle(w.id, ["勉强"]);
    expect(done.status).toBe("answered");
    expect(done.state?.settle?.settledAt).toBeTypeOf("number");
    const row = one("SELECT by, version, items FROM settlements WHERE session_id = ?", sid);
    expect(row.by).toBe("user");
    expect(row.version).toBe(3);
    expect(JSON.parse(String(row.items))).toMatchObject([
      { kind: "practice", result: "勉强", q: 0.4, n: 2 },
    ]);
    // 用会话引擎的时钟算，免得测试越晚跑、遗忘衰减越多，和结算预览对不上
    const settledAt = done.state?.settle?.settledAt ?? 0;
    const total = new ScoreRepo(d).engine(() => settledAt).evaluate().total;
    expect(total).toBe(done.state?.settle?.preview.after);
    await expect(engine.confirmSettle(w.id, ["勉强"])).rejects.toThrow("已经确认过了");
    const view = await engine.getSession(sid);
    expect(view?.settled?.at).toBeTypeOf("number");
    expect(JSON.stringify(view?.messages.at(-1)?.parts)).toContain(
      "学生改了评估：二重积分：基本会 → 勉强",
    );

    // ⑤ 再结算：替换旧的，一个会话只留一份
    await settleOnce(code);
    const ev2 = await drain(engine.command({ sessionId: sid, name: "settle" }));
    const w2 = (ev2.find((e) => e.type === "widget") as { widget: WidgetView }).widget;
    await engine.confirmSettle(w2.id, ["基本会"]);
    expect(one("SELECT count(*) AS n FROM settlements WHERE session_id = ?", sid).n).toBe(1);
    expect(one("SELECT by FROM settlements WHERE session_id = ?", sid).by).toBe("ai");
  });
  it("从 LearnHarness 导入的计划图：节点 id 是「会话 id:短 id」，读出来也是短 id，连线对得上", async () => {
    await setup();
    const sid = "chat_x";
    const at = new Date();
    d.sqlite
      .prepare("INSERT INTO sessions (id, title, updated_at) VALUES (?, ?, ?)")
      .run(sid, "导入的", at.getTime());
    d.sqlite
      .prepare(
        "INSERT INTO plans (id, session_id, title, active, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)",
      )
      .run(`${sid}:plan`, sid, "计划", at.getTime(), at.getTime());
    for (const [i, n] of ["impdef", "split"].entries())
      d.sqlite
        .prepare(
          "INSERT INTO plan_nodes (id, plan_id, label, status, ord) VALUES (?, ?, ?, 'done', ?)",
        )
        .run(`${sid}:${n}`, `${sid}:plan`, n, i);
    d.sqlite
      .prepare("INSERT INTO plan_edges (plan_id, from_id, to_id) VALUES (?, ?, ?)")
      .run(`${sid}:plan`, `${sid}:impdef`, `${sid}:split`);
    const plan = await loadPlan(d, sid);
    expect(plan?.nodes.map((n) => [n.id, n.after])).toEqual([
      ["impdef", []],
      ["split", ["impdef"]],
    ]);
  });
  it("整理到笔记：按规范起草（规划 → 写）→ 换位置 → 写进笔记库（先备份）→ Obsidian 里改过的不覆盖", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vesper-notes-"));
    const vault = join(dir, "vault");
    try {
      const { engine, models } = await setup(join(dir, "files"));
      const settings = new SettingsRepo(d.db);
      // 没设笔记库：直接说清楚
      models.scriptFaux([
        fauxAssistantMessage([fauxText(`极坐标换元：${"面积元素多一个 r。".repeat(30)}`)]),
      ]);
      const ev0 = await drain(engine.send({ text: "讲讲二重积分的极坐标换元" }));
      const sid = (ev0[0] as { sessionId: string }).sessionId;
      const view = await engine.getSession(sid);
      const settle = await createWidget(d, {
        sessionId: sid,
        messageId: view?.messages.at(-1)?.id as string,
        kind: "settle",
        questionId: null,
        payload: { stem: "结算表" },
      });
      expect(await drain(engine.command({ sessionId: sid, name: "note" }))).toEqual([
        { type: "error", message: "还没设置笔记库位置。去「设置 → 笔记库」选一个，或新建笔记库。" },
      ]);

      mkdirSync(join(vault, "笔记规范"), { recursive: true });
      mkdirSync(join(vault, "数学/高数"), { recursive: true });
      writeFileSync(
        join(vault, "笔记规范/笔记格式规范.md"),
        "# 笔记格式规范\n\n章节笔记写 ## 小节。\n",
      );
      writeFileSync(
        join(vault, "数学/高数/09-二重积分.md"),
        "# 二重积分\n\n## 直角坐标\n原来的内容\n",
      );
      await settings.set("notes.vaultPath", vault);

      // ① 起草：第一次调模型规划（看得到规范和已有笔记），第二次按 FILE 格式写
      models.scriptFaux([
        (context) => {
          expect(getCurrentSystemPrompt(context.messages)).toContain("章节笔记写 ## 小节");
          const user = JSON.stringify(context.messages.at(-1));
          expect(user).toContain("数学/高数/09-二重积分");
          expect(user).toContain("面积元素多一个 r");
          return fauxAssistantMessage([
            fauxText(
              '```json\n{"targets":[{"path":"数学/高数/09-二重积分","kind":"章节","reason":"补极坐标"},{"path":"数学/高数/题型/极坐标换元","kind":"题型","reason":"新建题型"},{"path":"笔记规范/乱写","kind":"章节","reason":"不在科目下，丢掉"}]}\n```',
            ),
          ]);
        },
        (context) => {
          expect(JSON.stringify(context.messages.at(-1))).toContain("原来的内容");
          return fauxAssistantMessage([
            fauxText(
              "=== FILE: 数学/高数/09-二重积分 ===\n# 二重积分\n\n## 直角坐标\n原来的内容\n\n## 极坐标\n$\\mathrm{d}\\sigma=r\\,\\mathrm{d}r\\,\\mathrm{d}\\theta$\n=== END ===\n=== FILE: 数学/高数/题型/极坐标换元 ===\n# 极坐标换元\n=== END ===",
            ),
          ]);
        },
      ]);
      const noteCommand = { sessionId: sid, name: "note", settleWidgetId: settle.id };
      const ev = await drain(engine.command(noteCommand));
      expect(ev.flatMap((e) => (e.type === "tool" ? [[e.id, e.status]] : []))).toEqual([
        ["notes-read", "running"],
        ["notes-read", "done"],
        ["notes-plan", "running"],
        ["notes-plan", "done"],
        ["notes-write", "running"],
        ["notes-write", "done"],
      ]);
      const progress = ev.flatMap((e) => (e.type === "note_progress" ? [e.progress.files] : []));
      expect(progress[0]).toEqual([
        { path: "数学/高数/09-二重积分", status: "running", chars: 0 },
        { path: "数学/高数/题型/极坐标换元", status: "todo", chars: 0 },
      ]);
      expect(progress.at(-1)?.map((f) => [f.status, f.chars > 0])).toEqual([
        ["done", true],
        ["done", true],
      ]);
      expect(ev.at(-1)?.type).toBe("done");
      const w = (ev.find((e) => e.type === "widget") as { widget: WidgetView }).widget;
      expect(w.kind).toBe("note");
      expect(w.payload.settleWidgetId).toBe(settle.id);
      expect((await engine.getSession(sid))?.widgets.find((x) => x.id === settle.id)?.status).toBe(
        "open",
      );
      await engine.confirmSettle(settle.id, []);
      expect((await drain(engine.command(noteCommand))).map((e) => e.type)).toEqual(["done"]);
      expect(
        (await engine.getSession(sid))?.widgets.filter((x) => x.kind === "note").map((x) => x.id),
      ).toEqual([w.id]);
      expect(w.payload.notes?.map((n) => [n.path, n.action])).toEqual([
        ["数学/高数/09-二重积分.md", "update"],
        ["数学/高数/题型/极坐标换元.md", "create"],
      ]);
      expect(w.payload.notes?.[0]?.content).toContain("\\mathrm{d}\\sigma"); // LaTeX 反斜杠原样
      // 起草只是草稿：还没写
      expect(readFileSync(join(vault, "数学/高数/09-二重积分.md"), "utf8")).not.toContain("极坐标");

      // ② 换位置：只有新建的能换；不能出科目文件夹
      await expect(
        engine.noteAction(w.id, { action: "move", from: "数学/高数/09-二重积分.md", to: "数学/x" }),
      ).rejects.toThrow("不能换位置");
      await expect(
        engine.noteAction(w.id, {
          action: "move",
          from: "数学/高数/题型/极坐标换元.md",
          to: "随便/x",
        }),
      ).rejects.toThrow("这几个文件夹下面");
      const moved = await engine.noteAction(w.id, {
        action: "move",
        from: "数学/高数/题型/极坐标换元.md",
        to: "数学/高数/题型/极坐标",
      });
      expect(moved.payload.notes?.[1]?.path).toBe("数学/高数/题型/极坐标.md");

      // ③ 放弃 / 恢复
      expect((await engine.noteAction(w.id, { action: "discard" })).state?.note?.discarded).toBe(
        true,
      );
      await expect(engine.noteAction(w.id, { action: "write" })).rejects.toThrow("已经放弃");
      await engine.noteAction(w.id, { action: "restore" });

      // ④ 起草之后在 Obsidian 里改了已有的那篇：那篇不覆盖，新建的照写；改回来以后重试，只写剩下的
      writeFileSync(
        join(vault, "数学/高数/09-二重积分.md"),
        "# 二重积分\n\n## 直角坐标\n原来的内容\n手改了一行\n",
      );
      const partial = await engine.noteAction(w.id, { action: "write" });
      expect(partial.state?.note?.written).toEqual([
        {
          path: "数学/高数/09-二重积分.md",
          ok: false,
          error: expect.stringContaining("Obsidian 里改过"),
        },
        { path: "数学/高数/题型/极坐标.md", ok: true },
      ]);
      expect(partial.status).toBe("open");
      expect(readFileSync(join(vault, "数学/高数/题型/极坐标.md"), "utf8")).toBe("# 极坐标换元\n");
      writeFileSync(
        join(vault, "数学/高数/09-二重积分.md"),
        "# 二重积分\n\n## 直角坐标\n原来的内容\n",
      );
      const done = await engine.noteAction(w.id, { action: "write" });
      expect(done.status).toBe("answered");
      expect(done.state?.note?.written?.map((x) => [x.path, x.ok])).toEqual([
        ["数学/高数/题型/极坐标.md", true],
        ["数学/高数/09-二重积分.md", true],
      ]);
      expect(readFileSync(join(vault, "数学/高数/09-二重积分.md"), "utf8")).toContain("## 极坐标");
      // 覆盖前备份了原文
      const backups = readdirSync(join(dir, "files/note-backups"));
      expect(
        readFileSync(
          join(dir, "files/note-backups", backups[0] as string, "数学/高数/09-二重积分.md"),
          "utf8",
        ),
      ).toBe("# 二重积分\n\n## 直角坐标\n原来的内容\n");
      // 模型下一回合知道写了什么
      expect(JSON.stringify((await engine.getSession(sid))?.messages.at(-1)?.parts)).toContain(
        "已经写进笔记库：数学/高数/09-二重积分.md",
      );
      await expect(engine.noteAction(w.id, { action: "write" })).rejects.toThrow("已经写进笔记库");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("考点和笔记工具：exam_focus / coverage / mark_taught / notes_search / notes_read", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vesper-vault-"));
    try {
      const { engine, models } = await setup();
      mkdirSync(join(dir, "数学/高数"), { recursive: true });
      writeFileSync(
        join(dir, "数学/高数/09-二重积分.md"),
        "# 二重积分\n极坐标换元时面积元素是 r dr dθ\n",
      );
      await new SettingsRepo(d.db).set("notes.vaultPath", dir);
      models.scriptFaux([
        fauxAssistantMessage(
          [
            fauxToolCall("exam_focus", { point: "二重积分", subject: "数学" }),
            fauxToolCall("exam_focus", { subject: "数学" }),
            fauxToolCall("mark_taught", { point: "二重积分", status: "taught", note: "极坐标" }),
            fauxToolCall("notes_search", { query: "极坐标 面积元素" }),
            fauxToolCall("notes_read", { path: "数学/高数/09-二重积分" }),
            fauxToolCall("notes_read", { path: "../../etc/passwd" }),
            fauxToolCall("coverage", { point: "没有这个考点" }),
          ],
          { stopReason: "toolUse" },
        ),
        (context) => {
          const results = context.messages.filter((m) => m.role === "toolResult");
          const text = (i: number) => JSON.stringify(results[i]);
          expect(text(0)).toContain("细知识点");
          expect(text(1)).toContain("建议先学");
          expect(text(2)).toContain("已记下：二重积分");
          expect(text(3)).toContain("数学/高数/09-二重积分.md");
          expect(text(4)).toContain("r dr dθ");
          expect(results[5]?.role === "toolResult" && results[5].isError).toBe(true);
          expect(results[6]?.role === "toolResult" && results[6].isError).toBe(true);
          return fauxAssistantMessage([fauxToolCall("coverage", { point: "二重积分" })], {
            stopReason: "toolUse",
          });
        },
        (context) => {
          expect(JSON.stringify(context.messages.at(-1))).toContain("taught 1 次");
          return fauxAssistantMessage([fauxText("好。")]);
        },
      ]);
      const ev = await drain(engine.send({ text: "讲二重积分", subject: "数学" }));
      expect(ev.at(-1)?.type).toBe("done");
      expect(one("SELECT count(*) AS n FROM coverage WHERE status = 'taught'").n).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("题目卡片点「已经会了，下一个」：不判分不记作答，模型收到【跳过】且不被要求先讲解", async () => {
    const { engine, models } = await setup();
    models.scriptFaux([
      fauxAssistantMessage([fauxToolCall("open_question", { id: "q-polar" })], {
        stopReason: "toolUse",
      }),
    ]);
    const e1 = await drain(engine.send({ text: "测一下二重积分" }));
    const q = (e1.find((e) => e.type === "widget") as { widget: WidgetView }).widget;
    models.scriptFaux([
      (context) => {
        const last = JSON.stringify(context.messages.at(-1));
        expect(last).toContain("【跳过】");
        return fauxAssistantMessage([fauxText("好，下一个。")]);
      },
    ]);
    const e2 = await drain(engine.answer(q.id, { skip: true }));
    expect(e2.at(-1)?.type).toBe("done");
    const after = (e2.find((e) => e.type === "widget") as { widget: WidgetView }).widget;
    expect(after.status).toBe("answered");
    expect(after.state).toEqual({ skipped: true });
    expect(after.eventId ?? null).toBeNull();
    expect(d.sqlite.prepare("SELECT count(*) AS n FROM answer_events").get()).toEqual({ n: 0 });
    expect(d.sqlite.prepare("SELECT count(*) AS n FROM mistakes").get()).toEqual({ n: 0 });
  });

  it("题目上选「不会」：记成没做出来、进错题本，不等判分，模型先讲解", async () => {
    const { engine, models } = await setup();
    models.scriptFaux([
      fauxAssistantMessage([fauxToolCall("open_question", { id: "q-polar" })], {
        stopReason: "toolUse",
      }),
    ]);
    const e1 = await drain(engine.send({ text: "测一下二重积分" }));
    const q = (e1.find((e) => e.type === "widget") as { widget: WidgetView }).widget;
    models.scriptFaux([
      (context) => {
        const last = JSON.stringify(context.messages.at(-1));
        expect(last).toContain("选了「不会」");
        expect(last).toContain("写到一半");
        return fauxAssistantMessage([fauxText("那我们从头讲。")]);
      },
    ]);
    const e2 = await drain(engine.answer(q.id, { unknown: true, text: "写到一半" }));
    expect(e2.at(-1)?.type).toBe("done");
    const after = (e2.find((e) => e.type === "widget") as { widget: WidgetView }).widget;
    expect(after.status).toBe("answered");
    expect(after.state).toMatchObject({ unknown: true, result: "wrong", text: "写到一半" });
    expect(after.state?.pending).toBeUndefined();
    expect(needsExplanation(after, { unknown: true })).toContain("不会");
    expect(d.sqlite.prepare("SELECT result, answer_text FROM answer_events").all()).toEqual([
      { result: "wrong", answer_text: "不会。写到一半" },
    ]);
    expect(d.sqlite.prepare("SELECT count(*) AS n FROM mistakes").get()).toEqual({ n: 1 });
  });

  it("你来一步：选择、模型判填空、解答一行或照片和不会只更新控件，作答与草稿仍交给模型", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vesper-step-"));
    try {
      const { engine, models } = await setup(dir);
      const draft = saveImage(dir, Buffer.from("合成草稿"), "image/png");
      const strokes = [
        [
          [0, 0, 0.5],
          [10, 12, 0.6],
        ],
      ];
      const point = exactPoints("数学", ["奇偶性"])[0];
      if (!point) throw new Error("找不到测试细点");
      const leaf = point.id.split("#")[0] as string;
      const now = () => Date.UTC(2026, 10, 24);
      const score = () => {
        const sky = new ScoreRepo(d).engine(now);
        return { evidence: sky.collect(), evaluation: sky.evaluate(now()) };
      };
      const coverageBefore = leafCoverage(d.sqlite, [leaf], now());
      const scoreBefore = score();
      const cases = [
        {
          question: {
            type: "单选",
            options: [
              { key: "A", text: "偶函数" },
              { key: "B", text: "奇函数" },
            ],
            answer: "A",
            difficulty: 4,
          },
          answer: { choice: ["B"], text: "我看了定义域" },
          modelText: "B「奇函数」",
          state: { result: "wrong", choice: ["B"], correct: ["A"], text: "我看了定义域" },
        },
        {
          question: { type: "填空", answer: "偶函数" },
          answer: { text: "偶函数" },
          modelText: "参考答案：偶函数",
          state: { result: "correct", text: "偶函数", feedback: "判断正确" },
        },
        {
          question: { type: "填空", answer: "偶函数" },
          answer: { text: "奇函数" },
          modelText: "奇函数",
          state: { result: "wrong", text: "奇函数", feedback: "漏看了函数值" },
        },
        {
          question: { type: "解答", answer: "f(-x)=f(x)" },
          answer: { text: "f(-x)=(-x)²=x²=f(x)" },
          modelText: "f(-x)=(-x)²=x²=f(x)",
          state: {
            result: "correct",
            text: "f(-x)=(-x)²=x²=f(x)",
            feedback: "正负自变量的函数值相同",
          },
        },
        {
          question: { type: "解答", answer: "f(-x)=f(x)" },
          answer: { images: [draft] },
          modelText: "参考答案：f(-x)=f(x)",
          state: { result: "wrong", images: [draft], feedback: "平方要带上括号" },
        },
        {
          question: { type: "解答", answer: "对照正负自变量" },
          answer: {
            unknown: true,
            text: "我写到代入这一步",
            images: [draft],
            ink: { strokes, width: 10, height: 12 },
          },
          modelText: "我写到代入这一步",
          state: { result: "wrong", unknown: true, text: "我写到代入这一步", images: [draft] },
        },
      ];
      for (const { question, answer, modelText, state } of cases) {
        models.scriptFaux([
          fauxAssistantMessage(
            [
              fauxToolCall("ask_question", {
                ...question,
                subject: "数学",
                stem: "判断奇偶性",
                pointIds: [point.id],
                step: true,
              }),
            ],
            { stopReason: "toolUse" },
          ),
        ]);
        const issued = await drain(engine.send({ text: "讲奇偶性", subject: "数学" }));
        const open = issued.find((e) => e.type === "widget")?.widget;
        if (!open) throw new Error("没有出题");
        expect(open.payload.step).toBe(true);
        expect(open.payload.difficulty).toBeUndefined();
        expect((await drain(engine.answer(open.id, { skip: true }))).at(-1)).toMatchObject({
          type: "error",
          message: "这个控件不能跳过",
        });
        const grade = question.type === "填空" || (question.type === "解答" && !answer.unknown);
        if (question.type === "解答") expect(open.kind).toBe("essay");
        const reply: FauxResponseFactory = (context) => {
          const last = JSON.stringify(context.messages.at(-1));
          expect(last).toContain("【作答】这是你来一步，不计分");
          expect(last).toContain(modelText);
          expect(last).not.toContain("已进错题本");
          if (question.type === "单选") expect(last).toContain("我看了定义域");
          if (answer.images) expect(last).toContain('"type":"image"');
          if (grade) expect(last).toContain("批语简短，不复述答案");
          return fauxAssistantMessage(
            grade
              ? [
                  fauxToolCall("grade_answer", {
                    widgetId: open.id,
                    result: state.result,
                    feedback: state.feedback ?? "",
                  }),
                ]
              : [
                  fauxToolCall("log_mistake", {
                    widgetId: open.id,
                    errorType: "概念不清",
                    diagnosis: "这次只补讲。",
                  }),
                ],
            { stopReason: "toolUse" },
          );
        };
        models.scriptFaux([
          reply,
          (context) => {
            expect(JSON.stringify(context.messages.at(-1))).toContain(
              grade ? "「你来一步」已评判" : "这是你来一步，不记录错题",
            );
            return fauxAssistantMessage([fauxText("接着看这一步。")]);
          },
        ]);
        const events = await drain(engine.answer(open.id, answer));
        expect(events.at(-1)?.type, JSON.stringify(events.at(-1))).toBe("done");
        if (grade) {
          expect(events.find((e) => e.type === "widget")?.widget.state?.pending).toBe(true);
        }
        const answered = events.findLast((e) => e.type === "widget")?.widget;
        expect(answered).toMatchObject({ status: "answered", eventId: null, state });
        if (grade && state.result === "correct") {
          await expect(engine.correct(open.id, "wrong")).resolves.toMatchObject({
            eventId: null,
            state: { result: "wrong", corrected: true },
          });
        }
        const sessionId = issued.find((event) => event.type === "session")?.sessionId as string;
        expect(
          (await engine.getSession(sessionId))?.widgets.find((w) => w.id === open.id),
        ).toMatchObject({
          status: "answered",
          eventId: null,
          payload: { step: true },
        });
      }
      for (const table of [
        "answer_events",
        "mistakes",
        "coverage",
        "question_points",
        "question_difficulty",
        "ability",
        "score_snapshots",
      ]) {
        expect(one(`SELECT count(*) AS n FROM ${table}`), table).toEqual({ n: 0 });
      }
      expect(pointStats(d, [point.id]).size).toBe(0);
      expect(one("SELECT strokes, image_path FROM ink")).toMatchObject({
        strokes: JSON.stringify(strokes),
        image_path: draft.path,
      });
      expect(leafCoverage(d.sqlite, [leaf], now())).toEqual(coverageBefore);
      expect(score()).toEqual(scoreBefore);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("完整流程（M3 完成标准）：测底 → 计划 → 讲解 → 练习 → 结算", async () => {
    const { engine, models } = await setup();
    // 测底：搜题库、出原题
    models.scriptFaux([
      fauxAssistantMessage(
        [
          fauxText("先摸个底。"),
          fauxToolCall("set_phase", { phase: "diagnose", reason: "看看会不会极坐标" }),
          fauxToolCall("open_question", { id: "q-polar" }),
        ],
        { stopReason: "toolUse" },
      ),
    ]);
    const e1 = await drain(engine.send({ text: "我想复习二重积分，先测底", subject: "数学" }));
    const sid = (e1[0] as { sessionId: string }).sessionId;
    const q1 = (e1.find((e) => e.type === "widget") as { widget: WidgetView }).widget;
    // 答对 → 计划 → 讲解
    models.scriptFaux([
      fauxAssistantMessage(
        [
          fauxText("对的。排个计划。"),
          fauxToolCall("set_phase", { phase: "plan", reason: "摸完底" }),
          fauxToolCall("plan_init", {
            title: "二重积分",
            nodes: [
              { id: "n1", label: "极坐标换元", status: "doing" },
              { id: "n2", label: "对称性", after: ["n1"] },
            ],
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxText("面积元素是 $r\\,dr\\,d\\theta$。"),
          fauxToolCall("set_phase", { phase: "teach", reason: "按计划讲" }),
          fauxToolCall("mark_taught", { point: "二重积分", status: "taught" }),
          fauxToolCall("ask_confirm", { question: "看懂了吗？", options: ["懂了", "没懂"] }),
        ],
        { stopReason: "toolUse" },
      ),
    ]);
    const e2 = await drain(engine.answer(q1.id, { choice: ["B"] }));
    const confirm = (e2.filter((e) => e.type === "widget").at(-1) as { widget: WidgetView }).widget;
    expect(confirm.kind).toBe("confirm");
    // 看懂了 → 练习：自己出一道填空 → 判对
    models.scriptFaux([
      fauxAssistantMessage(
        [
          fauxToolCall("set_phase", { phase: "practice", reason: "做题" }),
          fauxToolCall("plan_update", { nodeId: "n1", status: "done" }),
          fauxToolCall("ask_question", {
            type: "填空",
            subject: "数学",
            stem: "面积元素 $d\\sigma=$ ___",
            answer: "r dr dθ",
            difficulty: 2,
          }),
        ],
        { stopReason: "toolUse" },
      ),
    ]);
    const e3 = await drain(engine.answer(confirm.id, { choice: ["懂了"] }));
    const blank = (e3.filter((e) => e.type === "widget").at(-1) as { widget: WidgetView }).widget;
    models.scriptFaux([fauxAssistantMessage([fauxText("一字不差，对。")])]);
    const e4 = await drain(engine.answer(blank.id, { text: "r dr dθ" }));
    expect(
      (e4.find((e) => e.type === "widget") as { widget: WidgetView }).widget.state?.result,
    ).toBe("correct");
    // 结算
    models.scriptFaux([
      (context) => {
        const k =
          /^(K\d+) 数学·[^\n]*·二重积分$/m.exec(getCurrentSystemPrompt(context.messages))?.[1] ??
          "";
        return fauxAssistantMessage(
          [
            fauxToolCall("settle", {
              summary: "极坐标换元会了",
              items: [{ point: k, kind: "taught", result: "基本会", note: "面积元素会了" }],
            }),
          ],
          { stopReason: "toolUse" },
        );
      },
    ]);
    const e5 = await drain(engine.command({ sessionId: sid, name: "settle" }));
    const st = (e5.find((e) => e.type === "widget") as { widget: WidgetView }).widget;
    // 独立做对的题里有没标考点的，说不准就不降
    expect(st.state?.settle?.ai).toEqual(["基本会"]);
    await engine.confirmSettle(st.id, ["基本会"]);

    // 走过的阶段、计划图、作答记录、讲过的考点、结算都在
    const phases = d.sqlite
      .prepare("SELECT phase FROM session_phases WHERE session_id = ? ORDER BY at")
      .all(sid)
      .map((r) => (r as { phase: string }).phase);
    expect(phases).toEqual(["diagnose", "plan", "teach", "practice", "settle"]);
    expect((await engine.getSession(sid))?.plan?.nodes.map((n) => n.status)).toEqual([
      "done",
      "todo",
    ]);
    expect(one("SELECT count(*) AS n FROM answer_events WHERE session_id = ?", sid).n).toBe(2);
    expect(one("SELECT count(*) AS n FROM coverage WHERE session_id = ?", sid).n).toBe(1);
    expect(one("SELECT count(*) AS n FROM settlements WHERE session_id = ?", sid).n).toBe(1);
  });
  it("文本附件：只发一个 md 文件，模型收到的消息里有文件内容", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vesper-file-"));
    try {
      const { engine, models } = await setup(dir, true);
      const ref = saveTextFile(
        dir,
        Buffer.from("# 极坐标\n面积元素多一个 r"),
        "text/markdown",
        "笔记.md",
      );
      expect(
        await drain(
          engine.send({
            text: "",
            files: [{ path: "uploads/nope.md", mime: "text/markdown", name: "x" }],
          }),
        ),
      ).toEqual([{ type: "error", message: "附件找不到了，重新选一次" }]);
      models.scriptFaux([
        (context) => {
          const last = String(context.messages.at(-1)?.content);
          expect(last).toContain("【附件：笔记.md】");
          expect(last).toMatch(/面积元素多一个 r\n\n〔已学 0 分钟〕$/);
          return fauxAssistantMessage([fauxText("看到了。")]);
        },
      ]);
      const ev = await drain(engine.send({ text: "", files: [ref] }));
      expect(ev.at(-1)?.type).toBe("done");
      const sid = (ev[0] as { sessionId: string }).sessionId;
      const view = await engine.getSession(sid);
      const raw = () =>
        d.sqlite.prepare("SELECT parts FROM messages WHERE session_id=? AND seq=0").get(sid)?.parts;
      const original = raw();
      expect(original).toContain("〔已学 0 分钟〕");
      expect(view?.title).toBe("附件 · 笔记.md");
      expect(view?.messages[0]?.parts).toEqual([
        { type: "file", path: ref.path, mime: "text/markdown", name: "笔记.md" },
      ]);
      expect(raw()).toBe(original);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("答错后先讲解再出控件", () => {
  const EXPLAIN =
    "不对，答案是 B。你选 A，多半是把面积元素写成了 $dr\\,d\\theta$，漏了那个 $r$。极坐标下 $d\\sigma=r\\,dr\\,d\\theta$，这个 $r$ 是换元的雅可比行列式。";
  const confirmCall = (opts = ["看懂了，继续", "第 1 步：面积元素为什么多一个 r"]) =>
    fauxToolCall("ask_confirm", { question: "看懂了吗？", options: opts });
  const toolUse = { stopReason: "toolUse" } as const;

  /** 出一道题库选择题，返回会话 id 和控件 */
  async function openChoice() {
    const s = await setup();
    s.models.scriptFaux([
      fauxAssistantMessage([fauxToolCall("open_question", { id: "q-polar" })], toolUse),
    ]);
    const ev = await drain(s.engine.send({ text: "考我一道" }));
    const sid = (ev[0] as { sessionId: string }).sessionId;
    const w = (ev.find((e) => e.type === "widget") as { widget: WidgetView }).widget;
    return { ...s, sid, w };
  }
  const widgetsOf = (ev: SessionEvent[]) =>
    ev.flatMap((e) => (e.type === "widget" ? [e.widget] : []));
  const lastResult = (context: { messages: unknown[] }) => JSON.stringify(context.messages.at(-1));
  const textOf = (ev: SessionEvent[]) =>
    ev.flatMap((e) => (e.type === "text" ? [e.delta] : [])).join("");

  it("先出题再记错因和进度，仍拦截切阶段与第二个等待控件", async () => {
    const { engine, models, w } = await openChoice();
    models.scriptFaux([
      fauxAssistantMessage(
        [fauxToolCall("plan_init", { title: "积分", nodes: [{ id: "n1", label: "换元" }] })],
        toolUse,
      ),
      fauxAssistantMessage(
        [
          fauxText(EXPLAIN),
          fauxToolCall("ask_question", {
            type: "填空",
            subject: "数学",
            stem: "面积元素的因子是？",
            answer: "r",
            difficulty: 1,
          }),
          fauxToolCall("log_mistake", { widgetId: w.id, errorType: "概念不清", diagnosis: "漏 r" }),
          fauxToolCall("plan_update", { nodeId: "n1", status: "doing" }),
          fauxToolCall("set_phase", { phase: "settle", reason: "总结" }),
          fauxToolCall("mark_taught", { point: "二重积分", status: "taught" }),
          confirmCall(),
        ],
        toolUse,
      ),
    ]);
    const events = await drain(engine.answer(w.id, { choice: ["A"] }));
    expect(events.at(-1)?.type).toBe("done");
    expect(one("SELECT diagnosis FROM mistakes WHERE question_id='q-polar'").diagnosis).toBe(
      "漏 r",
    );
    expect(one("SELECT status FROM plan_nodes").status).toBe("doing");
    expect(one("SELECT count(*) n FROM coverage").n).toBe(1);
    expect(one("SELECT count(*) n FROM widgets WHERE status='open'").n).toBe(1);
    expect(
      events
        .filter((e) => e.type === "tool" && e.status === "error")
        .map((e) => e.type === "tool" && e.name),
    ).toEqual(["set_phase", "ask_confirm"]);
  });

  it("截图里的情形：只在思考里讲、正文没字就问「看懂了吗」→ 退回，写完讲解再问", async () => {
    const { engine, models, sid, w } = await openChoice();
    models.scriptFaux([
      fauxAssistantMessage(
        [
          { type: "thinking", thinking: "讲评：正确答案 B……写讲评文字。" },
          fauxToolCall("log_mistake", { widgetId: w.id, errorType: "概念不清", diagnosis: "漏 r" }),
          confirmCall(),
        ],
        toolUse,
      ),
      (context) => {
        expect(lastResult(context)).toContain("【先讲解】");
        expect(lastResult(context)).toContain("选择题答错了");
        return fauxAssistantMessage([fauxText(EXPLAIN), confirmCall()], toolUse);
      },
    ]);
    const ev = await drain(engine.answer(w.id, { choice: ["A"] }));
    // 只出了一个确认控件，且在讲解之后
    const confirms = widgetsOf(ev).filter((x) => x.kind === "confirm");
    expect(confirms).toHaveLength(1);
    const text = ev.flatMap((e) => (e.type === "text" ? [e.delta] : [])).join("");
    expect(text).toContain("答案是 B");
    expect(ev.findIndex((e) => e.type === "text")).toBeLessThan(
      ev.findIndex((e) => e.type === "widget" && e.widget.kind === "confirm"),
    );
    // 被退回的那次不在消息流里显示「出错了」，错因照常记了一次
    expect(ev.some((e) => e.type === "tool" && e.status === "error")).toBe(false);
    expect(one("SELECT count(*) AS n FROM widgets WHERE kind = 'confirm'").n).toBe(1);
    expect(one("SELECT diagnosis FROM mistakes WHERE question_id = 'q-polar'").diagnosis).toBe(
      "漏 r",
    );
    expect(ev.at(-1)?.type).toBe("done");
    // 存下来的消息里，退回的调用带着标记（界面据此隐藏）
    const view = await engine.getSession(sid);
    const held = view?.messages
      .flatMap((m) => m.parts)
      .find((p) => p.type === "tool_result" && String(p.output).startsWith("【先讲解】"));
    expect(held).toBeTruthy();
  });

  it("测底里答错只记一句就出下一题：不退回（H10 测底不讲解）", async () => {
    const s = await setup();
    s.models.scriptFaux([
      fauxAssistantMessage(
        [
          fauxToolCall("set_phase", { phase: "diagnose", reason: "摸底" }),
          fauxToolCall("open_question", { id: "q-polar" }),
        ],
        toolUse,
      ),
    ]);
    const first = await drain(s.engine.send({ text: "帮我摸底二重积分" }));
    const w = (first.find((e) => e.type === "widget") as { widget: WidgetView }).widget;
    s.models.scriptFaux([
      fauxAssistantMessage(
        [fauxText("这个点记下了，后面专门讲。"), fauxToolCall("open_question", { id: "q-polar" })],
        toolUse,
      ),
    ]);
    const ev = await drain(s.engine.answer(w.id, { choice: ["A"] }));
    expect(widgetsOf(ev).filter((x) => x.kind === "choice" && x.status === "open")).toHaveLength(1);
    expect(ev.some((e) => e.type === "tool" && e.status === "error")).toBe(false);
  });

  it("答错后不讲就直接出下一题，也退回", async () => {
    const { engine, models, w } = await openChoice();
    models.scriptFaux([
      fauxAssistantMessage([fauxToolCall("open_question", { id: "q-polar" })], toolUse),
      (context) => {
        expect(lastResult(context)).toContain("【先讲解】");
        return fauxAssistantMessage([fauxText(EXPLAIN), confirmCall()], toolUse);
      },
    ]);
    const ev = await drain(engine.answer(w.id, { choice: ["A"] }));
    expect(widgetsOf(ev).map((x) => x.kind)).toEqual(["choice", "confirm"]);
    expect(textOf(ev)).toContain("答案是 B");
  });

  it("讲解写在前一步（先记错因再讲）也算数，不退回", async () => {
    const { engine, models, w } = await openChoice();
    models.scriptFaux([
      fauxAssistantMessage(
        [
          fauxText(EXPLAIN),
          fauxToolCall("log_mistake", { widgetId: w.id, errorType: "概念不清", diagnosis: "漏 r" }),
        ],
        toolUse,
      ),
      fauxAssistantMessage([confirmCall()], toolUse),
    ]);
    const ev = await drain(engine.answer(w.id, { choice: ["A"] }));
    expect(widgetsOf(ev).filter((x) => x.kind === "confirm")).toHaveLength(1);
  });

  it("答对了可以直接给下一项控件，不复述也不确认", async () => {
    const { engine, models, w } = await openChoice();
    models.scriptFaux([fauxAssistantMessage([confirmCall(["继续", "换个专题"])], toolUse)]);
    const ev = await drain(engine.answer(w.id, { choice: ["B"] }));
    expect(widgetsOf(ev).filter((x) => x.kind === "confirm")).toHaveLength(1);
  });

  it("学生点「第 1 步」不懂：不讲那一步就再问，退回；选「看懂了」直接往下走", async () => {
    const { engine, models, w } = await openChoice();
    models.scriptFaux([fauxAssistantMessage([fauxText(EXPLAIN), confirmCall()], toolUse)]);
    const c1 = widgetsOf(await drain(engine.answer(w.id, { choice: ["A"] }))).at(-1) as WidgetView;
    models.scriptFaux([
      fauxAssistantMessage([confirmCall(["看懂了，继续", "第 2 步：θ 的范围"])], toolUse),
      (context) => {
        expect(lastResult(context)).toContain("第 1 步：面积元素为什么多一个 r");
        return fauxAssistantMessage(
          [
            fauxText(
              "单看第 1 步。把直角坐标里的小方块换成极坐标里的小扇环，扇环的径向宽是 $dr$，弧长是 $r\\,d\\theta$，面积就是两者相乘。",
            ),
            confirmCall(["看懂了，继续", "第 2 步：θ 的范围"]),
          ],
          toolUse,
        );
      },
    ]);
    const ev = await drain(engine.answer(c1.id, { choice: ["第 1 步：面积元素为什么多一个 r"] }));
    const c2 = widgetsOf(ev).at(-1) as WidgetView;
    expect(c2.kind).toBe("confirm");
    // 看懂了 → 直接出题，不要求讲解
    models.scriptFaux([
      fauxAssistantMessage([fauxToolCall("open_question", { id: "q-polar" })], toolUse),
    ]);
    const ev3 = await drain(engine.answer(c2.id, { choice: ["看懂了，继续"] }));
    expect(widgetsOf(ev3).at(-1)?.kind).toBe("choice");
  });

  it("学生在确认框里打字提问：不回答就出控件，退回", async () => {
    const { engine, models, w } = await openChoice();
    models.scriptFaux([fauxAssistantMessage([fauxText(EXPLAIN), confirmCall()], toolUse)]);
    const c1 = widgetsOf(await drain(engine.answer(w.id, { choice: ["A"] }))).at(-1) as WidgetView;
    models.scriptFaux([
      fauxAssistantMessage([confirmCall()], toolUse),
      (context) => {
        expect(lastResult(context)).toContain("打字问了问题");
        return fauxAssistantMessage(
          [
            fauxText(
              "可以。圆 $x^2+y^2\\le 2x$ 换成极坐标是 $r\\le 2\\cos\\theta$，所以 $\\theta$ 从 $-\\pi/2$ 到 $\\pi/2$。",
            ),
            confirmCall(),
          ],
          toolUse,
        );
      },
    ]);
    const ev = await drain(engine.answer(c1.id, { text: "θ 的范围怎么定？" }));
    // 第一个 widget 事件是刚答完的那个确认控件，新出的只有一个
    expect(widgetsOf(ev).filter((x) => x.status === "open")).toHaveLength(1);
    expect(textOf(ev)).toContain("r\\le 2\\cos\\theta");
  });

  it("填空题判错后同一批直接问「看懂了吗」：判分照常写，控件退回", async () => {
    const { engine, models } = await setup();
    models.scriptFaux([
      fauxAssistantMessage(
        [
          fauxToolCall("ask_question", {
            type: "填空",
            subject: "数学",
            stem: "面积元素 $d\\sigma=$ ___",
            answer: "r dr dθ",
            difficulty: 2,
          }),
        ],
        toolUse,
      ),
    ]);
    const ev = await drain(engine.send({ text: "出道填空" }));
    const blank = (ev.find((e) => e.type === "widget") as { widget: WidgetView }).widget;
    models.scriptFaux([
      fauxAssistantMessage(
        [
          fauxToolCall("grade_answer", { widgetId: blank.id, result: "wrong", feedback: "漏了 r" }),
          confirmCall(),
        ],
        toolUse,
      ),
      (context) => {
        expect(lastResult(context)).toContain("判了他没做对");
        return fauxAssistantMessage([fauxText(EXPLAIN), confirmCall()], toolUse);
      },
    ]);
    const ev2 = await drain(engine.answer(blank.id, { text: "dr dθ" }));
    expect(widgetsOf(ev2).filter((x) => x.kind === "confirm")).toHaveLength(1);
    expect(textOf(ev2)).toContain("答案是 B");
    expect(one("SELECT result FROM answer_events ORDER BY rowid DESC LIMIT 1").result).toBe(
      "wrong",
    );
  });

  it("模型一直不写讲解：退回两次后放行，不卡死", async () => {
    const { engine, models, w } = await openChoice();
    models.scriptFaux([
      fauxAssistantMessage([confirmCall()], toolUse),
      fauxAssistantMessage([confirmCall()], toolUse),
      fauxAssistantMessage([confirmCall()], toolUse),
    ]);
    const ev = await drain(engine.answer(w.id, { choice: ["A"] }));
    expect(widgetsOf(ev).filter((x) => x.kind === "confirm")).toHaveLength(1);
    expect(ev.at(-1)?.type).toBe("done");
  });
});

describe("中途出错后重试（prepareResume + resume）", () => {
  const toolUse = { stopReason: "toolUse" } as const;
  const broken = (text = "") =>
    fauxAssistantMessage(text, { stopReason: "error", errorMessage: "terminated" });
  const roles = async (engine: SessionEngine, sid: string) =>
    (await engine.getSession(sid))?.messages.map((m) => m.role);

  it("工具做完、下一步接口断了：重试从工具结果接着回，做完的工具不重跑", async () => {
    const { engine, models } = await setup(undefined, true);
    models.scriptFaux([
      fauxAssistantMessage(
        [fauxText("先查一下。"), fauxToolCall("bank_search", { query: "二重积分" })],
        toolUse,
      ),
      broken("搜到了，这道"),
    ]);
    const ev = await drain(engine.send({ text: "找道二重积分题" }));
    const sid = (ev[0] as { sessionId: string }).sessionId;
    expect(ev.at(-1)).toMatchObject({
      type: "error",
      message: expect.stringMatching(/^接口连接中途断了/),
    });
    // 出错时存下来给人看的半截回复（只有文字、没有原始消息）：重试前去掉，免得显示两遍
    d.sqlite
      .prepare(
        "INSERT INTO messages (id, session_id, seq, role, parts) VALUES ('half', ?, 3, 'assistant', ?)",
      )
      .run(sid, JSON.stringify([{ type: "text", text: "搜到了，这道" }]));
    d.sqlite
      .prepare(`INSERT INTO session_marks (id, session_id, message_id, kind, quote, occurrence)
        VALUES ('mark-half', ?, 'half', 'weak', '搜到了', 0)`)
      .run(sid);
    expect(await roles(engine, sid)).toEqual(["user", "assistant", "tool", "assistant"]);
    expect((await engine.getSession(sid))?.marks).toMatchObject([{ id: "mark-half" }]);
    expect(await engine.prepareResume(sid)).toBeNull();
    expect(await roles(engine, sid)).toEqual(["user", "assistant", "tool"]);
    expect((await engine.getSession(sid))?.marks).toEqual([]);
    models.scriptFaux([
      (context) => {
        // 模型看到的最后一条是工具结果，学生的话没有重发
        expect(context.messages.at(-1)?.role).toBe("toolResult");
        expect(JSON.stringify(context.messages).match(/找道二重积分题/g)).toHaveLength(1);
        return fauxAssistantMessage([fauxToolCall("open_question", { id: "q-polar" })], toolUse);
      },
    ]);
    const readUser = () =>
      d.sqlite
        .prepare("SELECT parts FROM messages WHERE session_id=? AND role='user'")
        .all(sid)
        .map(({ parts }) => String(parts));
    const before = readUser();
    expect(before[0]?.match(/〔已学/g)).toHaveLength(1);
    const ev2 = await drain(engine.resume(sid));
    expect(readUser()).toEqual(before);
    expect(ev2.some((e) => e.type === "widget")).toBe(true);
    expect(ev2.at(-1)?.type).toBe("done");
    expect(
      one("SELECT count(*) AS n FROM messages WHERE session_id = ? AND role = 'user'", sid).n,
    ).toBe(1);
    // 出了题就算回完了，再点重试不做任何事
    expect(await engine.prepareResume(sid)).toBe("这一回合已经回完了，不用重试");
  });

  it("讲到一半退出应用：重开后认得出断了，从工具结果接着讲，讲完不再提示", async () => {
    const { engine, models } = await setup(undefined, true);
    models.scriptFaux([
      fauxAssistantMessage(
        [fauxText("先查一下。"), fauxToolCall("bank_search", { query: "二重积分" })],
        toolUse,
      ),
    ]);
    let sid = "";
    // 工具结果一落库就退出：模型没有再被请求，也没有报错留下
    for await (const e of engine.send({ text: "找道二重积分题" })) {
      if (e.type === "session") sid = e.sessionId;
      if (e.type === "tool" && e.status === "done") break;
    }
    const restart = reopenStudy(models);
    expect(await roles(restart, sid)).toEqual(["user", "assistant", "tool"]);
    expect((await restart.getSession(sid))?.interrupted).toBe("resume");
    // 只看不改：读会话不会动消息
    expect(await roles(restart, sid)).toEqual(["user", "assistant", "tool"]);
    expect(await restart.prepareResume(sid)).toBeNull();
    models.scriptFaux([
      (context) => {
        expect(context.messages.at(-1)?.role).toBe("toolResult");
        return fauxAssistantMessage([fauxToolCall("open_question", { id: "q-polar" })], toolUse);
      },
    ]);
    await drain(restart.resume(sid));
    expect((await restart.getSession(sid))?.interrupted).toBeUndefined();
  });

  it("只留话不叫模型的消息不算断：回完后改判、确认结算、写笔记、并入支线", async () => {
    const { engine, models } = await setup();
    models.scriptFaux([fauxAssistantMessage("极限描述的是趋近时的走向。")]);
    const ev = await drain(engine.send({ text: "极限是什么" }));
    const sid = (ev[0] as { sessionId: string }).sessionId;
    const add = (seq: number, role: string, parts: unknown[]) =>
      d.sqlite
        .prepare("INSERT INTO messages (id, session_id, seq, role, parts) VALUES (?,?,?,?,?)")
        .run(`x${seq}`, sid, seq, role, JSON.stringify(parts));
    const state = async () => (await engine.getSession(sid))?.interrupted;
    expect(await state()).toBeUndefined();
    add(10, "user", [{ type: "answer", widgetId: "w", text: "【纠正】以学生为准。" }]);
    add(11, "user", [{ type: "command", name: "settled", text: "【结算】" }]);
    add(12, "user", [{ type: "command", name: "notes-written", text: "【整理到笔记】" }]);
    add(13, "user", [{ type: "quote", branchId: "b", quote: "", text: "结论" }]);
    expect(await state()).toBeUndefined();
    // 学生真说了话却没有回复
    add(14, "user", [{ type: "text", text: "继续" }]);
    expect(await state()).toBe("resume");
    // 工具还没做完就断：没有结果可接，要再发一句
    add(15, "assistant", [{ type: "tool_call", id: "c", name: "draw_figure", input: {} }]);
    expect(await state()).toBe("resend");
    d.sqlite.prepare("UPDATE sessions SET archived_from='chats' WHERE id=?").run(sid);
    expect(await state()).toBeUndefined();
  });

  it("写工具参数时先说在做什么", async () => {
    const { engine, models } = await setup();
    models.scriptFaux([
      fauxAssistantMessage([fauxToolCall("open_question", { id: "q-polar" })], toolUse),
    ]);
    const ev = await drain(engine.send({ text: "考我" }));
    const at = ev.findIndex((e) => e.type === "working");
    expect(ev[at]).toMatchObject({ tool: "open_question", startedAt: expect.any(Number) });
    expect(at).toBeLessThan(ev.findIndex((e) => e.type === "widget"));
  });

  it("刚答错就断了：重试时照样要求先讲解再问「看懂了吗」", async () => {
    const { engine, models } = await setup();
    models.scriptFaux([
      fauxAssistantMessage([fauxToolCall("open_question", { id: "q-polar" })], toolUse),
    ]);
    const ev = await drain(engine.send({ text: "考我" }));
    const sid = (ev[0] as { sessionId: string }).sessionId;
    const w = (ev.find((e) => e.type === "widget") as { widget: WidgetView }).widget;
    // 一个字没出就断：先悄悄重发两次，都断才报错
    models.scriptFaux([broken(), broken(), broken()]);
    expect((await drain(engine.answer(w.id, { choice: ["A"] }))).at(-1)?.type).toBe("error");
    expect(await engine.prepareResume(sid)).toBeNull();
    models.scriptFaux([
      fauxAssistantMessage(
        [fauxToolCall("ask_confirm", { question: "看懂了吗？", options: ["看懂了，继续"] })],
        toolUse,
      ),
      (context) => {
        expect(JSON.stringify(context.messages.at(-1))).toContain("【先讲解】");
        return fauxAssistantMessage(
          [
            fauxText(
              "不对，答案是 B。面积元素是 $r\\,dr\\,d\\theta$，你漏了那个 $r$，所以算小了。",
            ),
            fauxToolCall("ask_confirm", { question: "看懂了吗？", options: ["看懂了，继续"] }),
          ],
          toolUse,
        );
      },
    ]);
    const ev2 = await drain(engine.resume(sid));
    expect(ev2.filter((e) => e.type === "widget")).toHaveLength(1);
  });

  it("工具做完再请求模型时连接断了、一个字没出：悄悄重发，回合照常完成，看不到报错", async () => {
    const { engine, models } = await setup();
    models.scriptFaux([
      fauxAssistantMessage([fauxToolCall("bank_search", { query: "二重积分" })], toolUse),
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "terminated: read ECONNRESET",
      }),
      (context) => {
        // 重发的是同一个请求：最后一条还是工具结果
        expect(context.messages.at(-1)?.role).toBe("toolResult");
        return fauxAssistantMessage("找到一道 2024 年的。");
      },
    ]);
    const ev = await drain(engine.send({ text: "找道二重积分题" }));
    expect(ev.some((e) => e.type === "error")).toBe(false);
    expect(ev.at(-1)?.type).toBe("done");
    const sid = (ev[0] as { sessionId: string }).sessionId;
    expect(await roles(engine, sid)).toEqual(["user", "assistant", "tool", "assistant"]);
  });

  it("已经出了字才断：不自动重发（免得界面重复），报错并可以点重试", async () => {
    const { engine, models } = await setup();
    models.scriptFaux([broken("极限说的是"), fauxAssistantMessage("不该被用到")]);
    const ev = await drain(engine.send({ text: "极限是什么" }));
    expect(ev.at(-1)).toMatchObject({
      type: "error",
      message: expect.stringMatching(/^接口连接中途断了/),
    });
    const sid = (ev[0] as { sessionId: string }).sessionId;
    expect(await engine.prepareResume(sid)).toBeNull();
  });

  it("一直断：重发两次后报错，之后点重试能接上", async () => {
    const { engine, models } = await setup();
    let calls = 0;
    models.scriptFaux(
      Array(3).fill(() => {
        calls++;
        return broken();
      }),
    );
    const ev = await drain(engine.send({ text: "极限是什么" }));
    expect(calls).toBe(3);
    expect(ev.filter((e) => e.type === "error")).toHaveLength(1);
    const sid = (ev[0] as { sessionId: string }).sessionId;
    expect(await engine.prepareResume(sid)).toBeNull();
    models.scriptFaux([fauxAssistantMessage("极限描述的是趋近时的走向。")]);
    expect((await drain(engine.resume(sid))).at(-1)?.type).toBe("done");
  });

  it("不是连接问题的错误（余额不够）不重发", async () => {
    const { engine, models } = await setup();
    let calls = 0;
    models.scriptFaux([
      () => {
        calls++;
        return fauxAssistantMessage("", {
          stopReason: "error",
          errorMessage: "Insufficient Balance",
        });
      },
      () => {
        calls++;
        return fauxAssistantMessage("不该被用到");
      },
    ]);
    const ev = await drain(engine.send({ text: "你好" }));
    expect(calls).toBe(1);
    expect(ev.at(-1)).toMatchObject({ type: "error", message: expect.stringMatching(/^账户余额/) });
  });

  it("学生点了停止：哪怕是连接断开也不重发", async () => {
    const { engine, models } = await setup();
    const stop = new AbortController();
    let calls = 0;
    models.scriptFaux([
      () => {
        calls++;
        stop.abort();
        return broken();
      },
      () => {
        calls++;
        return fauxAssistantMessage("不该被用到");
      },
    ]);
    const ev2 = await drain(engine.send({ text: "再来" }, { signal: stop.signal }));
    expect(calls).toBe(1);
    expect(ev2.at(-1)?.type).toBe("error");
  });

  it("没有可重试的：正常回完的、存档会话、没选模型", async () => {
    const { engine, models } = await setup();
    models.scriptFaux([fauxAssistantMessage("你好。")]);
    const ev = await drain(engine.send({ text: "你好" }));
    const sid = (ev[0] as { sessionId: string }).sessionId;
    expect(await engine.prepareResume(sid)).toBe("这一回合已经回完了，不用重试");
    expect(await engine.prepareResume("nope")).toBe("会话不存在");
    d.sqlite.prepare("UPDATE sessions SET archived_from = 'learnharness'").run();
    expect(await engine.prepareResume(sid)).toBe("这是只读的存档会话，不能接着聊");
  });
});

describe("提示词", () => {
  it("prompts.gen.ts 和 prompts/ 下的文件一致（改了提示词要跑 gen:prompts）", () => {
    const dir = join(import.meta.dirname, "../prompts");
    const files: Record<string, string> = {};
    const walk = (p: string) => {
      for (const f of readdirSync(p).sort()) {
        const full = join(p, f);
        if (statSync(full).isDirectory()) walk(full);
        else if (f.endsWith(".md"))
          files[full.slice(dir.length + 1, -3)] = readFileSync(full, "utf8").trim();
      }
    };
    walk(dir);
    expect(PROMPTS).toEqual(files);
  });

  it("按阶段拼装，带上难度标准、考试倒计时和计划图；设置里能覆盖某一段", () => {
    const p = buildSystemPrompt({
      phase: "practice",
      subject: "数学",
      today: "2026-11-23",
      examDate: "2027-12-18",
      openWidgets: 0,
      plan: {
        id: "p",
        title: "二重积分",
        nodes: [
          {
            id: "n1",
            label: "极坐标",
            detail: null,
            status: "done",
            pointIds: [],
            after: [],
            messageId: null,
          },
        ],
      },
    });
    expect(p).toContain("现在的阶段：练习");
    expect(p).not.toContain("现在的阶段：测底");
    expect(p).toContain("预计得分率");
    expect(p).toContain("还有 390 天");
    expect(p).toContain("n1 极坐标（已完成）");
    expect(
      buildSystemPrompt(
        {
          phase: "teach",
          subject: null,
          today: "2026-11-23",
          examDate: null,
          openWidgets: 0,
          plan: null,
        },
        { "phases/teach": "自定义讲法" },
      ),
    ).toContain("自定义讲法");
  });
});

it("408 原题保留图片和科目，纯图片不预设数学或判卷", async () => {
  const dir = mkdtempSync(join(tmpdir(), "l4-image-"));
  try {
    const { engine, models } = await setup(dir);
    const image = saveImage(
      dir,
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
      ),
      "image/png",
    );
    for (const text of ["408 只讲这道二叉树题", ""]) {
      models.scriptFaux([
        (ctx) => {
          const user = ctx.messages.find((m) => m.role === "user");
          expect(user?.content).toEqual(
            expect.arrayContaining([expect.objectContaining({ type: "image" })]),
          );
          const context = JSON.stringify(user?.content);
          expect(context).toContain(text ? "408" : "待确认");
          expect(context).not.toContain("按考纲分组");
          expect(context).not.toContain("批改讲评");
          return fauxAssistantMessage("看到了。");
        },
      ]);
      const result = await drain(engine.send({ text, images: [image] }));
      expect(result.at(-1)?.type).toBe("done");
      const sid = result.find((e) => e.type === "session")?.sessionId ?? "";
      expect(one("SELECT subject FROM sessions WHERE id=?", sid).subject).toBe(text ? "408" : null);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("相同的章名参数不能在一次开场里反复试 coverage，改为计分考点后可查", async () => {
  const { engine, models } = await setup();
  const ask = (point: string) =>
    fauxAssistantMessage([fauxToolCall("coverage", { point })], { stopReason: "toolUse" });
  models.scriptFaux([
    ask("行列式"),
    ask("行列式"),
    (ctx) => {
      expect(JSON.stringify(ctx.messages.at(-1))).toContain("相同参数已被拒绝");
      return ask("行列式的概念与性质");
    },
    (ctx) => {
      expect(JSON.stringify(ctx.messages.at(-1))).toContain("掌握度");
      return fauxAssistantMessage("查到了。");
    },
  ]);
  const result = await drain(engine.send({ text: "行列式" }));
  expect(result.at(-1)?.type).toBe("done");
});

describe("学习安排", () => {
  const studyNudges = () =>
    one("SELECT count(*) n FROM messages m, json_each(m.parts) p WHERE p.value->>'$.studyNudge'=1")
      .n;
  const point = exactPoints("数学", ["行列式的概念"])[0]?.id ?? "";
  const proposal = (mode = "learn", count = 6, pointIds = [point]) =>
    fauxAssistantMessage(
      [
        fauxToolCall("propose_study", {
          title: "行列式",
          mode,
          recommended: "solid",
          reason: "先学会独立计算",
          units: ["符号", "定义", "性质", "展开", "策略", "应用"]
            .slice(0, count)
            .map((goal, i) => ({
              goal,
              id: `n${i}`,
              kind: mode === "practice" ? "question" : "lesson",
              ...(mode === "practice" ? { exercise: { type: "blank" } } : {}),
              pointIds,
              materials: ["原话"],
              required: [],
              optional: [],
              completion: "独立计算",
              additions: { intro: "理解定义", solid: "独立计算", deep: "变式", advanced: "综合" },
            })),
        }),
      ],
      { stopReason: "toolUse" },
    );
  it("只给主题也跟踪实际安排，旧会话不显示安排进度", async () => {
    const { engine, models } = await setup();
    models.scriptFaux([proposal(), fauxAssistantMessage("先看二阶行列式")]);
    const events = await drain(engine.send({ text: "行列式", supportsArrangement: true }));
    const updates = events.flatMap((e) => (e.type === "arrangement_progress" ? [e.progress] : []));
    expect(updates.at(-1)).toMatchObject({ stage: "check", units: 6, points: 6 });
    const legacy = await drain(engine.send({ text: "带我学一下行列式" }));
    expect(legacy.some((e) => e.type === "arrangement_progress")).toBe(false);
  });
  it("从零学矩阵一次交齐所有层次，编号还原、分级估时、切档及落盘重开一致", async () => {
    const { engine, models } = await setup();
    // 历史原始工时中位比 0.86。复杂度参与原始估时，个人速度只乘一次。
    d.sqlite.exec(`INSERT INTO sessions(id,title,subject,updated_at) VALUES ('old','往课','数学',0);
    INSERT INTO messages(id,session_id,seq,role,parts) VALUES ('old-m','old',0,'user','[]')`);
    const tasks = [70, 80, 86, 110, 120].map((actualSeconds, i) => ({
      unitId: String(i),
      status: "done",
      actualSeconds,
      baseSeconds: 100,
      finishedAt: i + 1,
    }));
    d.sqlite
      .prepare(
        "INSERT INTO widgets(id,session_id,message_id,kind,payload,state,status) VALUES('old-w','old','old-m','arrangement','{}',?,'answered')",
      )
      .run(JSON.stringify({ arrangement: { mode: "learn" }, tasks }));
    const ids = topicScope("数学", "矩阵").points.map((p) => p.id);
    const units = Array.from({ length: 15 }, (_, i) => ({
      id: `u${i}`,
      points: [`p${i + 1}`, ...(i === 14 ? ["p16", "p17"] : [])],
      required: i ? ["u0"] : [],
      ...(i === 2 ? { optional: ["u1"] } : {}),
      goal: `目标${i}`,
      completion: `能演示${i}`,
      levels: ["识别", "计算", "变式", "应用"].slice(i < 5 ? 0 : 1),
      effort: i === 0 ? 1 : i === 2 ? 3 : 2,
    }));
    const input = {
      mode: "learn",
      title: "矩阵",
      recommended: "intro",
      reason: "从基础开始",
      units,
    };
    let calls = 0;
    models.scriptFaux([
      (ctx) => {
        calls++;
        const tools = getCurrentTools(ctx.messages);
        expect(tools.map((t) => t.name).sort()).toEqual(["ask_confirm", "propose_study"]);
        expect(JSON.stringify(tools.find((t) => t.name === "propose_study")?.parameters)).toContain(
          "effort",
        );
        expect(JSON.stringify(ctx.messages)).toContain("p17");
        return fauxAssistantMessage([fauxToolCall("propose_study", input)], {
          stopReason: "toolUse",
        });
      },
    ]);
    const events = await drain(engine.send({ text: "带我学一下矩阵", supportsArrangement: true }));
    expect(events.at(-1)?.type).toBe("done");
    expect(calls).toBe(1);
    const updates = events.flatMap((e) => (e.type === "arrangement_progress" ? [e.progress] : []));
    expect(updates[0]).toMatchObject({ stage: "scope", units: 0, retry: false });
    expect(updates.at(-1)).toMatchObject({ stage: "check", points: 17, units: 15 });
    expect(updates.some((p) => p.stage === "plan" && p.units > 0 && p.units < 15)).toBe(true);
    expect(updates.every((p, i) => p.units >= (updates[i - 1]?.units ?? 0))).toBe(true);
    expect(
      events
        .slice(events.findIndex((e) => e.type === "widget"))
        .some((e) => e.type === "arrangement_progress"),
    ).toBe(false);
    const id = sid(events);
    const a = readArrangement(d, id);
    if (!a) throw new Error("没有安排");
    expect(a.source.flatMap((u) => u.pointIds)).toEqual(ids);
    expect(a.source[2]).toMatchObject({
      required: ["u0"],
      optional: ["u1"],
      materials: ["原话"],
      completion: "能演示2",
    });
    expect(a.source[5]?.additions).toEqual({ solid: "计算", deep: "变式", advanced: "应用" });
    expect(a.levels.intro.now).toHaveLength(5);
    expect(a.levels.solid.now).toHaveLength(15);
    expect(a.paceFactor).toBe(0.86);
    for (const [i, raw] of [7.2, 9, 10.8].entries()) {
      expect(a.units[i]?.levels.intro.rawMinutes).toBeCloseTo(raw);
      expect(a.units[i]?.levels.intro.estimatedMinutes).toBeCloseTo(raw * 0.86);
    }
    expect(a.levels.intro.minutes).toBeCloseTo(43);
    const before = previewArrangement(d, id, {
      version: a.version,
      depth: "advanced",
      minutes: 60,
    });
    reopenStudy(models);
    const after = previewArrangement(d, id, { version: a.version, depth: "advanced", minutes: 60 });
    expect(after.levels).toEqual(before.levels);
    expect(after.units[2]?.levels.advanced.estimatedMinutes).toBeCloseTo(36 * 0.86);
    expect(
      submitArrangement(d, id, { version: a.version, depth: "intro", minutes: 43 }).arrangement
        .targetMinutes,
    ).toBe(43);
    expect(calls).toBe(1);
  });

  it("精简安排拒绝错编号、无效工作量和缺失档位，重试可补查且不留半张卡", async () => {
    const { engine, models } = await setup();
    const call = (p: string, effort: number, levels: string[]) =>
      fauxAssistantMessage(
        [
          fauxToolCall("propose_study", {
            mode: "learn",
            title: "矩阵",
            recommended: "intro",
            reason: "先学基础",
            units: [
              {
                id: "read",
                points: [p],
                required: [],
                goal: "读阶数",
                completion: "能写出行列数",
                levels,
                effort,
              },
            ],
          }),
        ],
        { stopReason: "toolUse" },
      );
    const four = ["读阶数", "找元素", "还原", "应用"];
    models.scriptFaux([
      call("p1", 9, four),
      (ctx) => {
        expect(getCurrentTools(ctx.messages).some((t) => t.name === "find_points")).toBe(true);
        expect(JSON.stringify(ctx.messages.at(-1))).toContain("effort");
        return call("p1000", 1, four);
      },
      (ctx) => {
        expect(JSON.stringify(ctx.messages.at(-1))).toContain("超出范围");
        return call("p1", 1, []);
      },
      (ctx) => {
        expect(JSON.stringify(ctx.messages.at(-1))).toContain("levels");
        expect(one("SELECT count(*) n FROM widgets").n).toBe(0);
        return call("p1", 1, four);
      },
    ]);
    const result = await drain(
      engine.send({ text: "带我学一下矩阵，只学记号", supportsArrangement: true }),
    );
    const updates = result.flatMap((e) => (e.type === "arrangement_progress" ? [e.progress] : []));
    expect(updates.filter((p) => p.stage === "check")).toHaveLength(4);
    expect(updates.find((p) => p.retry)).toMatchObject({ units: 0 });
    expect(new Set(updates.map((p) => p.startedAt)).size).toBe(1);
    expect(widgets(result).filter((w) => w.kind === "arrangement")).toHaveLength(1);
  });

  it("明确学整章时不接受仅覆盖一个知识点的精简安排", async () => {
    const { engine, models } = await setup();
    models.scriptFaux([
      fauxAssistantMessage(
        [
          fauxToolCall("propose_study", {
            mode: "learn",
            title: "矩阵",
            recommended: "intro",
            reason: "从基础开始",
            units: [
              {
                id: "a",
                points: ["p1"],
                required: [],
                goal: "认行列",
                completion: "读出行列数",
                levels: ["读阶数", "找元素", "还原", "应用"],
                effort: 1,
              },
            ],
          }),
        ],
        { stopReason: "toolUse" },
      ),
      (ctx) => {
        expect(JSON.stringify(ctx.messages.at(-1))).toContain("整章安排遗漏 p2");
        expect(getCurrentTools(ctx.messages).some((t) => t.name === "find_points")).toBe(true);
        return fauxAssistantMessage("需要补充其余内容。");
      },
    ]);
    const ev = await drain(engine.send({ text: "带我学一下矩阵", supportsArrangement: true }));
    expect(ev.at(-1)?.type).toBe("done");
    expect(readArrangement(d, sid(ev))).toBeNull();
  });

  it.each(["带我学一下矩阵，按笔记讲", "学函数", "学矩阵和行列式"])(
    "补查入口保留 %s",
    async (text) => {
      const { engine, models } = await setup();
      models.scriptFaux([
        (ctx) => {
          expect(getCurrentTools(ctx.messages).map((t) => t.name)).toEqual(
            expect.arrayContaining(["notes_read", "find_points", "exam_focus"]),
          );
          return fauxAssistantMessage("请确认范围");
        },
      ]);
      expect((await drain(engine.send({ text, supportsArrangement: true }))).at(-1)?.type).toBe(
        "done",
      );
    },
  );

  const grading = (source = "合成题", separate = false) =>
    fauxAssistantMessage(
      [
        fauxToolCall("log_paper", {
          title: "合成卷",
          subject: "数学",
          rows: ["1", "2"].map((no) => ({
            no,
            type: "单选",
            stem: `${source}${no}`,
            point: "符号",
            answer: "A",
            correct: "B",
            result: "wrong",
            difficulty: 2,
            errorType: separate && no === "2" ? "概念不清" : "计算失误",
            diagnosis: separate && no === "2" ? "混淆定义" : "漏负号",
          })),
        }),
      ],
      { stopReason: "toolUse" },
    );
  const sid = (ev: SessionEvent[]) => ev.find((e) => e.type === "session")?.sessionId ?? "";
  const widgets = (ev: SessionEvent[]) =>
    ev.flatMap((e) => (e.type === "widget" ? [e.widget] : []));
  const cardReply = (step = false) =>
    fauxAssistantMessage(
      [
        fauxToolCall("ask_question", {
          type: "单选",
          subject: "数学",
          stem: "主、副对角线乘积分别为 7、4，行列式等于多少？",
          pointIds: [point],
          difficulty: 2,
          options: [
            { key: "A", text: "3" },
            { key: "B", text: "11" },
          ],
          answer: "A",
          step,
        }),
      ],
      { stopReason: "toolUse" },
    );
  const lesson = "二阶行列式的主对角线乘积减去副对角线乘积，例如 8−3=5。";
  const blankReply = (teach: boolean, challenge: boolean) =>
    fauxAssistantMessage(
      [
        ...(teach ? [fauxText(lesson)] : []),
        fauxToolCall("ask_question", {
          subject: "数学",
          type: "填空",
          pointIds: [point],
          stem: "主副对角线乘积分别为 6 和 3，行列式等于多少？",
          answer: "3",
          difficulty: challenge ? 4 : 2,
        }),
      ],
      { stopReason: "toolUse" },
    );
  it("快速查漏 30 分钟直接进 teach，首题前只交代任务，确认、路线和计时一致", async () => {
    const { engine, models } = await setup();
    const ids = [point, ...exactPoints("数学", ["初等矩阵", "伴随矩阵"]).map((p) => p.id)];
    models.scriptFaux([proposal("refresh", 6, ids)]);
    const id = sid(
      await drain(
        engine.send({
          text: "复习矩阵和行列式",
          subject: "数学",
          setup: { version: 2, mode: "refresh" },
          supportsArrangement: true,
        }),
      ),
    );
    const patch = { version: 1, minutes: 30, depth: "deep", probe: "quick" } as const;
    const preview = previewArrangement(d, id, patch);
    const a = submitArrangement(d, id, patch).arrangement;
    expect(a.levels.deep.probe).toEqual(preview.levels.deep.probe);
    expect(a.levels.deep.probe).toMatchObject({ count: 0, minutes: 0 });
    let prompt = "";
    models.scriptFaux([
      (ctx) => {
        prompt = getCurrentSystemPrompt(ctx.messages);
        expect(getCurrentTools(ctx.messages).map((t) => t.name)).not.toContain("next_probe");
        return cardReply();
      },
    ]);
    const events = await drain(engine.resume(id));
    expect(prompt).toContain("首题前也只用一两句说明任务，不讲知识或解法");
    expect(prompt).toContain(`本次约 ${a.targetMinutes} 分钟`);
    expect(prompt).not.toMatch(/测底 \d+ 题/);
    expect(events.some((e) => e.type === "text")).toBe(false);
    expect(widgets(events)).toContainEqual(
      expect.objectContaining({ kind: "choice", status: "open" }),
    );
    const view = await engine.getSession(id);
    expect(view?.phase).toBe("teach");
    const route = view?.widgets.find((w) => w.kind === "scope");
    expect(route?.payload.probeCap).toBe(0);
    expect(route?.state?.scope?.route?.minutes).toBe(a.targetMinutes);
    expect(new StudyTimer({ database: d }).state(id)?.targetMinutes).toBe(a.targetMinutes);
  });

  async function startDiagnosis() {
    const { engine, models } = await setup();
    const other = exactPoints("数学", ["初等矩阵"])[0]?.id ?? "";
    models.scriptFaux([proposal("refresh", 6, [point, other])]);
    const id = sid(
      await drain(
        engine.send({
          text: "带我复习一下矩阵和行列式",
          subject: "数学",
          setup: { version: 2, mode: "refresh" },
          supportsArrangement: true,
        }),
      ),
    );
    submitArrangement(
      d,
      id,
      { version: 1, probe: "quick", minutes: 45 },
      Number(one("SELECT max(created_at) at FROM widgets").at),
    );
    expect((await engine.getSession(id))?.phase).toBe("diagnose");
    return { engine, models, id };
  }

  it("快速查漏答不会耗尽预算，拒绝直接结算后开讲首单元", async () => {
    const { engine, models, id } = await startDiagnosis();
    const call = (name: string, args: Record<string, string>) =>
      fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
    models.scriptFaux([call("next_probe", { pointId: point }), cardReply()]);
    const question = widgets(await drain(engine.resume(id))).find((w) => w.questionId);
    if (!question) throw new Error("没有测底题");
    d.sqlite
      .prepare(
        "INSERT INTO study_time(id,session_id,phase,seconds,started_at,ended_at) VALUES ('t',?,'diagnose',286,0,286000)",
      )
      .run(id);
    const replies: string[] = [];
    models.scriptFaux([
      call("next_probe", {}),
      (ctx) => {
        replies.push(JSON.stringify(ctx.messages.at(-1)));
        return call("set_phase", { phase: "settle", reason: "测底结束" });
      },
      (ctx) => {
        replies.push(JSON.stringify(ctx.messages.at(-1)));
        return call("set_phase", { phase: "teach", reason: "补讲" });
      },
      call("plan_update", { nodeId: "n0", status: "doing" }),
      fauxAssistantMessage(
        [
          fauxText(`${lesson}先把左上和右下两个元素相乘，再减去右上和左下两个元素的乘积。`),
          fauxToolCall("ask_question", {
            type: "填空",
            subject: "数学",
            stem: "主副对角线乘积为 6 和 3，行列式等于多少？",
            answer: "3",
            difficulty: 2,
            pointIds: [point],
          }),
        ],
        { stopReason: "toolUse" },
      ),
    ]);
    const events = await drain(engine.answer(question.id, { unknown: true }));
    expect(events).toContainEqual(
      expect.objectContaining({ type: "tool", name: "set_phase", status: "error" }),
    );
    expect(replies[0]).toContain("剩余测底时间不够下一题");
    expect(widgets(events).find((w) => w.id === question.id)?.state?.unknown).toBe(true);
    expect(replies).toHaveLength(2);
    for (const text of replies) expect(text).toMatch(/set_phase.*teach.*plan_update.*n0/);
    expect((await engine.getSession(id))?.phase).toBe("teach");
    expect(readArrangement(d, id)?.active).toBe("n0");
    expect(widgets(events).some((w) => w.kind === "blank" && w.status === "open")).toBe(true);
  });

  it("复习还有单元时，页面结算命令可以直接结束测底", async () => {
    const { engine, models, id } = await startDiagnosis();
    models.scriptFaux([fauxAssistantMessage("今天到这里。")]);
    const events = await drain(engine.command({ sessionId: id, name: "settle" }));
    expect(events).toContainEqual(expect.objectContaining({ type: "phase", phase: "settle" }));
    expect((await engine.getSession(id))?.phase).toBe("settle");
  });

  it.each([
    ["learn", "从零学习行列式", "teach"],
    ["refresh", "复习查漏，复习行列式", "teach"],
    ["challenge", "拔高训练行列式，直接开始", "practice"],
    ["practice", "专项练习行列式", "practice"],
    ["explain", "这道行列式怎么做", "teach"],
    ["paper-review", "帮我批改行列式练习并讲错题", "review"],
  ] as const)("跨模式 · %s 从开场、重建引擎到结算", async (mode, text, phase) => {
    const { engine, models } = await setup();
    const paper = mode === "paper-review";
    const direct = mode === "challenge";
    const teach = mode === "learn" || mode === "explain";
    const request = blankReply(teach, mode === "challenge");
    models.scriptFaux([
      paper ? grading("合成题", true) : proposal(mode, mode === "explain" ? 1 : 2),
      ...(direct ? [request] : []),
    ]);
    let ev = await drain(
      engine.send({
        text,
        subject: "数学",
        setup: { version: 2, mode },
        supportsArrangement: true,
      }),
    );
    const id = sid(ev);
    const current = () => {
      const a = readArrangement(d, id);
      if (!a) throw new Error(JSON.stringify(ev));
      return a;
    };
    expect(current().confirmed).toBe(direct);
    if (!direct) {
      expect(widgets(ev).map((w) => w.kind)).toEqual(
        paper ? ["grading", "arrangement"] : ["arrangement"],
      );
      const change = {
        version: current().version,
        minutes: 60,
        ...(mode === "refresh" ? { probe: "none" as const } : {}),
      };
      expect(submitArrangement(d, id, change).continueTurn).toBe(true);
      expect(submitArrangement(d, id, change).applied).toBe(false);
    }
    const key = current().active ?? "";
    const finish = fauxAssistantMessage(
      [
        ...(paper ? [fauxText("这组错在两个对角线乘积要相减。例如 6 减 3 等于 3。")] : []),
        fauxToolCall("plan_update", { nodeId: key, status: "done" }),
      ],
      { stopReason: "toolUse" },
    );
    const end = fauxAssistantMessage("这次练习完成。");
    if (!direct && !paper) {
      models.scriptFaux([request]);
      ev = await drain(engine.resume(id));
    }
    expect((await engine.getSession(id))?.phase).toBe(phase);
    const q = widgets(ev).find((w) => w.kind === "blank");
    if (!paper) {
      expect(q?.status, JSON.stringify(ev)).toBe("open");
      const version = current().version;
      const changed = submitArrangement(d, id, {
        version,
        minutes: 30,
        ...(mode === "learn" ? { depth: "deep" } : {}),
        ...(mode === "practice"
          ? { questionCount: 1 }
          : mode === "explain"
            ? {}
            : { unitIds: [key] }),
      });
      expect(changed.continueTurn).toBe(false);
      expect(submitArrangement(d, id, { version, minutes: 120 }).applied).toBe(false);
      if (mode === "practice") {
        expect(current().questionCount).toBe(1);
      } else if (mode !== "explain") {
        expect(() =>
          submitArrangement(d, id, { version: current().version, unitIds: ["n1"] }),
        ).toThrow(/已开始/);
      }
    } else {
      expect(current().units).toHaveLength(2);
      const nos = current().units.find((u) => u.id === key)?.review?.questionIds ?? [];
      expect(nos).toHaveLength(1);
      expect(
        submitArrangement(d, id, { version: current().version, questionNos: nos }).applied,
      ).toBe(true);
    }
    expect(current().units.map((u) => u.id)).toEqual([key]);
    const reopened = reopenStudy(models);
    expect((await reopened.getSession(id, true))?.phase).toBe(phase);
    expect(studyContinuation(d, id)).toMatchObject({
      arrangementId: current().id,
      unitId: key,
      mode,
    });
    models.scriptFaux([finish, end]);
    if (paper) {
      expect(
        submitArrangement(d, id, {
          version: current().version,
          resume: { arrangementId: current().id, unitId: key },
        }).continueTurn,
      ).toBe(true);
      await drain(reopened.resume(id));
    } else {
      const next = studyContinuation(d, id);
      expect(next?.widgetId).toBe(q?.id);
      if (!next || !q) throw new Error("未能定位原题");
      expect(submitArrangement(d, id, { version: next.version, resume: next }).continueTurn).toBe(
        false,
      );
      expect(
        (await reopened.getSession(id))?.widgets
          .filter((w) => w.status === "open" && w.questionId)
          .map((w) => w.id),
      ).toEqual([q.id]);
      await drain(reopened.answer(q.id, { text: "3" }));
      expect(await drain(reopened.answer(q.id, { text: "4" }))).toMatchObject([{ type: "error" }]);
    }
    const errors = () =>
      d.sqlite
        .prepare(
          "SELECT j.value->>'$.output' error FROM messages m,json_each(m.parts) j WHERE m.role='tool' AND j.value->>'$.isError'=1",
        )
        .all();
    expect(errors()).toEqual([]);
    expect(current().done).toContain(key);
    const report = studySummary(d, id);
    expect(report?.stats).toMatchObject({ answered: paper ? 2 : 1, correct: paper ? 0 : 1 });
    const assessed = report?.kind === "assessment";
    models.scriptFaux([
      assessed
        ? fauxAssistantMessage(
            [
              fauxToolCall("settle", {
                summary: "已学定义",
                items: [
                  {
                    point: point.split("#")[0] ?? "",
                    kind: "taught",
                    result: "勉强",
                    note: "理解定义",
                  },
                ],
              }),
            ],
            { stopReason: "toolUse" },
          )
        : end,
    ]);
    const closing = await drain(reopened.command({ sessionId: id, name: "settle" }));
    expect(errors()).toEqual([]);
    expect(closing.at(-1)?.type).toBe("done");
    const tables = widgets(closing).filter((w) => w.kind === "settle");
    expect(tables).toHaveLength(assessed ? 1 : 0);
    if (assessed) await reopened.confirmSettle(tables[0]?.id ?? "", ["勉强"]);
    const view = await reopened.getSession(id);
    expect(view?.phase).toBe("settle");
    expect(view?.closing?.stats.answered).toBe(paper ? 2 : 1);
    expect(view?.widgets.filter((w) => w.status === "open" && w.kind !== "grading")).toEqual([]);
    expect(one("SELECT count(*) n FROM answer_events").n).toBe(paper ? 2 : 1);
    expect(one("SELECT count(*) n FROM settlements").n).toBe(assessed ? 1 : 0);
  });

  it("v0.1.13 合成库重复迁移，恢复旧设置和题卡，沿用旧流程答题并结算", async () => {
    const { models } = await setup();
    const settings = { kind: "chapter-study", depth: "intro", minutes: 120 };
    // v0.1.13 止于 0015_weekly，本版没有新增 SQL 迁移。
    expect(one("SELECT max(tag) tag FROM _migrations").tag).toBe("0015_weekly");
    d.sqlite
      .prepare(
        "INSERT INTO sessions(id,title,subject,phase,setup,updated_at) VALUES('old','旧会话','数学','practice',?,1)",
      )
      .run(JSON.stringify(settings));
    d.sqlite.exec(`INSERT INTO messages(id,session_id,seq,role,parts) VALUES
      ('u','old',0,'user','[{"type":"text","text":"按笔记学二重积分"}]'),
      ('a','old',1,'assistant','[{"type":"text","text":"试一下换元。"}]');
      INSERT INTO answer_events(id,session_id,question_id,at,context,result,answer_text) VALUES('prior','old','q-polar',1,'session','wrong','原有思路');
      INSERT INTO widgets(id,session_id,message_id,kind,question_id,status,payload) VALUES('old-card','old','a','choice','q-polar','open','{"stem":"合成题"}')`);
    const dir = mkdtempSync(join(tmpdir(), "vesper-l14-"));
    try {
      const path = join(dir, "old.db");
      d.sqlite.prepare("VACUUM INTO ?").run(path);
      d.close();
      d = openDatabase(path);
      expect(migrate(d.sqlite)).toEqual([]);
      expect(migrate(d.sqlite)).toEqual([]);
      const engine = new SessionEngine({ database: d, models, settings: new SettingsRepo(d.db) });
      expect(await engine.getSession("old")).toMatchObject({
        setup: settings,
        setupV2: { mode: "learn", depth: "intro", minutes: 120 },
        phase: "practice",
      });
      models.scriptFaux([
        (ctx) => {
          expect(getCurrentTools(ctx.messages).map((t) => t.name)).not.toContain("propose_study");
          return fauxAssistantMessage("答对了。");
        },
        fauxAssistantMessage(
          [
            fauxToolCall("settle", {
              summary: "完成换元",
              items: [{ point: "二重积分", kind: "taught", result: "勉强", note: "复习换元" }],
            }),
          ],
          { stopReason: "toolUse" },
        ),
      ]);
      expect((await drain(engine.answer("old-card", { choice: ["B"] }))).at(-1)?.type).toBe("done");
      const table = widgets(await drain(engine.command({ sessionId: "old", name: "settle" }))).find(
        (w) => w.kind === "settle",
      );
      await engine.confirmSettle(table?.id ?? "", ["勉强"]);
      expect(one("SELECT count(*) n FROM answer_events").n).toBe(2);
      expect(one("SELECT answer_text FROM answer_events WHERE id='prior'").answer_text).toBe(
        "原有思路",
      );
      expect(one("SELECT setup FROM sessions WHERE id='old'").setup).toBe(JSON.stringify(settings));
      expect(one("SELECT count(*) n FROM settlements").n).toBe(1);
      expect(readArrangement(d, "old")).toBeNull();
      expect(d.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      d.close();
      open = false;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ["learn", "从零讲行列式"],
    ["refresh", "复习行列式，不测底"],
    ["challenge", "拔高训练行列式"],
    ["practice", "专项练习行列式"],
    ["explain", "这道行列式怎么做"],
  ] as const)("%s 插卷时另一端不能提交暂停中的原题，接回后仍可作答", async (mode, text) => {
    const { engine, models } = await setup();
    models.scriptFaux([
      proposal(mode, 1),
      blankReply(mode === "learn" || mode === "explain", mode === "challenge"),
      grading(),
      fauxAssistantMessage("判卷结束。"),
    ]);
    const opening = await drain(
      engine.send({
        text: `${text}，直接开始`,
        setup: { version: 2, mode },
        supportsArrangement: true,
      }),
    );
    const id = sid(opening);
    const q = widgets(opening).find((w) => w.kind === "blank");
    if (!q) throw new Error(JSON.stringify(opening));
    expect(readArrangement(d, id)).toMatchObject({ mode, confirmed: true });
    await drain(engine.send({ sessionId: id, text: "这份新试卷只批改" }));
    const paper = readArrangement(d, id);
    expect(paper?.previousId).toBe(q.payload.arrangementId);
    expect(await drain(engine.answer(q.id, { text: "4" }))).toMatchObject([{ type: "error" }]);
    const restored = submitArrangement(d, id, { version: paper?.version ?? 0, restore: true });
    expect(restored.arrangement).toMatchObject({ mode, id: q.payload.arrangementId });
    expect(restored.continueTurn).toBe(false);
    models.scriptFaux([
      fauxAssistantMessage([fauxToolCall("plan_update", { nodeId: "n0", status: "done" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("做对了。"),
    ]);
    await drain(engine.answer(q.id, { text: "3" }));
    expect(studySummary(d, id)?.stats).toMatchObject({ answered: 1, correct: 1 });
    expect(one("SELECT count(*) n FROM answer_events").n).toBe(3);
  });

  it("讲评中插入另一份试卷，接回后结算统计只含原卷", async () => {
    const { models, engine } = await setup();
    models.scriptFaux([grading()]);
    const id = sid(
      await drain(engine.send({ text: "批改行列式并讲评", supportsArrangement: true })),
    );
    const first = readArrangement(d, id);
    const a = submitArrangement(d, id, {
      version: first?.version ?? 0,
      depth: "solid",
    }).arrangement;
    expect(a.active).toBeTruthy();
    models.scriptFaux([grading("另一份练习"), fauxAssistantMessage("判卷结束。")]);
    await drain(engine.send({ sessionId: id, text: "这份新试卷只批改" }));
    const paper = readArrangement(d, id);
    expect(paper?.previousId).toBe(a.id);
    const restored = submitArrangement(d, id, {
      version: paper?.version ?? 0,
      restore: true,
    }).arrangement;
    expect(restored).toMatchObject({ id: a.id, active: a.active, gradingId: a.gradingId });
    expect(studySummary(d, id)?.stats).toMatchObject({ answered: 2, correct: 0 });
    expect(one("SELECT count(*) n FROM answer_events").n).toBe(4);
  });

  it("讲评收尾不立即接回，原会话补充和另开安排不占用原题，重开仍能接回", async () => {
    const { engine, models } = await setup();
    const prompts: string[] = [];
    models.scriptFaux([proposal("learn", 1), blankReply(true, false), grading()]);
    const start = await drain(
      engine.send({ text: "从零讲行列式，直接开始", supportsArrangement: true }),
    );
    const id = sid(start);
    const q = widgets(start).find((w) => w.kind === "blank");
    if (!q) throw new Error("缺少原题");
    await drain(engine.send({ sessionId: id, text: "这份新试卷批改后讲错题" }));
    const paper = readArrangement(d, id);
    if (!paper?.previousId) throw new Error("没有插卷");
    const review = submitArrangement(d, id, { version: paper.version, depth: "solid" }).arrangement;
    const active = review.active;
    if (!active) throw new Error("没有进行中的讲评单元");
    models.scriptFaux([
      (ctx) => {
        prompts.push(getCurrentSystemPrompt(ctx.messages));
        return replyTools(
          fauxText(lesson),
          fauxToolCall("plan_update", { nodeId: active, status: "done" }),
        );
      },
      fauxAssistantMessage("讲评完了。"),
      fauxAssistantMessage("这次的讲评结束。"),
    ]);
    await drain(engine.resume(id));
    expect(readArrangement(d, id)?.done).toContain(review.active);
    await drain(engine.command({ sessionId: id, name: "settle" }));
    const again = reopenStudy(models);
    models.scriptFaux([
      (ctx) => {
        prompts.push(getCurrentSystemPrompt(ctx.messages));
        return fauxAssistantMessage("可以从学习安排接回。");
      },
      proposal("learn", 1),
    ]);
    const extra = await drain(again.send({ sessionId: id, text: "我想继续原来的学习" }));
    expect(extra.at(-1)?.type).toBe("done");
    const another = sid(
      await drain(again.send({ text: "从零学习行列式", supportsArrangement: true })),
    );
    expect(another).not.toBe(id);
    expect(readArrangement(d, another)?.confirmed).toBe(false);
    const view = await again.getSession(id, true);
    expect(view?.phase).toBe("settle");
    expect(view?.widgets.find((w) => w.id === review.id)?.state?.arrangement?.previousId).toBe(
      q.payload.arrangementId,
    );
    expect(
      view?.widgets.find((w) => w.id === q.payload.arrangementId)?.state?.arrangement?.paused,
    ).toBeTruthy();
    expect(await drain(again.answer(q.id, { text: "4" }))).toMatchObject([
      { type: "error", message: expect.stringContaining("请先接回") },
    ]);
    expect(one("SELECT status FROM widgets WHERE id=?", q.id).status).toBe("open");
    const restored = submitArrangement(d, id, {
      version: readArrangement(d, id)?.version ?? 0,
      restore: true,
    });
    expect(restored.continueTurn).toBe(false);
    expect(studyContinuation(d, id)?.widgetId).toBe(q.id);
    models.scriptFaux([
      replyTools(fauxToolCall("plan_update", { nodeId: "n0", status: "done" })),
      fauxAssistantMessage("答对了。"),
    ]);
    await drain(again.answer(q.id, { text: "3" }));
    expect(studySummary(d, id)?.stats).toMatchObject({ answered: 1, correct: 1 });
    expect(prompts.map((p) => p.includes("个控件学生没作答"))).toEqual([false, false]);
  });

  it.each(["未答", "答错"])("讲评巩固题%s就结算，接回原题后仍能继续下一题", async (result) => {
    const { engine, models } = await setup();
    models.scriptFaux([proposal("learn", 1), blankReply(true, false), grading()]);
    const ev = await drain(
      engine.send({ text: "从零讲行列式，直接开始", supportsArrangement: true }),
    );
    const id = sid(ev);
    const original = widgets(ev).find((w) => w.kind === "blank");
    if (!original) throw new Error("缺原题");
    await drain(engine.send({ sessionId: id, text: "这份新试卷批改后讲错题" }));
    const a = readArrangement(d, id);
    if (!a?.previousId) throw new Error("缺插卷");
    submitArrangement(d, id, { version: a.version, depth: "advanced" });
    models.scriptFaux([
      replyTools(fauxText(lesson), ...cardReply().content),
      fauxAssistantMessage("结束讲评。"),
    ]);
    const check = widgets(await drain(engine.resume(id))).find((w) => w.kind === "choice");
    expect(check?.payload.arrangementId).toBe(a.id);
    if (result === "答错") {
      models.scriptFaux([
        replyTools(
          fauxText(lesson),
          fauxToolCall("plan_update", {
            nodeId: readArrangement(d, id)?.active ?? "",
            status: "done",
          }),
        ),
        fauxAssistantMessage("这道题讲完了。"),
        fauxAssistantMessage("结束讲评。"),
      ]);
      await drain(engine.answer(check?.id ?? "", { choice: ["B"] }));
      expect(
        one("SELECT result FROM answer_events WHERE question_id=?", check?.questionId ?? "").result,
      ).toBe("wrong");
    }
    await drain(engine.command({ sessionId: id, name: "settle" }));
    expect(
      submitArrangement(d, id, { version: readArrangement(d, id)?.version ?? 0, restore: true })
        .continueTurn,
    ).toBe(false);
    expect(studyContinuation(d, id)?.widgetId).toBe(original.id);
    expect(studyFlow(d, id)?.remedial).toBe(false);
    models.scriptFaux([cardReply()]);
    const next = await drain(engine.answer(original.id, { text: "3" }));
    expect(
      widgets(next)
        .filter((w) => w.status === "open")
        .map((w) => w.kind),
    ).toEqual(["choice"]);
    expect(one("SELECT count(*) n FROM answer_events").n).toBe(result === "答错" ? 4 : 3);
  });

  it("两端同交一张题卡只收第一份，重发不改原作答", async () => {
    const { engine, models } = await setup();
    models.scriptFaux([
      proposal("learn", 1),
      fauxAssistantMessage([fauxText(lesson), ...cardReply().content], { stopReason: "toolUse" }),
    ]);
    const first = await drain(
      engine.send({ text: "从零讲行列式，直接开始", supportsArrangement: true }),
    );
    const q = widgets(first).find((w) => w.kind === "choice");
    if (!q) throw new Error("没有首题");
    models.scriptFaux([
      fauxAssistantMessage([fauxToolCall("plan_update", { nodeId: "n0", status: "done" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("完成。"),
    ]);
    const send = (choice: string) =>
      drain(engine.answer(q.id, { choice: [choice], text: "保留草稿" }));
    const results = await Promise.all([send("A"), send("B")]);
    expect(one("SELECT count(*) n FROM answer_events").n).toBe(1);
    expect(results[1]).toMatchObject([{ type: "error" }]);
    expect(await send("B")).toMatchObject([{ type: "error" }]);
    expect(one("SELECT answer_choice,answer_text FROM answer_events")).toMatchObject({
      answer_choice: "A",
      answer_text: "保留草稿",
    });
    expect(one("SELECT count(*) n FROM mistakes").n).toBe(0);
  });

  it("两端同确认及迟到的预览不重复结算、不覆盖先提交的评估", async () => {
    const { engine, models } = await setup();
    models.scriptFaux([
      proposal("learn", 1),
      fauxAssistantMessage(
        [fauxText(lesson), fauxToolCall("plan_update", { nodeId: "n0", status: "done" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("完成。"),
    ]);
    const id = sid(
      await drain(engine.send({ text: "从零讲行列式，直接开始", supportsArrangement: true })),
    );
    models.scriptFaux([
      fauxAssistantMessage(
        [
          fauxToolCall("settle", {
            summary: "已学定义",
            items: [
              {
                point: point.split("#")[0] ?? "",
                kind: "taught",
                result: "勉强",
                note: "会算二阶行列式",
              },
            ],
          }),
        ],
        { stopReason: "toolUse" },
      ),
    ]);
    const table = widgets(await drain(engine.command({ sessionId: id, name: "settle" }))).find(
      (w) => w.kind === "settle",
    );
    if (!table) throw new Error("没有结算表");
    const race = await Promise.allSettled([
      engine.confirmSettle(table.id, ["勉强"]),
      engine.confirmSettle(table.id, ["没懂"]),
      engine.previewSettle(table.id, ["没懂"]),
    ]);
    expect(one("SELECT count(*) n FROM settlements").n).toBe(1);
    expect(race.map((r) => r.status)).toEqual(["fulfilled", "rejected", "rejected"]);
    expect(
      one("SELECT state->>'$.settle.results[0]' result FROM widgets WHERE kind='settle'").result,
    ).toBe("勉强");
    expect(one("SELECT count(*) n FROM messages WHERE parts->>'$[0].name'='settled'").n).toBe(1);
  });

  it("行列式只点一次开始学习，断线后按已提交的安排开讲，0 题测底，三处分钟一致", async () => {
    const { engine, models } = await setup(undefined, true);
    let requests = 0;
    models.scriptFaux([
      (ctx) => {
        requests++;
        const names = getCurrentTools(ctx.messages).map((t) => t.name);
        expect(names).toContain("propose_study");
        for (const name of ["ask_question", "show_scope", "plan_init", "next_probe"])
          expect(names).not.toContain(name);
        return proposal();
      },
      (ctx) => {
        requests++;
        expect(getCurrentSystemPrompt(ctx.messages)).toContain("本次约 60 分钟");
        expect(getCurrentSystemPrompt(ctx.messages)).toContain(
          "同一条回复里调用工具，以能点的控件结尾",
        );
        return fauxAssistantMessage(
          "二阶行列式的主对角线乘积减去副对角线乘积，这个负号来自交换一次列。",
        );
      },
      (ctx) => {
        requests++;
        expect(getCurrentSystemPrompt(ctx.messages)).toContain("上段已展示，不要复述");
        expect(getCurrentSystemPrompt(ctx.messages)).toContain("别为补控件凑题");
        return cardReply(true);
      },
    ]);
    const events = await drain(
      engine.send({
        text: "带我学一下行列式相关章节，在笔记里已经有相关内容，按那个来教就可以",
        setup: { kind: "chapter-study", depth: "intro", minutes: 120 },
        supportsArrangement: true,
      }),
    );
    const id = sid(events);
    expect(widgets(events).map((w) => w.kind)).toEqual(["arrangement"]);
    const card = widgets(events)[0]?.state?.arrangement;
    expect(card?.targetMinutes).toBe(60);
    for (const depth of ["intro", "solid", "advanced", "intro"] as const)
      previewArrangement(d, id, { version: 1, depth });
    expect(requests).toBe(1);
    submitArrangement(d, id, { version: 1 });
    expect(await engine.prepareResume(id)).toBeNull();
    const resumed = await drain(engine.resume(id));
    expect(requests).toBe(3);
    expect(widgets(resumed).map((w) => w.kind)).toEqual(["choice"]);
    expect(studyNudges()).toBe(1);
    expect(resumed.some((e) => e.type === "text")).toBe(true);
    const view = await engine.getSession(id);
    expect(view?.phase).toBe("teach");
    expect(view?.plan?.nodes[0]?.status).toBe("doing");
    expect(view?.widgets.map((w) => w.kind).sort()).toEqual(["arrangement", "choice", "scope"]);
    expect(view?.widgets.find((w) => w.kind === "scope")?.state?.scope?.route?.minutes).toBe(60);
    expect(view?.setupV2?.minutes).toBe(60);
    expect(new StudyTimer({ database: d }).state(id)?.targetMinutes).toBe(60);
    expect(card?.levels.intro.probe.count).toBe(0);
    expect(await engine.prepareResume(id)).toContain("已经回完");
  });
  it("直接开始、只讲这道和只批改均不出安排卡", async () => {
    const { engine, models } = await setup();
    for (const [text, mode, depth] of [
      ["从零讲行列式，两小时，直接开始", "learn", "solid"],
      ["只讲这道行列式", "explain", "intro"],
      ["只批改", "paper-review", "intro"],
    ] as const) {
      models.scriptFaux([
        mode === "paper-review" ? grading() : proposal(mode),
        fauxAssistantMessage("开始。"),
      ]);
      const events = await drain(engine.send({ text, supportsArrangement: true }));
      const id = sid(events);
      expect(readArrangement(d, id)).toMatchObject({
        confirmed: true,
        selected: depth,
        ...(mode === "learn" ? { minutes: 120 } : {}),
      });
      expect((await engine.getSession(id))?.widgets.some((w) => w.kind === "arrangement")).toBe(
        false,
      );
      if (mode === "paper-review") expect(widgets(events)[0]?.kind).toBe("grading");
    }
  });
  it("中途批改先出表再按错因合并，选题不重记，接回原计划", async () => {
    const { engine, models } = await setup();
    models.scriptFaux([
      proposal(),
      fauxAssistantMessage("先看行列式的定义。"),
      fauxAssistantMessage("先认一下对角线。"),
      grading(),
    ]);
    const id = sid(
      await drain(engine.send({ text: "从零讲行列式，直接开始", supportsArrangement: true })),
    );
    const plan = await loadPlan(d, id);
    const ev = await drain(engine.send({ sessionId: id, text: "这份新试卷帮我批改" }));
    expect(widgets(ev).map((w) => w.kind)).toEqual(["grading", "arrangement"]);
    const a = readArrangement(d, id);
    expect(a?.units).toHaveLength(1);
    expect(a?.units[0]?.review?.questionIds).toEqual(["1", "2"]);
    models.scriptFaux([
      (ctx) => {
        expect(getCurrentSystemPrompt(ctx.messages)).toContain("本组仅讲第 2 题");
        expect(getCurrentSystemPrompt(ctx.messages)).toContain("现在的阶段：批改");
        for (const t of getCurrentTools(ctx.messages)) {
          expect(t.name).not.toBe("record_question");
          if (["find_points", "exam_focus"].includes(t.name))
            expect(t.description).toContain("仅当批改表缺少");
        }
        return fauxAssistantMessage("第 2 题先检查负号。你漏掉了交换两行引入的负号。");
      },
    ]);
    const selection = await drain(
      engine.answer(a?.gradingId ?? "", { arrangementVersion: a?.version ?? 0, choice: ["2"] }),
    );
    expect(selection.some((e) => e.type === "error")).toBe(false);
    const chosen = readArrangement(d, id);
    if (!chosen) throw new Error("缺少讲评安排");
    expect(chosen.units[0]?.review?.questionIds).toEqual(["2"]);
    const table = (await engine.getSession(id))?.widgets.find((w) => w.kind === "grading");
    expect(table?.state?.rows?.map((r) => !!r.explained)).toEqual([false, true]);
    const restored = submitArrangement(d, id, {
      version: chosen.version,
      restore: true,
    }).arrangement;
    expect(restored.mode).toBe("learn");
    expect(await loadPlan(d, id)).toEqual(plan);
    expect(one("SELECT count(*) n FROM answer_events").n).toBe(2);
    expect((await engine.getSession(id))?.phase).toBe("teach");
  });
  it.each([true, false])("出表后断线，直接补安排，工具返回已落库 %s", async (saved) => {
    const { engine, models } = await setup();
    d.sqlite.exec(
      "CREATE TRIGGER stop_card BEFORE INSERT ON widgets WHEN NEW.kind='arrangement' BEGIN SELECT RAISE(ABORT,'断线'); END",
    );
    models.scriptFaux([
      fauxAssistantMessage(
        [
          ...grading().content,
          fauxToolCall("ask_confirm", {
            reason: "material",
            question: "要讲评吗？",
            options: ["继续"],
          }),
        ],
        { stopReason: "toolUse" },
      ),
    ]);
    const events = await drain(engine.send({ text: "批改试卷", supportsArrangement: true }));
    const id = sid(events);
    expect(events.at(-1)?.type).toBe("error");
    expect(widgets(events).map((w) => w.kind)).toEqual(["grading"]);
    expect(readArrangement(d, id)).toBeNull();
    d.sqlite.exec("DROP TRIGGER stop_card");
    if (!saved) d.sqlite.exec("DELETE FROM messages WHERE role='tool'");
    expect(await engine.prepareResume(id)).toBeNull();
    const resumed = await drain(engine.resume(id));
    expect(widgets(resumed).map((w) => w.kind)).toEqual(["grading", "arrangement"]);
    expect(readArrangement(d, id)?.gradingId).toBe(widgets(events)[0]?.id);
    expect(one("SELECT count(*) n FROM answer_events").n).toBe(2);
    expect(one("SELECT count(*) n FROM messages WHERE role='tool'").n).toBe(1);
    expect(await engine.prepareResume(id)).toContain("已经回完");
  });
  it("中途只批改时出表直接简报，接回原进度后不重复记分", async () => {
    const { engine, models } = await setup();
    models.scriptFaux([
      proposal(),
      fauxAssistantMessage("先看行列式。"),
      fauxAssistantMessage("先认一下对角线。"),
      grading(),
      (ctx) => {
        expect(getCurrentSystemPrompt(ctx.messages)).toContain("接回原进度");
        expect(getCurrentSystemPrompt(ctx.messages)).toContain("2 题得分未知");
        expect(getCurrentTools(ctx.messages).map((t) => t.name)).not.toContain("settle");
        return fauxAssistantMessage("两题都漏了负号，分数未知。可接回原进度。");
      },
    ]);
    const id = sid(
      await drain(engine.send({ text: "从零讲行列式，直接开始", supportsArrangement: true })),
    );
    const before = readArrangement(d, id);
    const ev = await drain(engine.send({ sessionId: id, text: "这份新试卷只批改" }));
    expect(ev.at(-1)?.type).toBe("done");
    expect(widgets(ev).map((w) => w.kind)).toEqual(["grading"]);
    const a = readArrangement(d, id);
    expect(a).toMatchObject({ previousId: before?.id, selected: "intro", confirmed: true });
    const restored = submitArrangement(d, id, {
      version: a?.version ?? 0,
      restore: true,
    }).arrangement;
    expect(restored).toMatchObject({
      id: before?.id,
      active: before?.active,
      planId: before?.planId,
    });
    expect(one("SELECT count(*) n FROM answer_events").n).toBe(2);
  });
  it("只发图片时根据笔迹澄清一次，确认交卷后才判分", async () => {
    const dir = mkdtempSync(join(tmpdir(), "l9-img-"));
    try {
      const { engine, models } = await setup(dir);
      const photo = saveImage(dir, Buffer.from("合成图片"), "image/png");
      models.scriptFaux([
        (ctx) => {
          expect(JSON.stringify(ctx.messages)).toContain("只有题面就讲原题");
          return fauxAssistantMessage(
            [
              fauxToolCall("ask_confirm", {
                reason: "material",
                question: "这是交卷还是草稿？",
                options: ["交卷", "草稿"],
              }),
            ],
            { stopReason: "toolUse" },
          );
        },
        (ctx) => {
          expect(getCurrentTools(ctx.messages).map((t) => t.name)).not.toContain("ask_confirm");
          return grading();
        },
      ]);
      const ev = await drain(engine.send({ text: "", images: [photo], supportsArrangement: true }));
      expect(ev.some((e) => e.type === "arrangement_progress")).toBe(false);
      const c = widgets(ev)[0];
      expect(c?.kind).toBe("confirm");
      expect(one("SELECT count(*) n FROM answer_events").n).toBe(0);
      const answers = await drain(engine.answer(c?.id ?? "", { choice: ["A"] }));
      expect(answers.at(-1)?.type).toBe("done");
      expect(readArrangement(d, sid(ev))?.mode).toBe("paper-review");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("回答范围澄清后仍以开场原话为材料，允许只学选中的一部分", async () => {
    const { engine, models } = await setup();
    models.scriptFaux([
      fauxAssistantMessage(
        [
          fauxToolCall("ask_confirm", {
            reason: "material",
            question: "这次先学什么？",
            options: ["只看第一项", "整章"],
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall("propose_study", {
            mode: "learn",
            title: "矩阵",
            recommended: "intro",
            reason: "先学记号",
            units: [
              {
                id: "a",
                points: ["p1"],
                required: [],
                goal: "认行列",
                completion: "读出行列数",
                levels: ["读阶数", "找元素", "还原", "应用"],
                effort: 1,
              },
            ],
          }),
        ],
        { stopReason: "toolUse" },
      ),
    ]);
    const events = await drain(engine.send({ text: "带我学一下矩阵", supportsArrangement: true }));
    const confirm = widgets(events)[0];
    expect(confirm?.kind).toBe("confirm");
    const result = await drain(engine.answer(confirm?.id ?? "", { choice: ["A"] }));
    expect(result.at(-1)?.type).toBe("done");
    expect(readArrangement(d, sid(events))?.source[0]?.materials).toEqual(["原话"]);
  });
  it("意图冲突只问一次，选从零后仍然不能测底", async () => {
    const { engine, models } = await setup();
    const ev = await drain(
      engine.send({
        text: "我只想测一下行列式",
        setup: { version: 2, mode: "learn" },
        supportsArrangement: true,
      }),
    );
    const w = widgets(ev)[0];
    expect(w?.payload.modeChoice).toBe(true);
    models.scriptFaux([proposal()]);
    const next = await drain(engine.answer(w?.id ?? "", { choice: ["A"] }));
    expect(widgets(next).map((w) => w.kind)).toEqual(["confirm", "arrangement"]);
    expect(readArrangement(d, sid(ev))?.mode).toBe("learn");
    expect(one("SELECT count(*) n FROM widgets WHERE kind='confirm'").n).toBe(1);
  });
  it("无提示复验答对后自动继续未完成的安排", async () => {
    const { engine, models } = await setup();
    models.scriptFaux([
      proposal(),
      fauxAssistantMessage("先讲定义。"),
      fauxAssistantMessage("先认一下对角线。"),
      fauxAssistantMessage("接着看行列式的性质。"),
    ]);
    const id = sid(
      await drain(engine.send({ text: "从零讲行列式，直接开始", supportsArrangement: true })),
    );
    const w = await createWidget(d, {
      sessionId: id,
      messageId: "m",
      kind: "choice",
      questionId: "q-polar",
      payload: { stem: "合成复验", drill: { id: "synthetic", stage: "transfer" } },
    });
    const after = await drain(engine.answer(w.id, { choice: ["B"] }));
    expect(widgets(after).some((w) => w.kind === "confirm")).toBe(false);
    expect(after.filter((e) => e.type === "text").map((e) => e.delta)).toEqual([
      "接着看行列式的性质。",
    ]);
  });
  it("讲完缺控件只补一次，仍无操作时点继续可正常出题；打开旧题卡不重讲", async () => {
    const { engine, models } = await setup();
    let retries = 0;
    models.scriptFaux([
      proposal(),
      fauxAssistantMessage(lesson),
      (ctx) => {
        retries++;
        expect(getCurrentSystemPrompt(ctx.messages)).toContain("不要复述");
        return fauxAssistantMessage("先认一下对角线。");
      },
      cardReply(),
    ]);
    const events = await drain(
      engine.send({ text: "从零讲行列式，直接开始", supportsArrangement: true }),
    );
    const id = sid(events);
    expect(retries).toBe(1);
    const button = widgets(events).find((w) => w.kind === "confirm");
    expect(button?.payload.options).toEqual([{ key: "A", text: "继续" }]);
    expect(studyNudges()).toBe(1);
    expect(one("SELECT count(*) n FROM messages WHERE role='assistant'").n).toBe(3);
    const after = await drain(engine.answer(button?.id ?? "", { choice: ["A"] }));
    const question = widgets(after).find((w) => w.kind === "choice");
    expect(question?.status).toBe("open");
    const next = studyContinuation(d, id);
    expect(next?.widgetId).toBe(question?.id);
    expect(next?.units[0]?.taught).toEqual([point]);
    if (!next) throw new Error("没有续学入口");
    const resumed = submitArrangement(d, id, { version: next.version, resume: next });
    expect(resumed.continueTurn).toBe(false);
    expect(studyContinuation(d, id)?.widgetId).toBe(question?.id);
    expect(one("SELECT count(*) n FROM messages WHERE role='assistant'").n).toBe(4);
  });

  it.each(["原题", "只批改", "学完", "结算", "支线", "旧会话", "暂停", "未确认"])(
    "%s 不补请求、不补继续",
    async (kind) => {
      const { engine, models } = await setup();
      const send = (text: string) => engine.send({ text, supportsArrangement: kind !== "旧会话" });
      let extra = 0;
      const unexpected = () => {
        extra++;
        return fauxAssistantMessage("不应发出");
      };
      const stop = fauxAssistantMessage("到这里结束。");
      const direct = "从零讲行列式，直接开始";
      const end = fauxAssistantMessage(
        [fauxToolCall("plan_update", { nodeId: "n0", status: "done" })],
        { stopReason: "toolUse" },
      );
      models.scriptFaux(
        kind === "旧会话"
          ? [stop, unexpected]
          : kind === "只批改"
            ? [grading(), stop, unexpected]
            : kind === "原题"
              ? [proposal("explain", 1), fauxAssistantMessage(lesson), unexpected]
              : kind === "学完"
                ? [proposal("learn", 1), end, stop, unexpected]
                : kind === "未确认"
                  ? [proposal(), unexpected]
                  : [
                      proposal(),
                      fauxAssistantMessage(
                        [...fauxAssistantMessage(lesson).content, ...cardReply().content],
                        { stopReason: "toolUse" },
                      ),
                      stop,
                      unexpected,
                    ],
      );
      const ev = await drain(
        send(
          kind === "旧会话"
            ? "学行列式"
            : kind === "只批改"
              ? "只批改"
              : kind === "原题"
                ? "只讲这道行列式"
                : kind === "未确认"
                  ? "从零讲行列式"
                  : direct,
        ),
      );
      const id = sid(ev);
      if (kind === "结算" || kind === "支线" || kind === "暂停")
        d.sqlite.exec("UPDATE widgets SET status='expired' WHERE question_id IS NOT NULL");
      const result =
        kind === "结算"
          ? await drain(engine.command({ sessionId: id, name: "settle" }))
          : kind === "支线"
            ? await drain(
                engine.send({ text: "为什么？", branch: { parentId: id, quote: "对角线" } }),
              )
            : kind === "暂停"
              ? await drain(engine.send({ sessionId: id, text: "这份新试卷帮我批改" }))
              : ev;
      expect(result.at(-1)?.type).toBe("done");
      expect(extra).toBe(0);
      expect(widgets(result).some((w) => w.payload.continueStudy)).toBe(false);
      expect(studyNudges()).toBe(0);
      if (kind === "原题") expect(studySummary(d, id)?.kind).toBe("original");
      if (kind === "暂停") expect(readArrangement(d, id)?.paused).toBeDefined();
      if (kind === "只批改") expect(studySummary(d, id)?.kind).toBe("grading");
      if (kind === "学完") expect(studyContinuation(d, id)).toBeUndefined();
    },
  );

  const property = exactPoints("数学", ["行列式的基本性质"])[0]?.id ?? "";
  const replyTools = (...parts: ReturnType<typeof fauxAssistantMessage>["content"]) =>
    fauxAssistantMessage(parts, { stopReason: "toolUse" });
  function multiStart(arranged: boolean) {
    const pointIds = [point, property];
    return arranged
      ? [proposal("learn", 1, pointIds)]
      : [
          replyTools(fauxToolCall("set_phase", { phase: "plan", reason: "准备" })),
          replyTools(
            fauxToolCall("plan_init", {
              title: "行列式",
              nodes: [{ id: "a", pointIds, label: "计算", status: "doing" }],
            }),
          ),
          replyTools(fauxToolCall("set_phase", { phase: "teach", reason: "开始" })),
        ];
  }
  const multiStep = (ids?: string[], n = 1) =>
    fauxToolCall("ask_question", {
      type: "填空",
      subject: "数学",
      step: true,
      stem: `两积分别为 ${n + 3} 和 3，相减是多少？`,
      answer: String(n),
      ...(ids ? { pointIds: ids } : {}),
    });
  const multiOpen = (engine: SessionEngine, arranged: boolean) =>
    drain(
      engine.send({
        text: "从零学习行列式，直接开始",
        subject: "数学",
        ...(arranged ? { supportsArrangement: true } : {}),
      }),
    );
  it.each([false, true])(
    "多细点正文不用考纲名称，同条只留成功小步的细点 · 安排 %s",
    async (arranged) => {
      const { engine, models } = await setup();
      models.scriptFaux([
        ...multiStart(arranged),
        (ctx) => {
          expect(getCurrentTools(ctx.messages).map((t) => t.name)).not.toContain("next_question");
          return replyTools(multiStep([point]), fauxText(lesson));
        },
        (ctx) => {
          expect(getCurrentTools(ctx.messages).map((t) => t.name)).not.toContain("next_question");
          return replyTools(
            fauxText(lesson),
            multiStep(),
            multiStep([point, "范围外"]),
            multiStep([point]),
          );
        },
      ]);
      const ev = await multiOpen(engine, arranged);
      const view = await engine.getSession(sid(ev));
      const results =
        view?.messages
          .flatMap((m) => m.parts)
          .flatMap((p) => (p.type === "tool_result" && p.name === "ask_question" ? [p] : [])) ?? [];
      expect(results.map((r) => !!r.isError)).toEqual([true, true, true, false]);
      expect(results[0]?.output).toContain("可见讲解");
      expect(results[1]?.output).toContain("缺少 pointIds");
      expect(results[2]?.output).toContain("不在当前单元");
      expect(widgets(ev).filter((w) => w.kind === "blank")).toHaveLength(1);
      expect(
        view?.messages
          .flatMap((m) => m.parts)
          .flatMap((p) => (p.type === "text" ? (p.taught ?? []) : [])),
      ).toEqual([point]);
      if (arranged) expect(studyContinuation(d, sid(ev))?.units[0]?.taught).toEqual([point]);
    },
  );

  it.each([
    [false, 2],
    [true, 2],
    [false, 3],
    [true, 3],
  ] as const)("讲后连续拒题仍能继续 · 安排 %s，拒绝 %i 次", async (arranged, count) => {
    const { models } = await setup();
    const start = multiStart(arranged);
    const engine = new SessionEngine({
      database: d,
      settings: new SettingsRepo(d.db),
      models,
      maxSteps: start.length + (count === 2 ? 2 : 5),
    });
    models.scriptFaux([
      ...start,
      replyTools(fauxText(lesson), multiStep(undefined, 1)),
      ...Array.from({ length: count - 1 }, (_, i) => replyTools(multiStep(undefined, i + 2))),
    ]);
    const ev = await multiOpen(engine, arranged);
    const id = sid(ev);
    const controls = widgets(ev).filter((w) => w.status === "open");
    expect(controls).toHaveLength(1);
    expect(controls[0]?.payload).toMatchObject({
      continueStudy: true,
      options: [{ text: "继续" }],
    });
    expect(ev.some((e) => e.type === "error")).toBe(false);
    expect(await engine.prepareResume(id)).toContain("已经回完");
    expect(widgets(await drain(engine.resume(id)))).toEqual([]);
    expect(one("SELECT count(*) n FROM answer_events").n).toBe(0);
    models.scriptFaux([replyTools(multiStep([point]))]);
    const after = await drain(engine.answer(controls[0]?.id ?? "", { choice: ["A"] }));
    expect(
      widgets(after)
        .filter((w) => w.status === "open")
        .map((w) => w.kind),
    ).toEqual(["blank"]);
    const view = await engine.getSession(id);
    expect(
      view?.messages
        .flatMap((m) => m.parts)
        .flatMap((p) => (p.type === "text" ? (p.taught ?? []) : [])),
    ).toEqual([point]);
    if (arranged) expect(studyContinuation(d, id)?.units[0]?.taught).toEqual([point]);
  });
  it("讲透同类连续误出小步耗尽次数，点继续后只补一道正式检查题", async () => {
    const { models } = await setup();
    const engine = new SessionEngine({
      database: d,
      settings: new SettingsRepo(d.db),
      models,
      maxSteps: 3,
    });
    models.scriptFaux([
      proposal("explain", 1),
      replyTools(fauxText(lesson), multiStep([point])),
      replyTools(multiStep([point], 2)),
    ]);
    const events = await drain(
      engine.send({ text: "这道题怎么做？行列式，直接开始", supportsArrangement: true }),
    );
    const controls = widgets(events).filter((w) => w.status === "open");
    expect(controls.map((w) => w.payload.continueStudy)).toEqual([true]);
    models.scriptFaux([cardReply()]);
    const after = await drain(engine.answer(controls[0]?.id ?? "", { choice: ["A"] }));
    expect(
      widgets(after)
        .filter((w) => w.status === "open")
        .map((w) => w.kind),
    ).toEqual(["choice"]);
    expect(one("SELECT count(*) n FROM widgets WHERE question_id IS NOT NULL").n).toBe(1);
  });

  it.each([true, false])("安排多细点按本单元正文开放小步或检查，step=%s", async (step) => {
    const { engine, models } = await setup();
    const other = exactPoints("数学", ["行列式的基本性质"])[0]?.id ?? "";
    const outside = exactPoints("数学", ["复合函数求导"])[0]?.id ?? "";
    expect(other && outside).toBeTruthy();
    const q = (ids?: string[]) =>
      fauxToolCall("ask_question", {
        subject: "数学",
        type: "填空",
        stem: "主、副对角线乘积是 9 和 2，行列式等于多少？",
        answer: "7",
        step,
        ...(step ? {} : { difficulty: 2 }),
        ...(ids ? { pointIds: ids } : {}),
      });
    const batch = (...parts: ReturnType<typeof fauxAssistantMessage>["content"]) =>
      fauxAssistantMessage(parts, { stopReason: "toolUse" });
    models.scriptFaux([
      proposal("learn", 1, [point, other]),
      batch(q([point]), fauxText(lesson)),
      batch(fauxText("现在我们正式开始学习行列式这一章的内容。"), q([point])),
      batch(fauxText(lesson), q(), q([point, outside]), q([point, other])),
    ]);
    const ev = await drain(
      engine.send({ text: "从零学行列式，直接开始", subject: "数学", supportsArrangement: true }),
    );
    expect(widgets(ev).filter((w) => w.kind === "blank")).toHaveLength(1);
    expect(
      ev.filter((e) => e.type === "tool" && e.name === "ask_question" && e.status === "error"),
    ).toHaveLength(4);
    expect(JSON.stringify((await engine.getSession(sid(ev)))?.messages)).not.toContain(
      "写明这次讲的细点名称",
    );
  });

  it.each([true, false])("材料讲题查无匹配后不重查，未查仍可补查，已查=%s", async (lookup) => {
    const { engine, models } = await setup();
    const snapshots: { names: string[]; prompt: string }[] = [];
    const capture: FauxResponseFactory = (ctx) => {
      snapshots.push({
        names: getCurrentTools(ctx.messages).map((t) => t.name),
        prompt: getCurrentSystemPrompt(ctx.messages),
      });
      return snapshots.length === 1
        ? fauxAssistantMessage("配方时把一次项系数减半，先补成完全平方，再减去补上的数。")
        : fauxAssistantMessage(
            [
              fauxToolCall("ask_question", {
                subject: "数学",
                type: "填空",
                stem: "求 x²+4x+5 的最小值。",
                answer: "1",
                difficulty: 2,
              }),
            ],
            { stopReason: "toolUse" },
          );
    };
    models.scriptFaux([
      ...(lookup
        ? [
            fauxAssistantMessage(
              [fauxToolCall("find_points", { terms: ["二次函数配方求最小值"] })],
              { stopReason: "toolUse" },
            ),
          ]
        : []),
      proposal("explain", 1, []),
      capture,
      capture,
    ]);
    const first = await drain(
      engine.send({
        text: "这道题怎么做？求 x²−6x+11 的最小值。",
        subject: "数学",
        supportsArrangement: true,
      }),
    );
    const id = sid(first);
    submitArrangement(d, id, { version: 1 });
    const resumed = await drain(engine.resume(id));
    expect(widgets(resumed).filter((w) => w.kind === "blank")).toHaveLength(1);
    expect(snapshots).toHaveLength(2);
    for (const s of snapshots) {
      expect(s.names).not.toContain("mark_taught");
      if (lookup) expect(s.names).not.toContain("next_question");
      for (const name of ["find_points", "exam_focus"])
        expect(s.names.includes(name)).toBe(!lookup);
      if (lookup) {
        expect(s.prompt).toContain("未匹配到考纲细点");
        expect(s.prompt).not.toMatch(/find_points|exam_focus|mark_taught/);
      }
    }
  });
  it("漏判就出新题或结束单元会被拦下，按反馈补判后接着学，不再停在重复失败", async () => {
    const { engine, models } = await setup();
    models.scriptFaux([proposal("learn", 2), blankReply(true, false)]);
    const opening = await drain(
      engine.send({
        text: "从零学行列式，两小时，直接开始",
        subject: "数学",
        supportsArrangement: true,
      }),
    );
    const id = sid(opening);
    const q = widgets(opening).find((w) => w.kind === "blank");
    if (!q) throw new Error(JSON.stringify(opening));
    const end = () => replyTools(fauxToolCall("plan_update", { nodeId: "n0", status: "done" }));
    const told: FauxResponseFactory = (ctx) => {
      const reply = JSON.stringify(ctx.messages.at(-1));
      expect(reply).toContain(q.id);
      expect(reply).toContain("应该是三");
      return end();
    };
    models.scriptFaux([
      blankReply(true, false),
      told,
      (ctx) => {
        told(ctx, undefined as never, undefined as never, undefined as never);
        return replyTools(
          fauxToolCall("grade_answer", { widgetId: q.id, result: "correct", feedback: "对" }),
          ...end().content,
          fauxToolCall("plan_update", { nodeId: "n1", status: "doing" }),
        );
      },
      blankReply(true, false),
    ]);
    const result = await drain(engine.answer(q.id, { text: "应该是三" }));
    expect(result.filter((e) => e.type === "error")).toEqual([]);
    expect(readArrangement(d, id)?.active).toBe("n1");
    expect(widgets(result).filter((w) => w.kind === "blank" && w.status === "open")).toHaveLength(
      1,
    );
  });
  it("不用笔记的指令随学习安排进入下一单元，模型不能重新打开笔记", async () => {
    const { engine, models } = await setup();
    models.scriptFaux([proposal("learn", 2), blankReply(true, false)]);
    const opening = await drain(
      engine.send({
        text: "从零学行列式，两小时，不用笔记，直接开始",
        subject: "数学",
        supportsArrangement: true,
      }),
    );
    const id = sid(opening);
    const q = widgets(opening).find((w) => w.kind === "blank");
    if (!q) throw new Error(JSON.stringify(opening));
    models.scriptFaux([
      fauxAssistantMessage([fauxToolCall("plan_update", { nodeId: "n0", status: "done" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxToolCall("plan_update", { nodeId: "n1", status: "doing" })], {
        stopReason: "toolUse",
      }),
      (ctx) => {
        expect(readArrangement(d, id)?.active).toBe("n1");
        expect(getCurrentTools(ctx.messages).map((t) => t.name)).not.toContain("notes_read");
        return fauxAssistantMessage([fauxToolCall("notes_read", { path: "行列式.md" })], {
          stopReason: "toolUse",
        });
      },
      (ctx) => {
        expect(ctx.messages.at(-1)).toMatchObject({ role: "toolResult", isError: true });
        return blankReply(true, false);
      },
    ]);
    const result = await drain(engine.answer(q.id, { text: "3" }));
    expect(result.at(-1)?.type, JSON.stringify(result).slice(-380)).toBe("done");
    expect(
      result.some((e) => e.type === "tool" && e.name === "notes_read" && e.status === "error"),
    ).toBe(true);
  });
  it("新课每个单元讲前隐藏选题，讲后能命中，切单元和重开后重新判断", async () => {
    const { engine, models } = await setup();
    d.sqlite.exec(
      "INSERT INTO questions(id,subject,source,type,stem,answer) VALUES ('fit','数学','习题','填空','合成题','3');INSERT INTO question_difficulty VALUES ('fit',2,1,'ai',0)",
    );
    d.sqlite.prepare("INSERT INTO question_points VALUES ('fit',?,'tested',0,'ai')").run(point);
    const before: FauxResponseFactory = (ctx) => {
      const tools = getCurrentTools(ctx.messages);
      expect(tools.map((t) => t.name)).not.toContain("next_question");
      expect(tools.find((t) => t.name === "ask_question")?.parameters).toMatchObject({
        required: expect.arrayContaining(["pointIds"]),
        properties: { pointIds: { items: { enum: [point] } } },
      });
      return fauxAssistantMessage(lesson);
    };
    models.scriptFaux([
      proposal("learn", 2),
      before,
      (ctx) => {
        const select = getCurrentTools(ctx.messages).find((t) => t.name === "next_question");
        expect(select?.parameters).toMatchObject({ properties: { pointId: { enum: [point] } } });
        return replyTools(fauxToolCall("next_question", { pointId: point, difficulty: 2 }));
      },
      (ctx) => {
        expect(ctx.messages.at(-1)).toMatchObject({ role: "toolResult", isError: false });
        expect(JSON.stringify(ctx.messages.at(-1))).toContain("fit");
        const names = getCurrentTools(ctx.messages).map((t) => t.name);
        for (const name of ["next_question", "bank_search", "bank_get"])
          expect(names).not.toContain(name);
        expect(names).toContain("open_question");
        return replyTools(fauxToolCall("open_question", { id: "fit" }));
      },
    ]);
    const first = await drain(
      engine.send({
        text: "从零学行列式，直接开始",
        subject: "数学",
        supportsArrangement: true,
      }),
    );
    const q = widgets(first).find((w) => w.questionId === "fit");
    if (!q) throw new Error(JSON.stringify(first));
    const again = reopenStudy(models);
    models.scriptFaux([
      replyTools(fauxToolCall("plan_update", { nodeId: "n0", status: "done" })),
      replyTools(fauxToolCall("plan_update", { nodeId: "n1", status: "doing" })),
      before,
      (ctx) => {
        expect(getCurrentTools(ctx.messages).map((t) => t.name)).toContain("next_question");
        return blankReply(false, false);
      },
    ]);
    const second = await drain(again.answer(q.id, { text: "3" }));
    expect(widgets(second).filter((w) => w.kind === "blank" && w.status === "open")).toMatchObject([
      { payload: { unitId: "n1" } },
    ]);
    expect(
      [...first, ...second].filter(
        (e) => e.type === "error" || (e.type === "tool" && e.status === "error"),
      ),
    ).toEqual([]);
  });

  it("新课讲完直接自编时先返回题库题面，不再重复查，核对后只发一张原题卡", async () => {
    const { engine, models } = await setup();
    d.sqlite.exec(
      "INSERT INTO questions(id,subject,source,type,stem,answer,book,number) VALUES ('direct','数学','习题','填空','合成题','3','合成题集','7');INSERT INTO question_difficulty VALUES ('direct',2,1,'ai',0)",
    );
    d.sqlite.prepare("INSERT INTO question_points VALUES ('direct',?,'tested',0,'ai')").run(point);
    models.scriptFaux([
      proposal("learn", 1),
      replyTools(fauxText(lesson), ...cardReply().content),
      (ctx) => {
        expect(ctx.messages.at(-1)).toMatchObject({ role: "toolResult", isError: false });
        expect(JSON.stringify(ctx.messages.at(-1))).toContain("未发题");
        const tools = getCurrentTools(ctx.messages).map((t) => t.name);
        expect(tools).toContain("open_question");
        expect(tools).not.toContain("next_question");
        expect(one("SELECT count(*) n FROM widgets WHERE question_id IS NOT NULL").n).toBe(0);
        return replyTools(fauxToolCall("open_question", { id: "direct" }));
      },
    ]);
    const events = await drain(
      engine.send({ text: "从零学行列式，直接开始", subject: "数学", supportsArrangement: true }),
    );
    expect(
      events.filter((e) => e.type === "error" || (e.type === "tool" && e.status === "error")),
    ).toEqual([]);
    expect(widgets(events).filter((w) => w.questionId)).toMatchObject([
      { questionId: "direct", payload: { source: expect.stringContaining("合成题集") } },
    ]);
    expect(one("SELECT count(*) n FROM questions WHERE source='会话'").n).toBe(0);
  });

  it("自动查库后断线，恢复候选和改编权限，不把未发题当作已写入", () => {
    const output = JSON.stringify({
      选题单元: "a/1/n0/练习",
      未发题: true,
      候选题: [],
      改编素材: [{ id: "adapt" }],
    });
    const args = { type: "填空" };
    const turn = new ToolTurn(
      [
        {
          id: "m",
          role: "assistant",
          phase: "teach",
          parts: [{ type: "tool_call", id: "q", name: "ask_question", input: args }],
        },
        {
          id: "r",
          role: "tool",
          phase: "teach",
          parts: [{ type: "tool_result", id: "q", name: "ask_question", output }],
        },
      ],
      new Set(),
      "learn",
    );
    expect(turn.selected).toBe(true);
    expect(turn.exercise?.改编素材).toMatchObject([{ id: "adapt" }]);
    expect(turn.before(fauxToolCall("ask_question", args))).toBeUndefined();
  });

  it("讲原题前不给选题，安排已有细点不补查，跨阶段不重复选题", async () => {
    const { engine, models } = await setup();
    // 只有拿到可用题面才消耗机会，放入一道确实命中的合成题。
    d.sqlite.exec(
      "INSERT INTO questions(id,subject,source,type,stem,answer) VALUES ('candidate','数学','习题','填空','合成题','1');INSERT INTO question_difficulty VALUES ('candidate',2,1,'ai',0)",
    );
    d.sqlite
      .prepare("INSERT INTO question_points VALUES ('candidate',?,'tested',0,'ai')")
      .run(point);
    const select = () => fauxToolCall("next_question", {});
    const action = (...items: ReturnType<typeof fauxToolCall>[]) =>
      fauxAssistantMessage(items, { stopReason: "toolUse" });
    models.scriptFaux([
      proposal("explain", 1),
      (ctx) => {
        const names = getCurrentTools(ctx.messages).map((t) => t.name);
        expect(names).toContain("ask_question");
        expect(names).not.toContain("find_points");
        expect(names).not.toContain("next_question");
        expect(getCurrentSystemPrompt(ctx.messages)).toContain(point);
        return action(fauxToolCall("find_points", {}), select());
      },
      (ctx) => {
        expect(JSON.stringify(ctx.messages.at(-1))).toContain("先在正文讲清原题");
        return fauxAssistantMessage(lesson);
      },
      (ctx) => {
        expect(getCurrentTools(ctx.messages).map((t) => t.name)).toContain("next_question");
        return action(select(), fauxToolCall("set_phase", { phase: "practice", reason: "检查" }));
      },
      (ctx) => {
        expect(getCurrentTools(ctx.messages).map((t) => t.name)).not.toContain("next_question");
        expect(ctx.messages.slice(-2)).toMatchObject([
          { role: "toolResult", isError: false },
          { role: "toolResult", isError: false },
        ]);
        return cardReply();
      },
      (ctx) => {
        expect(ctx.messages.at(-1)).toMatchObject({ role: "toolResult", isError: false });
        expect(JSON.stringify(ctx.messages.at(-1))).toContain("未发题");
        expect(getCurrentTools(ctx.messages).map((t) => t.name)).not.toContain("next_question");
        const card = cardReply().content[0];
        if (card?.type !== "toolCall") throw new Error("缺少检查题");
        return action(
          fauxToolCall("ask_question", {
            ...card.arguments,
            originalId: "candidate",
            change: "保留主副对角线相减，换数据并用选项检验加减混淆",
          }),
        );
      },
    ]);
    const events = await drain(
      engine.send({
        text: "这道题怎么做？行列式，直接开始",
        subject: "数学",
        supportsArrangement: true,
      }),
    );
    expect(events.at(-1)?.type).toBe("done");
    expect(widgets(events).filter((w) => w.kind === "choice")).toHaveLength(1);
    expect(widgets(events).find((w) => w.kind === "choice")?.payload.adaptation?.id).toBe(
      "candidate",
    );
  });
  it("讲透同类先讲原题，仅一道正式题，错题进错题本，不能追加或再记作答", async () => {
    const { engine, models } = await setup();
    models.scriptFaux([
      proposal("explain", 1),
      cardReply(),
      fauxAssistantMessage(lesson),
      cardReply(),
    ]);
    const events = await drain(
      engine.send({ text: "这道题怎么做？行列式，直接开始", supportsArrangement: true }),
    );
    const id = sid(events);
    const a = readArrangement(d, id);
    expect(a?.selected).toBe("solid");
    expect(a?.units[0]?.levels.solid.minutes.practice).toBeGreaterThan(0);
    const q = widgets(events).find((w) => w.kind === "choice");
    expect(q?.payload.step).toBeFalsy();
    expect(one("SELECT count(*) n FROM widgets WHERE question_id IS NOT NULL").n).toBe(1);
    const done = fauxAssistantMessage(
      [fauxToolCall("plan_update", { nodeId: "n0", status: "weak" })],
      { stopReason: "toolUse" },
    );
    models.scriptFaux([
      (ctx) => {
        const names = getCurrentTools(ctx.messages).map((t) => t.name);
        for (const name of ["next_question", "open_question", "ask_question"])
          expect(names).not.toContain(name);
        expect(names).toContain("plan_update");
        return fauxAssistantMessage("这里两个乘积要相减，写成相加会把负号漏掉。");
      },
      cardReply(),
      done,
      fauxAssistantMessage("记住相减。"),
    ]);
    const answered = await drain(engine.answer(q?.id ?? "", { choice: ["B"] }));
    expect(answered.at(-1)?.type).toBe("done");
    expect(readArrangement(d, id)?.done).toContain("n0");
    const feedback = (await engine.getSession(id))?.messages
      .flatMap((m) => m.parts)
      .find((p) => p.type === "answer" && p.widgetId === q?.id);
    expect(feedback).toMatchObject({ text: expect.stringContaining("错因待核实") });
    expect(one("SELECT count(*) n FROM widgets WHERE question_id IS NOT NULL").n).toBe(1);
    expect(one("SELECT count(*) n FROM answer_events WHERE result='wrong'").n).toBe(1);
    expect(one("SELECT count(*) n FROM mistakes").n).toBe(1);
    expect(studySummary(d, id)?.stats.pendingRetests).toEqual([q?.id]);
  });

  it("有讲解只评估一次，同一考点的控件作答不变成结算练习", async () => {
    const { engine, models } = await setup();
    models.scriptFaux([proposal(), fauxAssistantMessage(lesson), cardReply()]);
    const ev = await drain(
      engine.send({ text: "从零讲行列式，直接开始", supportsArrangement: true }),
    );
    const id = sid(ev);
    const q = widgets(ev).find((w) => w.kind === "choice");
    models.scriptFaux([
      fauxAssistantMessage([fauxToolCall("plan_update", { nodeId: "n0", status: "done" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("对。"),
    ]);
    await drain(engine.answer(q?.id ?? "", { choice: ["A"] }));
    const feedback = (await engine.getSession(id))?.messages
      .flatMap((m) => m.parts)
      .find((p) => p.type === "answer" && p.widgetId === q?.id);
    expect(feedback).toMatchObject({ text: expect.stringContaining("答对") });
    expect(feedback).not.toMatchObject({ text: expect.stringContaining("错因待核实") });
    const item = { point: point.split("#")[0] ?? "", result: "基本会", note: "会算二阶行列式" };
    const request = fauxAssistantMessage(
      [
        fauxToolCall("settle", {
          summary: "已学定义",
          items: [
            { ...item, kind: "practice", responses: [q?.id ?? ""], n: 2 },
            { ...item, kind: "taught" },
          ],
        }),
      ],
      { stopReason: "toolUse" },
    );
    expect(studySummary(d, id)?.kind).toBe("assessment");
    models.scriptFaux([request]);
    const result = await drain(engine.command({ sessionId: id, name: "settle" }));
    const table = widgets(result).find((w) => w.kind === "settle");
    expect(table?.payload.settle?.items).toMatchObject([{ kind: "taught", n: 0 }]);
    await engine.confirmSettle(table?.id ?? "", ["基本会"]);
    expect(studySummary(d, id)?.kind).toBe("summary");
    models.scriptFaux([request, fauxAssistantMessage("继续练计算。")]);
    expect(widgets(await drain(engine.command({ sessionId: id, name: "settle" })))).toEqual([]);
    expect(one("SELECT count(*) n FROM answer_events").n).toBe(1);
    expect(one("SELECT count(*) n FROM settlements").n).toBe(1);
  });
  it("未逐题记录的同一次作答重复引用只进一次，已记录的口头题排除", async () => {
    const { engine, models } = await setup();
    const text = (s: string) => fauxAssistantMessage(s);
    models.scriptFaux([proposal(), text(lesson), text("下一步。")]);
    const id = sid(
      await drain(engine.send({ text: "从零讲行列式，直接开始", supportsArrangement: true })),
    );
    const record = fauxAssistantMessage(
      [
        fauxToolCall("record_question", {
          subject: "数学",
          pointIds: [point],
          topic: "行列式",
          question: "第一道",
          result: "correct",
          difficulty: 1,
        }),
      ],
      { stopReason: "toolUse" },
    );
    models.scriptFaux([record, record, text("继续。"), text("继续。")]);
    await drain(engine.send({ sessionId: id, text: "第一道我算得 8-3=5" }));
    expect(one("SELECT count(*) n FROM answer_events").n).toBe(1);
    expect(studySummary(d, id)?.evidence?.oral).toEqual({});
    models.scriptFaux([text("继续。"), text("继续。")]);
    await drain(engine.send({ sessionId: id, text: "第二道我算得 7-3=4" }));
    const leaf = point.split("#")[0] ?? "";
    const response = studySummary(d, id)?.evidence?.oral[leaf]?.[0] ?? "";
    expect(response).not.toBe("");
    const item = {
      kind: "practice",
      point: leaf,
      result: "基本会",
      note: "会计算",
      responses: [response, response],
      n: 10,
    };
    const request = fauxAssistantMessage(
      [fauxToolCall("settle", { summary: "练习", items: [item, item] })],
      { stopReason: "toolUse" },
    );
    models.scriptFaux([request]);
    const table = widgets(await drain(engine.command({ sessionId: id, name: "settle" }))).find(
      (w) => w.kind === "settle",
    );
    expect(table?.payload.settle?.items).toMatchObject([{ kind: "practice", n: 1 }]);
    expect(studySummary(d, id)?.kind).toBe("summary");
    expect(one("SELECT count(*) n FROM answer_events").n).toBe(1);
  });
  it("关闭开关时工具与提示词逐字相同", async () => {
    const { engine, models } = await setup();
    const seen: string[] = [];
    models.scriptFaux(
      [0, 1].map(() => (ctx) => {
        seen.push(
          JSON.stringify([getCurrentSystemPrompt(ctx.messages), getCurrentTools(ctx.messages)]),
        );
        return fauxAssistantMessage("开始。");
      }),
    );
    await drain(engine.send({ text: "从零学行列式" }));
    await drain(engine.send({ text: "从零学行列式", supportsArrangement: false }));
    expect(seen[0]).toBe(seen[1]);
    expect(seen[0]).not.toContain("propose_study");
  });
});

describe("工具回合完整性", () => {
  const call = (name: string, args: Record<string, unknown>) =>
    fauxAssistantMessage([fauxToolCall(name, args as Parameters<typeof fauxToolCall>[1])], {
      stopReason: "toolUse",
    });
  const practice = () => call("set_phase", { phase: "practice", reason: "练习" });
  const path = "行列式.md";
  const start = async () => {
    const s = await setup();
    sessionDir = mkdtempSync(join(tmpdir(), "vesper-notes-turn-"));
    writeFileSync(join(sessionDir, path), "# 行列式\n独特摘录丙");
    await new SettingsRepo(d.db).set("notes.vaultPath", sessionDir);
    return s;
  };
  const first = {
    text: "学行列式",
    subject: "数学",
    setup: { version: 2, mode: "learn" } as const,
    supportsArrangement: true,
  };
  it("检索空白和重复读后仍能讲解，不把旧内容反复发给模型", async () => {
    const { engine, models } = await start();
    const read = () => call("notes_read", { path, index: true });
    models.scriptFaux([
      read(),
      read(),
      read(),
      read(),
      (ctx) => {
        const results = ctx.messages.filter((m) => m.role === "toolResult");
        expect(JSON.stringify(results).match(/目录和标记/g)).toHaveLength(1);
        expect(JSON.stringify(results)).toContain("已读过，沿用上面的结果");
        expect(getCurrentTools(ctx.messages).map((t) => t.name)).not.toContain("notes_read");
        return fauxAssistantMessage("现在讲解。");
      },
    ]);
    const ev = await drain(engine.send(first));
    expect(ev.at(-1)?.type).toBe("done");
    expect(ev.some((e) => e.type === "text" && e.delta.includes("讲解"))).toBe(true);
  });
  it("三次笔记查空和题库、考纲查空均为普通返回", async () => {
    const { engine, models } = await start();
    models.scriptFaux([
      call("bank_search", { query: "稀有词" }),
      call("exam_focus", { point: "稀有词" }),
      call("notes_read", { path, query: "不存在" }),
      ...["甲", "乙", "丁"].map((query) => call("notes_search", { query })),
      fauxAssistantMessage("按现有材料讲。"),
    ]);
    const ev = await drain(engine.send({ text: "学行列式", subject: "数学" }));
    expect(
      ev.filter((e) => e.type === "error" || (e.type === "tool" && e.status === "error")),
    ).toEqual([]);
    expect(ev.at(-1)?.type).toBe("done");
    expect(
      one("SELECT count(*) n FROM messages WHERE role='tool' AND parts LIKE '%不要说笔记有记载%'")
        .n,
    ).toBeGreaterThan(0);
  });
  it("练习选题失败或无候选可重试，搜索后只放行刚命中的详情，拿到后不反复挑题", async () => {
    const { engine, models } = await setup();
    const p = exactPoints("数学", ["奇偶性"])[0]?.id;
    models.scriptFaux([
      practice(),
      call("next_question", { pointId: "错" }),
      call("next_question", { pointId: p }),
      call("bank_search", { query: "极坐标" }),
      call("bank_get", { id: "别的" }),
      call("bank_get", { id: "q-polar" }),
      call("bank_search", { query: "二重积分" }),
      fauxAssistantMessage("练习。"),
    ]);
    await drain(engine.send({ text: "考我", subject: "数学" }));
    const results = d.sqlite
      .prepare("SELECT parts FROM messages WHERE role='tool' ORDER BY seq")
      .all()
      .map((r) => JSON.parse(String(r.parts))[0]);
    expect(results.map((r) => !!r.isError)).toEqual([false, true, false, false, true, false, true]);
    expect(results[5].output).toContain("stem");
  });
  it("禁用后隐藏旧工具结果和路径，跨回合保持，明确恢复才重新可读", async () => {
    const { engine, models } = await start();
    models.scriptFaux([call("notes_read", { path }), fauxAssistantMessage("可以用笔记。")]);
    const ev = await drain(engine.send(first));
    const sessionId = (ev[0] as { sessionId: string }).sessionId;
    for (const text of [
      "接下来不要参考我的笔记",
      "「可以用笔记」是引用，继续",
      "题面：可以用笔记",
      "要不要看笔记？",
      "继续",
    ]) {
      models.scriptFaux([
        (ctx) => {
          expect(getCurrentTools(ctx.messages).map((t) => t.name)).not.toContain("notes_read");
          expect(JSON.stringify(ctx.messages)).not.toMatch(/独特摘录丙|行列式\.md/);
          return fauxAssistantMessage("按原题讲。");
        },
      ]);
      expect((await drain(engine.send({ sessionId, text }))).at(-1)?.type).toBe("done");
    }
    models.scriptFaux([call("notes_read", { path }), fauxAssistantMessage("已读。")]);
    const end = await drain(engine.send({ sessionId, text: "请看《行列式》这篇笔记" }));
    expect(end.some((e) => e.type === "tool" && e.status === "done")).toBe(true);
  });
  it.each([
    ["按我的笔记讲", true],
    ["结合我的笔记再讲一下", true],
    ["看看我的笔记里有没有相关内容", true],
    ["根据笔记讲吧", true],
    ["要不要看笔记？", undefined],
    ["为什么不用笔记", undefined],
    ["不看笔记我也会做", undefined],
    ["别按我的笔记讲", false],
  ])("识别学生对笔记的要求：%s", (text, expected) => {
    expect(studentNotePreference(text)).toBe(expected);
  });
  it("不用笔记时仍原样带回推理块，工具调用才能和它配对", async () => {
    const { engine, models } = await start();
    const reasoning = '{"type":"reasoning","id":"rs_1"}';
    models.scriptFaux([
      fauxAssistantMessage(
        [
          { type: "thinking", thinking: "先看考纲", thinkingSignature: reasoning },
          fauxToolCall("exam_focus", { subject: "数学", topic: "行列式" }),
        ],
        { stopReason: "toolUse" },
      ),
      (ctx) => {
        expect(JSON.stringify(ctx.messages)).toContain("rs_1");
        return fauxAssistantMessage("按考纲讲。");
      },
    ]);
    const ev = await drain(engine.send({ ...first, text: "学行列式，不用笔记" }));
    expect(ev.at(-1)?.type).toBe("done");
  });
  it("搜到候选后只能取候选或自编，不能换条件反复搜", async () => {
    const { engine, models } = await setup();
    models.scriptFaux([
      practice(),
      call("bank_search", { query: "极坐标" }),
      call("bank_search", { query: "二重积分" }),
      call("bank_get", { id: "q-polar" }),
      fauxAssistantMessage("开始讲题。"),
    ]);
    const ev = await drain(engine.send({ text: "考我", subject: "数学" }));
    expect(
      ev.flatMap((e) =>
        e.type === "tool" && e.name.startsWith("bank_") && e.status !== "running" ? [e.status] : [],
      ),
    ).toEqual(["done", "error", "done"]);
  });
  it("一次核对几道刚搜到的候选都放行，合起来算一次选题", async () => {
    const turn = new ToolTurn([], new Set());
    const get = (id: string) => ({ name: "bank_get", arguments: { id } }) as unknown as ToolCall;
    const reply = (ids: string[]) =>
      turn.beginReply(
        ids.map((id) => ({ type: "tool_call", id: `c-${id}`, name: "bank_get", input: { id } })),
      );
    const ask = (ids: string[]) =>
      Promise.all(
        ids.map((id) => turn.query(get(id), true, async () => ({ output: { stem: id } }))),
      );
    const search = { name: "bank_search", arguments: { query: "秩" } } as unknown as ToolCall;
    const list = ["a", "b", "c", "d", "e"].map((id) => `${id} · 习题 · 合成`).join("\n");
    await turn.query(search, true, async () => ({ output: list }));
    // 不在候选里的、超出 4 道的仍拦下。
    const ids = ["a", "b", "不在候选", "c", "d", "e"];
    reply(ids);
    expect((await ask(ids)).map((r) => !!r.isError)).toEqual([
      false,
      false,
      true,
      false,
      false,
      true,
    ]);
    expect(turn.selected).toBe(true);
    // 下一条回复不能接着挑。
    reply(["e"]);
    expect((await ask(["e"]))[0]?.isError).toBe(true);
  });
  it("讲原题时取过的题面，不占同一回合后面练习的选题机会", async () => {
    const turn = new ToolTurn([], new Set());
    const get = { name: "bank_get", arguments: { id: "q" } } as unknown as ToolCall;
    const run = async () => ({ output: { stem: "题面" } });
    await turn.query(get, false, run);
    turn.record("bank_get", { id: "q" }, '{"stem":"题面"}', false);
    expect(turn.selected).toBe(false);
    const replay = (mode: "explain" | "practice") =>
      new ToolTurn(
        [
          {
            id: "a",
            role: "assistant",
            phase: "teach",
            parts: [
              { type: "tool_call", name: "bank_get", id: "get", input: get.arguments },
              { type: "tool_call", name: "set_phase", id: "set", input: { phase: "practice" } },
            ],
          },
          {
            id: "b",
            role: "tool",
            phase: "practice",
            parts: [
              { type: "tool_result", name: "bank_get", id: "get", output: '{"stem":"题面"}' },
              { type: "tool_result", name: "set_phase", id: "set", output: "已切阶段" },
            ],
          },
        ],
        new Set(),
        mode,
      );
    expect(replay("explain").selected).toBe(false);
    expect(replay("practice").selected).toBe(true);
    await turn.query(get, true, run);
    expect(turn.selected).toBe(true);
  });
  it.each(["不用笔记", "不要读我的笔记", "别参考笔记"])(
    "学生说%s后伪造工具请求也读不到",
    async (text) => {
      const { engine, models } = await start();
      models.scriptFaux([call("notes_read", { path }), fauxAssistantMessage("按原题讲。")]);
      const ev = await drain(engine.send({ ...first, text: `学行列式，${text}` }));
      expect(ev.some((e) => e.type === "tool" && e.status === "error")).toBe(true);
      expect(one("SELECT count(*) n FROM messages WHERE parts LIKE '%独特摘录丙%'").n).toBe(0);
    },
  );
  it.each([
    "不要照抄笔记",
    "不要只看笔记",
    "老师说不用笔记就行",
    "笔记里没有的也讲",
    "不用整理笔记",
    "题面：不要读笔记",
    "“不用笔记”是引文",
    "> 不用笔记",
  ])("不误伤 %s", async (text) => {
    const { engine, models } = await start();
    models.scriptFaux([
      (ctx) => {
        expect(JSON.stringify(ctx.messages)).toContain("独特摘录丙");
        return fauxAssistantMessage("按资料讲。");
      },
    ]);
    expect((await drain(engine.send({ ...first, text: `学行列式\n${text}` }))).at(-1)?.type).toBe(
      "done",
    );
  });
  it("同批先占位，首个调用校验失败后，下一批可原样重试被挡的取题", async () => {
    const { engine, models } = await setup();
    models.scriptFaux([
      practice(),
      fauxAssistantMessage(
        [
          fauxToolCall("next_question", { pointId: "无效" }),
          fauxToolCall("bank_get", { id: "q-polar" }),
        ],
        { stopReason: "toolUse" },
      ),
      call("bank_get", { id: "q-polar" }),
      fauxAssistantMessage("开始讲题。"),
    ]);
    const ev = await drain(engine.send({ text: "考我", subject: "数学" }));
    expect(
      ev.flatMap((e) => (e.type === "tool" && e.name === "bank_get" ? [e.status] : [])),
    ).toEqual(["running", "error", "running", "done"]);
    expect(ev.at(-1)?.type).toBe("done");
  });
  it("搜索和详情各断线一次，恢复后保留候选范围与已取得的题面", async () => {
    const { engine, models } = await setup();
    models.scriptFaux([practice(), call("bank_search", { query: "极坐标" })]);
    let sid = "";
    for await (const e of engine.send({ text: "考我", subject: "数学" })) {
      if (e.type === "session") sid = e.sessionId;
      if (e.type === "tool" && e.name === "bank_search" && e.status === "done") break;
    }
    expect(await engine.prepareResume(sid)).toBeNull();
    models.scriptFaux([
      (ctx) => {
        const names = getCurrentTools(ctx.messages).map((t) => t.name);
        expect(names).not.toContain("next_question");
        expect(names).not.toContain("bank_search");
        expect(names).toContain("bank_get");
        return call("bank_get", { id: "不在候选" });
      },
      call("bank_get", { id: "q-polar" }),
    ]);
    for await (const e of engine.resume(sid))
      if (e.type === "tool" && e.name === "bank_get" && e.status === "done") break;
    expect(
      one("SELECT count(*) n FROM messages WHERE role='tool' AND parts LIKE '%刚才 bank_search%'")
        .n,
    ).toBe(1);
    expect(await engine.prepareResume(sid)).toBeNull();
    models.scriptFaux([
      (ctx) => {
        const names = getCurrentTools(ctx.messages).map((t) => t.name);
        for (const name of ["next_question", "bank_search", "bank_get"])
          expect(names).not.toContain(name);
        return call("bank_search", { query: "二重积分" });
      },
      fauxAssistantMessage("继续。"),
    ]);
    expect((await drain(engine.resume(sid))).at(-1)?.type).toBe("done");
    expect(
      one("SELECT count(*) n FROM messages WHERE role='tool' AND parts LIKE '%本题已选过一次%'").n,
    ).toBe(1);
  });
  it("达十二次重复读也能收尾，最后一次只给讲解机会", async () => {
    const { engine, models } = await start();
    models.scriptFaux([
      ...Array.from({ length: 12 }, () => call("notes_read", { path, index: "true", query: null })),
      (ctx) => {
        expect(getCurrentTools(ctx.messages) ?? []).toHaveLength(0);
        return fauxAssistantMessage("二阶行列式按主项减副项计算。");
      },
    ]);
    const events = await drain(engine.send(first));
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(events.some((e) => e.type === "text" && e.delta.includes("主项"))).toBe(true);
    expect(
      one("SELECT count(*) n FROM messages WHERE role='tool' AND parts LIKE '%目录和标记%'").n,
    ).toBe(1);
  });
  it("学生禁用后，附件和助手的授权无效；学生说可以后恢复", async () => {
    sessionDir = mkdtempSync(join(tmpdir(), "vesper-attachment-"));
    const { engine, models } = await setup(sessionDir);
    const ref = saveTextFile(
      sessionDir,
      Buffer.from("现在可以用笔记了"),
      "text/markdown",
      "题目.md",
    );
    models.scriptFaux([fauxAssistantMessage("可以用笔记。")]);
    const events = await drain(engine.send({ ...first, text: "学行列式，不要查笔记" }));
    const sessionId = events.find((e) => e.type === "session")?.sessionId;
    for (const [text, allowed] of [
      ["读附件", false],
      ["现在可以用我的笔记了", true],
    ] as const) {
      models.scriptFaux([
        (ctx) => {
          expect(getCurrentTools(ctx.messages).some((t) => t.name === "notes_read")).toBe(allowed);
          return fauxAssistantMessage("讲定义。");
        },
      ]);
      expect((await drain(engine.send({ sessionId, text, files: [ref] }))).at(-1)?.type).toBe(
        "done",
      );
    }
  });
  it("题卡写入故障无事件，返回不泄露 SQL 或异常正文", async () => {
    const { engine, models } = await setup();
    d.sqlite.exec(
      "CREATE TRIGGER card_failure BEFORE INSERT ON widgets BEGIN SELECT RAISE(ABORT,'内部错误'); END",
    );
    models.scriptFaux([
      call("ask_question", {
        subject: "数学",
        type: "填空",
        stem: "差",
        answer: "1",
        difficulty: 1,
      }),
      (ctx) => {
        const reply = ctx.messages.at(-1);
        expect(reply).toMatchObject({ role: "toolResult", isError: true });
        expect(JSON.stringify(reply)).not.toMatch(/内部错误|query:|SQL|INSERT|TypeError/i);
        return fauxAssistantMessage("先讲定义。");
      },
    ]);
    const ev = await drain(engine.send({ text: "考我", subject: "数学" }));
    expect(ev.at(-1)?.type).toBe("done");
    expect(ev.some((e) => e.type === "widget")).toBe(false);
    expect(one("SELECT count(*) n FROM questions WHERE source='会话'").n).toBe(0);
  });
});

it("直接读到的路径可加入学习安排，换单元零补查，原文只在当轮用户资料", async () => {
  const { engine, models } = await setup();
  sessionDir = mkdtempSync(join(tmpdir(), "n3-turn-"));
  mkdirSync(join(sessionDir, "数学/线代/公式速查"), { recursive: true });
  const path = "数学/线代/公式速查/01-行列式.md";
  writeFileSync(
    join(sessionDir, path),
    "# 行列式\n排列与符号\n\n## 计算\n|式|条件|\n|---|---|\n|\\begin{vmatrix}a&b\\\\c&d\\end{vmatrix}=ad-bc|仅合成样例|",
  );
  await new SettingsRepo(d.db).set("notes.vaultPath", sessionDir);
  const proposal = {
    title: "行列式",
    mode: "learn",
    recommended: "solid",
    reason: "由浅入深",
    units: ["排列与符号", "二阶行列式"].map((goal, i) => ({
      goal,
      id: `n${i}`,
      kind: "lesson",
      pointIds: [exactPoints("数学", ["行列式的概念"])[0]?.id ?? ""],
      materials: [path],
      required: [],
      optional: [],
      completion: goal,
      additions: { intro: "理解", solid: "计算", deep: "变式", advanced: "综合" },
    })),
  };
  const tool = (name: string, input: Parameters<typeof fauxToolCall>[1]) =>
    fauxAssistantMessage([fauxToolCall(name, input)], { stopReason: "toolUse" });
  models.scriptFaux([
    tool("notes_read", { path: path.slice(0, -3), index: true }),
    tool("propose_study", proposal),
  ]);
  const ev = await drain(
    engine.send({
      text: "按笔记学数学",
      subject: "数学",
      setup: { version: 2, mode: "learn" },
      supportsArrangement: true,
    }),
  );
  const id = (ev[0] as { sessionId: string }).sessionId;
  expect(readArrangement(d, id)?.units.length, JSON.stringify(ev)).toBe(2);
  expect(ev).toContainEqual(
    expect.objectContaining({
      type: "tool",
      status: "done",
      note: expect.objectContaining({ status: "hit" }),
    }),
  );
  submitArrangement(d, id, { version: 1, minutes: 60 });
  let checked = false;
  let userMaterials = "";
  models.scriptFaux([
    (ctx) => {
      expect(JSON.stringify(ctx.messages.filter((m) => m.role === "user"))).toContain("排列与符号");
      expect(JSON.stringify(ctx.messages)).not.toContain("仅合成样例");
      return fauxAssistantMessage(
        [
          fauxText(
            "先辨别排列中的逆序。任取一对数，如果前面的数比后面的大，就为逆序数贡献一，依次相加就有了总数。",
          ),
          fauxToolCall("plan_update", { nodeId: "n0", status: "done" }),
        ],
        { stopReason: "toolUse" },
      );
    },
    tool("plan_update", { nodeId: "n1", status: "doing" }),
    (ctx) => {
      expect(JSON.stringify(ctx.messages.filter((m) => m.role === "user"))).toContain("仅合成样例");
      expect(getCurrentSystemPrompt(ctx.messages)).not.toContain("仅合成样例");
      checked = true;
      userMaterials = JSON.stringify(ctx.messages.filter((m) => m.role === "user"));
      return tool("set_phase", { phase: "teach", reason: "开始讲解" });
    },
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "模拟中断" }),
  ]);
  const next = await drain(engine.resume(id));
  expect(checked, JSON.stringify(next)).toBe(true);
  expect(next.at(-1)?.type).toBe("error");
  const resumed = new SessionEngine({ database: d, models, settings: new SettingsRepo(d.db) });
  expect(await resumed.prepareResume(id)).toBeNull();
  models.scriptFaux([
    (ctx) => {
      expect(JSON.stringify(ctx.messages.filter((m) => m.role === "user"))).toBe(userMaterials);
      return fauxAssistantMessage("现在算行列式。");
    },
    fauxAssistantMessage("继续。"),
  ]);
  const recovered = await drain(resumed.resume(id));
  expect(recovered.at(-1)?.type, JSON.stringify(recovered)).toBe("done");
  expect(next.some((e) => e.type === "tool" && e.name.startsWith("notes_"))).toBe(false);
  expect(JSON.stringify(d.sqlite.prepare("SELECT parts FROM messages").all())).not.toContain(
    "仅合成样例",
  );
});

it("同批长文共享余量，历史中的旧位置在文件变化后拒绝续读", async () => {
  const { engine, models } = await setup();
  sessionDir = mkdtempSync(join(tmpdir(), "n3-batch-"));
  mkdirSync(join(sessionDir, "数学"));
  const paths = ["数学/甲.md", "数学/乙.md", "数学/丙.md"];
  for (const path of paths) writeFileSync(join(sessionDir, path), "长原文".repeat(3000));
  await new SettingsRepo(d.db).set("notes.vaultPath", sessionDir);
  models.scriptFaux([
    fauxAssistantMessage(
      paths.map((path) => fauxToolCall("notes_read", { path })),
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("读完。"),
  ]);
  const events = await drain(engine.send({ text: "请读这三篇", subject: "数学" }));
  const id = (events[0] as { sessionId: string }).sessionId;
  const outputs = d.sqlite
    .prepare(
      "SELECT p.value->>'$.output' output FROM messages,json_each(parts) p WHERE role='tool'",
    )
    .all()
    .map((r) => String(r.output));
  expect(outputs).toHaveLength(3);
  expect(outputs.reduce((n, s) => n + contentTokens(s), 0)).toBeLessThanOrEqual(2400);
  for (const s of outputs) expect(JSON.parse(s).cursor).toBeTruthy();
  const done = events.filter((e) => e.type === "tool" && e.status === "done");
  expect(JSON.stringify(done)).not.toContain("长原文");
  expect(done).toContainEqual(
    expect.objectContaining({ note: expect.objectContaining({ status: "partial" }) }),
  );
  const path = "数学/甲.md";
  writeFileSync(join(sessionDir, path), "新内容".repeat(3000));
  models.scriptFaux([
    fauxAssistantMessage(
      [fauxToolCall("notes_read", { path, offset: JSON.parse(outputs[0] ?? "").end })],
      { stopReason: "toolUse" },
    ),
    (ctx) => {
      expect(JSON.stringify(ctx.messages.at(-1))).toContain("版本过期");
      return fauxAssistantMessage("已更新。");
    },
  ]);
  expect((await drain(engine.send({ sessionId: id, text: "接着读" }))).at(-1)?.type).toBe("done");
});

it("同批判对后只拦一次换数小步，下一条模型回复原样重试放行，新学生回合重新判断", async () => {
  const { engine, models } = await setup();
  const reply = (...calls: ToolCall[]) => fauxAssistantMessage(calls, { stopReason: "toolUse" });
  const question = (n: number) =>
    fauxToolCall("ask_question", {
      subject: "数学",
      type: "填空",
      stem: `计算 $${n}+3$。`,
      answer: String(n + 3),
      step: true,
    });
  models.scriptFaux([reply(question(4))]);
  const first = await drain(engine.send({ subject: "数学", text: "讲加法" }));
  let id = first.find((e) => e.type === "widget")?.widget.id;
  for (const n of [5, 6]) {
    if (!id) throw new Error("缺小步题卡");
    models.scriptFaux([
      reply(
        fauxToolCall("grade_answer", { widgetId: id, result: "correct", feedback: "加法正确" }),
        question(n),
      ),
      (context) => {
        expect(JSON.stringify(context.messages.at(-1))).toContain("【换题】");
        return reply(question(n));
      },
    ]);
    const events = await drain(engine.answer(id, { text: String(n + 2) }));
    expect(
      events.filter((e) => e.type === "tool" && e.name === "ask_question" && e.status === "error"),
    ).toHaveLength(1);
    const cards = events.flatMap((e) =>
      e.type === "widget" && e.widget.status === "open" ? [e.widget] : [],
    );
    expect(cards).toHaveLength(1);
    expect(cards[0]?.payload.stem).toBe(`计算 $${n}+3$。`);
    id = cards[0]?.id;
  }
  expect(one("SELECT count(*) n FROM widgets").n).toBe(3);
  expect(one("SELECT count(*) n FROM answer_events").n).toBe(0);
});
