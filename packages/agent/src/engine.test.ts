/**
 * 会话引擎的端到端测试：用 pi-ai 的假模型按剧本回复（不联网、不花钱），走一遍
 * 测底出题 → 答错自动记录 → 补错因讲解 → 画计划图 → 自编填空题 → 模型判分 → 学生纠正。
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  getCurrentSystemPrompt,
  getCurrentTools,
} from "@earendil-works/pi-ai";
import {
  type Database,
  migrate,
  openDatabase,
  questions,
  ScoreRepo,
  SettingsRepo,
} from "@vesper/db";
import { MemorySecretStore, ModelService } from "@vesper/models";
import { afterEach, describe, expect, it } from "vitest";
import { SessionEngine } from "./engine.ts";
import { saveImage } from "./files.ts";
import { buildSystemPrompt } from "./prompt.ts";
import { PROMPTS } from "./prompts.gen.ts";
import { loadPlan } from "./tools.ts";
import type { SessionEvent, WidgetView } from "./types.ts";

let d: Database;
let open = false;
afterEach(() => {
  if (open) d.close();
  open = false;
});

async function setup(filesDir?: string) {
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

describe("学习会话引擎（假模型）", () => {
  it("测底出题 → 答错自动记录 → 计划图 → 填空判分 → 纠正", async () => {
    const { engine, models } = await setup();

    // ① 学生开口：模型进测底、搜题库（同一轮并行），再出题库原题（终止，等作答）
    models.scriptFaux([
      fauxAssistantMessage(
        [
          fauxText("先摸一下底。"),
          fauxToolCall("set_phase", { phase: "diagnose", reason: "先摸清会不会极坐标换元" }),
          fauxToolCall("bank_search", { query: "二重积分", subject: "数学" }),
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
      "tool",
      "tool",
      "tool",
      "tool",
      "phase",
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

  it("划词追问：开支线 → 支线里不能切阶段 → 结论并入主线 → 撤销", async () => {
    const { engine, models } = await setup();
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
    await engine.unmergeBranch(messageId);
    const main4 = await engine.getSession(mainId);
    expect(main4?.messages.some((m) => m.id === messageId)).toBe(false);
    expect(main4?.branches[0]?.mergedAt).toBeNull();
    await expect(engine.unmergeBranch(messageId)).rejects.toThrow("不是并入的支线结论");
    await expect(engine.mergeBranch(mainId)).rejects.toThrow("这不是支线");
  });
  it("讲题：发卷子照片 → 模型看图判卷出批改表 → 逐题记分 → 讲这道 → 纠正一行 → 解答题拍照作答", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vesper-review-"));
    try {
      const { engine, models } = await setup(dir);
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
            fauxText("判完了，错了第 2 题，第 12 题少了常数。从第 2 题讲起？"),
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

      // ② 点「讲这道」：这一行标成讲过，模型收到只讲这一道的请求；批改表不算「没作答的控件」
      models.scriptFaux([
        (context) => {
          const last = context.messages.at(-1);
          expect(JSON.stringify(last)).toContain("【讲题】请讲批改表里的第 2 题");
          expect(getCurrentSystemPrompt(context.messages)).not.toContain("控件学生没作答");
          return fauxAssistantMessage([fauxText("第 2 题：先看左右极限……")]);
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
      const ev4 = await drain(engine.answer(essay.id, { images: [photo] }));
      expect(ev4.at(-1)?.type).toBe("done");
      const graded = (ev4.filter((e) => e.type === "widget").at(-1) as { widget: WidgetView })
        .widget;
      expect(graded.state).toMatchObject({ result: "correct", images: [photo] });
      expect(
        one("SELECT photo_path FROM answer_events WHERE id = ?", graded.eventId as string)
          .photo_path,
      ).toBe(photo.path);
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
    const total = new ScoreRepo(d).engine().evaluate().total;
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
