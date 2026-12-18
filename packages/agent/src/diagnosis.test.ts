import { exactPoints, topicScope } from "@vesper/core";
import { migrate, openDatabase, questions } from "@vesper/db";
import { afterEach, beforeEach, expect, it } from "vitest";
import { buildTools } from "./tools.ts";
import type { WidgetView } from "./types.ts";
import { answerWidget } from "./widgets.ts";

let database: ReturnType<typeof openDatabase>;
const tools = new Map(buildTools().map((t) => [t.name, t]));
const id = (name: string) => exactPoints("数学", [name])[0]?.id ?? "";
async function call(name: string, args: Record<string, unknown>) {
  const tool = tools.get(name);
  if (!tool) throw new Error(name);
  return tool.run(
    { database, sessionId: "lesson", messageId: "msg", now: () => 1700000000000, emit: () => {} },
    args as never,
  );
}

beforeEach(async () => {
  database = openDatabase(":memory:");
  migrate(database.sqlite);
  database.sqlite.exec(`
    INSERT INTO sessions(id,title,subject,phase,updated_at) VALUES ('lesson','测试','数学','diagnose',0);
    INSERT INTO messages(id,session_id,seq,role,parts) VALUES ('msg','lesson',1,'assistant','[]');
  `);
  await database.db
    .insert(questions)
    .values([
      {
        id: "verified",
        subject: "数学",
        source: "真题",
        paper: "2023 数学一",
        year: 2023,
        number: "11",
        type: "填空",
        stem: "合成测试",
      },
      {
        id: "exercise",
        subject: "数学",
        source: "习题",
        paper: "习题",
        year: 2023,
        number: "11",
        type: "填空",
        stem: "合成练习",
      },
      {
        id: "implicit",
        subject: "数学",
        source: "真题",
        paper: "2013 数学一",
        year: 2013,
        number: "9",
        type: "填空",
        stem: "合成测试：由方程确定的函数与数列差商",
        answer: "1",
      },
      {
        id: "other-paper",
        subject: "数学",
        source: "真题",
        paper: "2023 数学二",
        year: 2023,
        number: "11",
        type: "填空",
        stem: "同年同号不同卷",
      },
    ])
    .run();
  database.sqlite
    .prepare("INSERT INTO question_points VALUES ('exercise',?,'tested',0,'ai')")
    .run(id("奇偶性"));
  database.sqlite
    .prepare("INSERT INTO question_tags VALUES ('exercise','method',?)")
    .run(id("等价无穷小替换"));
});
afterEach(() => database.close());

it("同一份有效主考点、方法和来源可供查题与组合选题", async () => {
  const detail = (await call("bank_get", { id: "verified" })).output;
  expect(detail).toMatchObject({
    pointIds: [id("加减抵消与主项匹配")],
    methodIds: [id("一元泰勒公式与余项")],
    classification: "已核对",
    teaching: { id: "math.limit.match" },
  });
  expect(
    (
      await call("bank_search", {
        pointId: id("加减抵消与主项匹配"),
        methodId: id("一元泰勒公式与余项"),
        patternId: "math.limit.match",
      })
    ).output,
  ).toContain("verified");
  expect((await call("bank_search", { methodId: id("等价无穷小替换") })).output).toContain(
    "exercise",
  );
  expect((await call("bank_search", { pointId: id("等价无穷小替换") })).output).not.toContain(
    "exercise",
  );
  expect((await call("bank_get", { id: "other-paper" })).output).toMatchObject({ pointIds: [] });
});

it("询问函数能澄清范围，两种范围都由服务端补全并保留缺题项", async () => {
  const focus = (await call("exam_focus", { subject: "数学", point: "函数" })).output;
  expect(focus).toMatchObject({ 范围选项: ["函数基础", "函数、极限、连续"] });
  for (const [term, n] of [
    ["函数基础", 14],
    ["函数、极限、连续", 37],
  ] as const) {
    const scope = topicScope("数学", term);
    expect(scope.points).toHaveLength(n);
    await call("show_scope", { title: term, topic: term });
    const row = database.sqlite
      .prepare("SELECT payload FROM widgets ORDER BY rowid DESC LIMIT 1")
      .get();
    const view = JSON.parse(String(row?.payload)) as WidgetView["payload"];
    const actual = view.scope?.filter((g) => g.role === "core").flatMap((g) => g.points);
    expect(actual?.map((p) => p.id)).toEqual(scope.points.map((p) => p.id));
    expect(actual?.find((p) => p.name === "周期性")?.why).toContain("缺主考");
  }
});

it("整题结果不自动断定各方法掌握，纠正关联证据后收回原判断", async () => {
  await call("show_scope", {
    title: "单题",
    points: [{ id: id("奇偶性") }, { id: id("等价无穷小替换"), role: "tool" }],
  });
  database.sqlite.exec(
    "INSERT INTO answer_events(id,question_id,at,result,context,session_id) VALUES ('attempt','exercise',10,'correct','session','lesson')",
  );
  const report = async () => JSON.stringify((await call("scope_report", {})).output);
  expect(await report()).toContain("待验证");
  await call("scope_mark", {
    marks: [
      {
        id: id("奇偶性"),
        mark: "known",
        eventId: "attempt",
        reason: "独立写出定义域对称以及函数值关系",
      },
    ],
  });
  expect(await report()).toContain('"结论":"known"');
  database.sqlite.exec("UPDATE answer_events SET result='hinted' WHERE id='attempt'");
  expect(await report()).not.toContain('"结论":"known"');
  expect(await report()).toContain('"result":"hinted"');
});

it("两种错误分别得到已验算的单步题和无提示新题，并绑定原题", async () => {
  for (const [drill, answers] of [
    ["series-coefficient", ["-2", "-9/2"]],
    ["first-surviving-term", ["3", "-8"]],
  ] as const) {
    for (const [index, stage] of (["probe", "transfer"] as const).entries()) {
      const result = await call("open_probe", { originalId: "verified", drillId: drill, stage });
      // 单步题答对后才能出迁移题
      if (stage === "probe")
        await answerWidget(
          database,
          (result.output as { widgetId: string }).widgetId,
          { text: answers[0] },
          1700000000000 + index,
        );
      expect(result.terminal).toBe(true);
      const row = database.sqlite
        .prepare(
          "SELECT w.payload,q.answer FROM widgets w JOIN questions q ON q.id=w.question_id ORDER BY w.rowid DESC LIMIT 1",
        )
        .get();
      expect(JSON.parse(String(row?.payload))).toMatchObject({
        drill: { id: drill, stage },
        adaptation: { id: "verified" },
      });
      expect(row?.answer).toBe(answers[index]);
    }
  }
  expect(
    (
      await call("open_probe", {
        originalId: "exercise",
        drillId: "series-coefficient",
        stage: "probe",
      })
    ).isError,
  ).toBe(true);
});

it("专题还有未交代项时不会提前切换计划，允许说明原因后跳过", async () => {
  await call("show_scope", { title: "单题", points: [{ id: id("周期性") }] });
  expect((await call("set_phase", { phase: "plan", reason: "总结" })).isError).toBe(true);
  await call("scope_mark", {
    marks: [{ id: id("周期性"), mark: "skip", reason: "学生本次时间不足" }],
  });
  expect((await call("set_phase", { phase: "plan", reason: "保留余项" })).isError).toBeFalsy();
});

it("学生指定函数基础时，模型只列一个子考点也会补齐目录", async () => {
  database.sqlite
    .prepare(
      "INSERT INTO messages(id,session_id,seq,role,parts) VALUES ('req','lesson',2,'user',?)",
    )
    .run(
      JSON.stringify([
        { type: "text", text: "帮我对数学一的函数基础全面摸底，今天时间只够做一道。" },
      ]),
    );
  await call("show_scope", {
    title: "函数性质",
    topic: "函数的概念与性质",
    points: [{ id: id("变限积分求导") }],
  });
  const { payload } = database.sqlite.prepare("SELECT payload FROM widgets").get() ?? {};
  const groups = (JSON.parse(String(payload)) as WidgetView["payload"]).scope ?? [];
  expect(groups.filter((g) => g.role === "core").flatMap((g) => g.points.map((p) => p.id))).toEqual(
    topicScope("数学", "函数基础").points.map((p) => p.id),
  );
  expect(
    groups.filter((g) => g.role === "tool").flatMap((g) => g.points.map((p) => p.id)),
  ).toContain(id("变限积分求导"));
});

it("单点选择题答对可标会，缺作答或编造步骤仍会退回", async () => {
  await call("show_scope", { title: "单题", points: [{ id: id("奇偶性") }] });
  const mark = (kind: string, quote?: string) =>
    call("scope_mark", { marks: [{ id: id("奇偶性"), mark: kind, reason: "奇偶性步骤", quote }] });
  expect((await mark("known")).isError).toBe(true);
  database.sqlite.exec(
    "UPDATE questions SET type='单选' WHERE id='exercise'; INSERT INTO answer_events(id,question_id,at,result,context,session_id,answer_text) VALUES ('mc','exercise',20,'correct','session','lesson','我只检查了定义域')",
  );
  expect((await mark("known")).isError).toBeFalsy();
  expect((await mark("inferred", "我比较了函数值")).isError).toBe(true);
  expect((await mark("partial", "我只检查了定义域")).isError).toBeFalsy();
});

it("手写作答：步骤在图里，引用写出来就算，不再逐字比对打字内容", async () => {
  await call("show_scope", { title: "单题", points: [{ id: id("奇偶性") }] });
  database.sqlite.exec(
    "UPDATE questions SET type='单选' WHERE id='exercise'; INSERT INTO answer_events(id,question_id,at,result,context,session_id,answer_text,photo_path) VALUES ('ink','exercise',20,'correct','session','lesson','','files/ink.png')",
  );
  const mark = (quote?: string) =>
    call("scope_mark", {
      marks: [{ id: id("奇偶性"), mark: "inferred", reason: "看图", quote, eventId: "ink" }],
    });
  expect((await mark()).isError).toBe(true);
  expect((await mark("$f(-x)=-f(x)$，所以是奇函数")).isError).toBeFalsy();
});

it("模型讲评能读到本次变式题面、解析及学生实际交的答案", async () => {
  const result = await call("open_probe", {
    originalId: "verified",
    drillId: "first-surviving-term",
    stage: "transfer",
  });
  const output = result.output as { widgetId: string; 题干: string };
  expect(output.题干).toContain("sin");
  const answer = await answerWidget(database, output.widgetId, { text: "-8" }, 1700000000001);
  expect(answer.note).toContain(output.题干);
  expect(answer.note).toContain("分母首项");
  expect(answer.note).toContain("只提交");
});

it("直接画计划也要核对范围，明确收尾时自动得出有证据的结论并记未测", async () => {
  await call("show_scope", { title: "单题", points: [{ id: id("奇偶性") }, { id: id("周期性") }] });
  const plan = { title: "下次复习", nodes: [{ id: "p1", label: "单测奇偶性" }] };
  expect((await call("plan_init", plan)).isError).toBe(true);
  database.sqlite.exec(
    "INSERT INTO answer_events(id,question_id,at,result,context,session_id) VALUES ('ev','exercise',1700000000001,'correct','session','lesson')",
  );
  database.sqlite
    .prepare(
      "INSERT INTO messages(id,session_id,seq,role,parts) VALUES ('stop','lesson',2,'user',?)",
    )
    .run(JSON.stringify([{ type: "text", text: "今天到这里，请给我报告。" }]));
  // 明确收尾无需模型补记：单点填空的正确作答自动给结论，余项记未测。
  expect((await call("plan_init", plan)).isError).toBeFalsy();
  expect((await call("scope_report", {})).output).toMatchObject({
    细点: expect.arrayContaining([
      expect.objectContaining({ 名称: "奇偶性", 结论: "known", 关联作答: "ev" }),
      expect.objectContaining({ 名称: "周期性", 结论: "skip" }),
    ]),
  });
  expect(database.sqlite.prepare("SELECT phase FROM sessions WHERE id='lesson'").get()?.phase).toBe(
    "plan",
  );
});

it("同一道隐函数题的两种错误分别得到已验算的单步题和无提示新题", async () => {
  const detail = (await call("bank_get", { id: "implicit" })).output as {
    teaching: { drills: { id: string; observation: string }[] };
  };
  expect(detail.teaching.drills.map((d) => d.id)).toEqual([
    "implicit-value",
    "implicit-derivative",
  ]);
  for (const [drill, point, answers] of [
    ["implicit-value", "隐函数的概念", ["1", "y=2x+1"]],
    ["implicit-derivative", "隐函数求导", ["-1/3", "-1/e"]],
  ] as const) {
    for (const [index, stage] of (["probe", "transfer"] as const).entries()) {
      const opened = await call("open_probe", { originalId: "implicit", drillId: drill, stage });
      if (stage === "probe")
        await answerWidget(
          database,
          (opened.output as { widgetId: string }).widgetId,
          { text: answers[0] },
          1700000000000,
        );
      const row = database.sqlite
        .prepare(
          "SELECT w.payload,q.answer,(SELECT point_id FROM question_points p WHERE p.question_id=q.id) AS point FROM widgets w JOIN questions q ON q.id=w.question_id ORDER BY w.rowid DESC LIMIT 1",
        )
        .get();
      expect(JSON.parse(String(row?.payload))).toMatchObject({
        drill: { id: drill, stage },
        adaptation: { id: "implicit", source: "2013 数学一 第9" },
      });
      expect(row?.answer).toBe(answers[index]);
      expect(row?.point).toBe(id(point));
    }
  }
});

it("缺主考题的细点在专题枚举和方法检索里都能找到取证途径", async () => {
  const focus = (await call("exam_focus", { subject: "数学", point: "函数基础" })).output as {
    细知识点: {
      id: string;
      单步诊断?: { drillId: string; originalId: string }[];
      缺口核查?: string;
    }[];
  };
  const implicit = focus.细知识点.find((p) => p.id === id("隐函数的概念"));
  expect(implicit?.单步诊断).toEqual([
    expect.objectContaining({ drillId: "implicit-value", originalId: "implicit" }),
  ]);
  expect(implicit?.缺口核查).toContain("仅作前置");
  expect(focus.细知识点.find((p) => p.id === id("初等函数的概念"))?.缺口核查).toContain(
    "需补诊断题",
  );
  const byMethod = String((await call("bank_search", { methodId: id("隐函数的概念") })).output);
  expect(byMethod).toContain("implicit");
  expect(byMethod).toContain("教学标注里某条解法用到");
  expect(String((await call("bank_search", { pointId: id("隐函数的概念") })).output)).not.toContain(
    "implicit",
  );
});

it("替代解法做对只给这条解法用到的方法记证据，绕开的方法保留待验证", async () => {
  await call("show_scope", {
    title: "这道题：2013 数一 T9",
    points: [
      { id: id("导数的定义") },
      { id: id("隐函数求导") },
      { id: id("零比零与无穷比无穷型未定式"), role: "tool" },
    ],
  });
  const opened = (await call("open_question", { id: "implicit" })).output as string;
  const widgetId = /控件 ([\w-]+)/.exec(opened)?.[1] ?? "";
  const text = "x=0 时 y=1。把 1/n 换成 x，(f(x)-1)/x 用洛必达，对方程求导得 f'(0)=1，所以是 1";
  await answerWidget(database, widgetId, { text }, 1700000000002);
  expect(
    (await call("grade_answer", { widgetId, result: "correct", feedback: "对", route: 3 })).isError,
  ).toBe(true);
  // 有两条解法时不填 route 会被退回，并列出各条解法
  const missing = await call("grade_answer", { widgetId, result: "correct", feedback: "对" });
  expect(missing.isError).toBe(true);
  expect(String(missing.output)).toContain("route: 0");
  const graded = await call("grade_answer", {
    widgetId,
    result: "correct",
    feedback: "对",
    route: 2,
  });
  expect(String(graded.output)).toContain("导数的定义");
  const report = JSON.stringify((await call("scope_report", {})).output);
  expect(report).toContain("采用解法");
  const eventId = String(
    database.sqlite.prepare("SELECT id FROM answer_events WHERE question_id='implicit'").get()?.id,
  );
  const mark = (point: string, quote: string) =>
    call("scope_mark", {
      marks: [{ id: id(point), mark: "inferred", reason: "按实际解法", quote, eventId }],
    });
  expect((await mark("导数的定义", "x=0 时 y=1")).isError).toBe(true);
  expect((await mark("零比零与无穷比无穷型未定式", "(f(x)-1)/x 用洛必达")).isError).toBeFalsy();
  expect((await mark("隐函数求导", "对方程求导得 f'(0)=1")).isError).toBeFalsy();
  const { state } = database.sqlite
    .prepare("SELECT state FROM widgets WHERE kind='scope' ORDER BY rowid DESC LIMIT 1")
    .get() as { state: string };
  expect(JSON.parse(state).scope.marks[id("导数的定义")]).toBeUndefined();
});

it("重标结果按小问进入教学检索：需复核的小问不用，逐题核对表仍然优先", async () => {
  const label = (qid: string, part: string, tested: string[], status: string, ord = 0) =>
    database.sqlite
      .prepare(
        "INSERT INTO question_labels (question_id, part, ord, tested, methods, pattern, status, version, at) VALUES (?,?,?,?,?,?,?,3,0)",
      )
      .run(qid, part, ord, JSON.stringify(tested), "[]", "合成考法", status);
  label("exercise", "(1)", [id("周期性")], "草稿");
  label("exercise", "(2)", [id("单调性")], "需复核", 1);
  label("verified", "整题", [id("奇偶性")], "草稿");
  const detail = (await call("bank_get", { id: "exercise" })).output as {
    classification: string;
    pointIds: string[];
    parts: { part: string; status: string }[];
  };
  expect(detail.classification).toBe("重标");
  expect(detail.pointIds).toEqual([id("周期性")]);
  expect(detail.parts.map((p) => p.part)).toEqual(["(1)", "(2)"]);
  expect(String((await call("bank_search", { pointId: id("周期性") })).output)).toContain(
    "exercise",
  );
  expect(String((await call("bank_search", { pointId: id("单调性") })).output)).not.toContain(
    "exercise",
  );
  expect((await call("bank_get", { id: "verified" })).output).toMatchObject({
    classification: "已核对",
    pointIds: [id("加减抵消与主项匹配")],
  });
});

it("按点找题时近邻细点互为候选，并注明是近邻", async () => {
  database.sqlite
    .prepare("INSERT INTO question_points VALUES ('other-paper',?,'tested',0,'ai')")
    .run(id("幂指型极限"));
  const out = String((await call("bank_search", { pointId: id("第二重要极限") })).output);
  expect(out).toContain("other-paper");
  expect(out).toContain("主考是近邻细点");
});

it("单步题本次会话没做对之前，不出迁移题", async () => {
  const probe = (await call("open_probe", {
    originalId: "implicit",
    drillId: "implicit-value",
    stage: "probe",
  })) as { output: { widgetId: string } };
  const early = await call("open_probe", {
    originalId: "implicit",
    drillId: "implicit-value",
    stage: "transfer",
  });
  expect(early.isError).toBe(true);
  await answerWidget(database, probe.output.widgetId, { text: "1" }, 1700000000003);
  const later = await call("open_probe", {
    originalId: "implicit",
    drillId: "implicit-value",
    stage: "transfer",
  });
  expect(later.isError).toBeFalsy();
});

it("题库外的题：模型记下解法路线后出给学生，判分按路线记证据", async () => {
  const bad = await call("map_routes", {
    subject: "数学",
    type: "填空",
    stem: "合成题",
    answer: "1",
    analysis: "略",
    parts: [
      {
        part: "整题",
        targets: ["数学/不存在#x"],
        routes: [{ signal: "s", methods: [], requires: [] }],
      },
    ],
  });
  expect(bad.isError).toBe(true);
  const mapped = await call("map_routes", {
    subject: "数学",
    type: "填空",
    stem: "合成题：设 y=y(x) 由 y+x e^y=1 确定，求 lim n[y(1/n)-1]。",
    answer: "-1",
    analysis: "x=0 得 y=1，所求为 y'(0)。",
    parts: [
      {
        part: "整题",
        targets: [id("导数的定义")],
        routes: [
          {
            signal: "数列差商即导数定义",
            methods: [id("隐函数求导")],
            requires: [id("隐函数的概念")],
          },
          {
            signal: "换成函数极限用洛必达",
            methods: [id("零比零与无穷比无穷型未定式")],
            requires: [id("隐函数的概念")],
          },
        ],
      },
    ],
  });
  const qid = (mapped.output as { 题目id: string }).题目id;
  expect(qid).toBeTruthy();
  const opened = (await call("open_question", { id: qid })).output as string;
  const widgetId = /控件 ([\w-]+)/.exec(opened)?.[1] ?? "";
  await answerWidget(database, widgetId, { text: "换成 x 用洛必达，得 -1" }, 1700000000003);
  const missing = await call("grade_answer", { widgetId, result: "correct", feedback: "对" });
  expect(String(missing.output)).toContain("换成函数极限用洛必达");
  const graded = await call("grade_answer", {
    widgetId,
    result: "correct",
    feedback: "对",
    route: 2,
  });
  expect(String(graded.output)).toContain("隐函数求导");
  // 学生走了没列出的路线：判分时补上，记为第 3 条
  const again = (await call("open_question", { id: qid })).output as string;
  const w2 = /控件 ([\w-]+)/.exec(again)?.[1] ?? "";
  await answerWidget(database, w2, { text: "反解出 x 再求导" }, 1700000000004);
  const added = await call("grade_answer", {
    widgetId: w2,
    result: "correct",
    feedback: "对",
    addRoute: { signal: "反解出 x=x(y) 再求导", methods: [id("反函数求导")], requires: [] },
  });
  expect(added.isError).toBeFalsy();
  const st = JSON.parse(
    String(database.sqlite.prepare("SELECT state FROM widgets WHERE id = ?").get(w2)?.state),
  );
  expect(st.route).toMatchObject({ index: 3, methods: [id("反函数求导")] });
});

it("题库里没有题的细点：自编练习不挂原题也能出，摸底诊断里列出来", async () => {
  const { DIAGNOSTIC_DRILLS, GAP_PATTERN } = await import("@vesper/core");
  const { pointDiagnostics } = await import("./scope.ts");
  const drill = DIAGNOSTIC_DRILLS.find(
    (d) => d.patternId === GAP_PATTERN && !("subject" in d && d.subject),
  );
  expect(drill).toBeTruthy();
  const diag = pointDiagnostics([], drill?.pointId ?? "");
  expect(diag.drills[0]).toMatchObject({ drillId: drill?.id, originalId: null });
  const opened = await call("open_probe", { drillId: drill?.id, stage: "probe" });
  expect(opened.isError).toBeFalsy();
  expect((opened.output as { 题干: string }).题干).toBe(drill?.probe.stem);
});

it("考点传成章名时列出这一章的考点，模型可以直接挑一个重查", async () => {
  const result = await call("coverage", { point: "一元函数微分学" });
  expect(result.isError).toBe(true);
  expect(String(result.output)).toContain("一次只看一个考点");
  expect(String(result.output)).toContain("导数与微分的概念");
});

it("拒绝空白关键词并说明如何用完整 id 检索", async () => {
  for (const a of [{}, { query: "" }, { query: "  ", pointId: id("奇偶性") }, { query: null }]) {
    const r = await call("bank_search", a);
    expect(r.isError).toBe(true);
    expect(r.output).toMatch(/参数错误.*query.*pointId/);
  }
});

it("测底候选可以直接开题，题面和判分依据不泄露到学生控件", async () => {
  const point = id("奇偶性");
  database.sqlite.exec(`UPDATE questions SET answer='2',analysis='合成解析' WHERE id='exercise';
    INSERT INTO question_difficulty(question_id,level,standard,by,at) VALUES ('exercise',2,1,'ai',1)`);
  await call("show_scope", { title: "单题", points: [{ id: point }] });
  const scope = database.sqlite.prepare("SELECT id FROM widgets WHERE kind='scope'").get();
  await answerWidget(database, String(scope?.id), { choice: ["就测这些"] }, 1700000000001);
  expect((await call("next_probe", { pointId: point })).output).toMatchObject({
    候选题: [
      { id: "exercise", 题干: "合成练习", 标准答案: "2", 解析: "合成解析", 考的点: [point] },
    ],
  });
  expect((await call("open_question", { id: "exercise" })).terminal).toBe(true);
  const payload = database.sqlite
    .prepare("SELECT payload FROM widgets WHERE question_id='exercise'")
    .get()?.payload;
  expect(payload).not.toContain("合成解析");
});
