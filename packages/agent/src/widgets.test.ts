/** 从 LearnHarness 导入的控件（插件的格式）读出来时换成现在的格式。样例的结构照真实导入的数据。 */

import { migrate, openDatabase } from "@vesper/db";
import { describe, expect, it } from "vitest";
import { logPaper, paperResult } from "./paper-review.ts";
import { sameAnswer } from "./tools.ts";
import {
  answerWidget,
  correctWidget,
  createWidget,
  fromLearnHarness,
  getWidget,
  gradeWidget,
} from "./widgets.ts";

const quiz = (output: unknown, details: Record<string, unknown> = {}) => ({
  output: typeof output === "string" ? output : JSON.stringify(output),
  details: { kind: "quiz", ...details },
});

describe("LearnHarness 导入的控件", () => {
  it("选择题：按插件当时显示的顺序排选项，作答和正确答案都对上", () => {
    const v = fromLearnHarness({
      kind: "choice",
      status: "expired",
      payload: {
        type: "check",
        question: "$\\int_0^{+\\infty}\\sin x\\,dx$ 的敛散性？",
        options: [
          { label: "发散", value: "div" },
          { label: "收敛于 1", value: "one" },
        ],
      },
      state: quiz(
        {
          kind: "quiz",
          answers: [{ index: 1, label: "收敛于 1" }],
          correct: false,
          confidence: 80,
        },
        {
          options: [
            { index: 1, label: "收敛于 1" },
            { index: 2, label: "发散" },
          ],
          correctIndices: [2],
        },
      ),
    });
    expect(v).toEqual({
      kind: "choice",
      payload: {
        stem: "$\\int_0^{+\\infty}\\sin x\\,dx$ 的敛散性？",
        options: [
          { key: "A", text: "收敛于 1" },
          { key: "B", text: "发散" },
        ],
      },
      state: { choice: ["A"], correct: ["B"], result: "wrong" },
      status: "answered",
    });
  });

  it("没有显示顺序时按原来的选项顺序，按文字对上作答；多选题", () => {
    const v = fromLearnHarness({
      kind: "choice",
      status: "expired",
      payload: {
        question: "哪两个收敛？",
        multiSelect: true,
        options: [{ label: "甲" }, { label: "乙" }, { label: "丙" }],
      },
      state: quiz({ kind: "quiz", answers: [{ label: "甲" }, { label: "丙" }], correct: true }),
    });
    expect(v?.kind).toBe("multi");
    expect(v?.state).toEqual({ choice: ["A", "C"], correct: ["A", "C"], result: "correct" });
  });

  it("点了「不会」、作答记录坏了：只显示题目，保持过期", () => {
    const dontKnow = fromLearnHarness({
      kind: "choice",
      status: "expired",
      payload: { question: "题", options: [{ label: "甲" }] },
      state: quiz({ kind: "quiz", dontKnow: true }),
    });
    expect(dontKnow).toMatchObject({ state: null, status: "expired", payload: { stem: "题" } });
    const broken = fromLearnHarness({
      kind: "confirm",
      status: "expired",
      payload: {},
      state: { output: 'Invalid arguments for tool "ask_user_question": …' },
    });
    expect(broken).toEqual({
      kind: "confirm",
      payload: { stem: "" },
      state: null,
      status: "expired",
    });
  });

  it("确认问题：选的那一项", () => {
    const v = fromLearnHarness({
      kind: "confirm",
      status: "expired",
      payload: { question: "想学到什么程度？", options: [{ label: "讲透原理", value: "p" }] },
      state: {
        output: JSON.stringify({ kind: "ask", answers: [{ index: 1, label: "讲透原理" }] }),
      },
    });
    expect(v).toEqual({
      kind: "confirm",
      payload: { stem: "想学到什么程度？", options: [{ key: "A", text: "讲透原理" }] },
      state: { choice: ["讲透原理"] },
      status: "answered",
    });
  });

  it("现在格式的控件原样不动", () => {
    expect(
      fromLearnHarness({ kind: "choice", status: "open", payload: { stem: "题" }, state: null }),
    ).toBeNull();
  });
});

describe("sameAnswer：批卷前查「答案一样却判错」", () => {
  it("写法不同的同一个结果", () => {
    expect(sameAnswer("8π", "8\\pi")).toBe(true);
    expect(sameAnswer("$\\frac{3\\pi}{8}$", "3π/8")).toBe(true);
    expect(sameAnswer("∫_0^{2π}dθ∫_0^2 r^2·r dr = 2π·4 = 8π", "8\\pi")).toBe(true);
    expect(sameAnswer("π(1−e^{−1})", "\\pi(1-e^{-1})")).toBe(true);
    expect(sameAnswer("∫…r dr，结果 $\\pi(1-e^{-1})$", "π(1−e^{−1})")).toBe(true);
    expect(sameAnswer("18π", "8π")).toBe(false);
    expect(sameAnswer("-8π", "8π")).toBe(false);
    expect(sameAnswer("4π", "8π")).toBe(false);
    expect(sameAnswer("", "")).toBe(false);
  });
});

it("安排必须按版本提交，不能从通用作答接口绕过", async () => {
  const d = openDatabase(":memory:");
  try {
    migrate(d.sqlite);
    d.sqlite.exec("INSERT INTO sessions(id,title,updated_at) VALUES('s','学习',0)");
    const w = await createWidget(d, {
      sessionId: "s",
      messageId: "m",
      kind: "arrangement",
      payload: { stem: "安排" },
      questionId: null,
    });
    await expect(answerWidget(d, w.id, { choice: ["开始学习"] })).rejects.toThrow("版本");
    expect((await getWidget(d, w.id))?.status).toBe("open");
  } finally {
    d.close();
  }
});

it("旧批改表点题号不算讲过，只有所选行对应的你来一步通过才更新，不重复记分", async () => {
  const database = openDatabase(":memory:");
  try {
    migrate(database.sqlite);
    database.sqlite.exec(
      "INSERT INTO sessions(id,title,updated_at,phase) VALUES('s','讲评',0,'review')",
    );
    const ctx = { database, sessionId: "s", messageId: "m", now: () => 1000, emit: () => {} };
    await logPaper.run(ctx, {
      title: "练习",
      subject: "数学",
      rows: ["1", "2"].map((no) => ({
        no,
        stem: "合成题",
        type: "解答",
        answer: "3",
        correct: "6",
        result: "wrong",
        point: "运算",
        difficulty: 2,
        maxScore: 5,
      })),
    });
    const id = String(
      database.sqlite.prepare("SELECT id FROM widgets WHERE kind='grading'").get()?.id,
    );
    const { widget, note } = await answerWidget(database, id, { choice: ["2"] });
    expect(note).not.toContain("只讲这一道");
    expect(widget.state?.rows?.[1]?.explained).toBeUndefined();
    expect(widget.state?.gradingSummary).toMatchObject({ known: null, unknown: 2 });
    expect(paperResult(widget)).not.toContain("0/10");
    const step = async () => {
      const q = await createWidget(database, {
        sessionId: "s",
        messageId: "m",
        kind: "blank",
        questionId: widget.payload.rows?.[1]?.questionId ?? "",
        payload: { stem: "重写这一步", step: true },
      });
      await answerWidget(database, q.id, { text: "6" });
      return q.id;
    };
    await gradeWidget(database, await step(), { result: "wrong", feedback: "再看一次" });
    expect((await getWidget(database, id))?.state?.rows?.[1]?.explained).toBeUndefined();
    await gradeWidget(database, await step(), { result: "correct", feedback: "对" });
    expect((await getWidget(database, id))?.state?.rows?.map((s) => !!s.explained)).toEqual([
      false,
      true,
    ]);
    expect(database.sqlite.prepare("SELECT count(*) n FROM answer_events").get()?.n).toBe(2);
    const { widget: fixed } = await correctWidget(database, id, "partial", 2000, "2");
    expect(fixed.state?.rows?.[1]).toMatchObject({ score: null, corrected: true, explained: true });
  } finally {
    database.close();
  }
});

it.each(["写入失败", "重复判分", "答对时附图"])("会话填空 · %s", async (kind) => {
  const d = openDatabase(":memory:");
  try {
    migrate(d.sqlite);
    d.sqlite.exec(`INSERT INTO sessions(id,title,updated_at) VALUES('s','学习',0);
      INSERT INTO questions(id,subject,source,type,stem,answer) VALUES('q','数学','习题','填空','合成题','3')`);
    const { id } = await createWidget(d, {
      sessionId: "s",
      messageId: "m",
      kind: "blank",
      questionId: "q",
      payload: { stem: "合成题" },
    });
    const count = () => d.sqlite.prepare("SELECT count(*) n FROM answer_events").get()?.n;
    if (kind === "写入失败") {
      d.sqlite.exec(
        "CREATE TRIGGER bad BEFORE UPDATE ON widgets BEGIN SELECT RAISE(ABORT,'模拟中断'); END",
      );
      await expect(answerWidget(d, id, { unknown: true })).rejects.toThrow(
        /模拟中断|update "widgets"/,
      );
      expect(count()).toBe(0);
      expect(d.sqlite.prepare("SELECT count(*) n FROM mistakes").get()?.n).toBe(0);
      d.sqlite.exec("DROP TRIGGER bad");
      await answerWidget(d, id, { unknown: true });
    } else if (kind === "重复判分") {
      await answerWidget(d, id, { text: "我的过程" });
      const grade = () => gradeWidget(d, id, { result: "wrong", feedback: "复核" });
      const results = await Promise.allSettled([grade(), grade()]);
      expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
      expect((await getWidget(d, id))?.state?.text).toBe("我的过程");
    } else {
      const images = [{ path: "draft.png", mime: "image/png" }];
      await answerWidget(d, id, { text: "3", images });
      expect((await getWidget(d, id))?.state?.images).toEqual(images);
      expect(d.sqlite.prepare("SELECT photo_path FROM answer_events").get()?.photo_path).toBe(
        "draft.png",
      );
    }
    expect(count()).toBe(1);
  } finally {
    d.close();
  }
});
