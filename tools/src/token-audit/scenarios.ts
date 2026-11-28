import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import {
  addWords,
  aiDrill,
  checkRedo,
  createSet,
  reviewSet,
  SessionEngine,
  type SessionEvent,
  saveImage,
  submitSet,
} from "@vesper/agent";
import { type Database, migrate, openDatabase, SettingsRepo } from "@vesper/db";
import { CaptureModel, faux } from "./capture.ts";
import { drillPassage, NOW, paperPng, readingIds, readingKey, seedQuestions } from "./fixtures.ts";

const json = (body: Record<string, unknown>) => fauxAssistantMessage(JSON.stringify(body));
const toolReply = (...blocks: (ReturnType<typeof fauxText> | ReturnType<typeof fauxToolCall>)[]) =>
  fauxAssistantMessage(blocks, { stopReason: "toolUse" });
const notes = Array.from(
  { length: 12 },
  (_, i) =>
    `### 样例 ${i + 1}\n半径从 ${i + 1} 到 ${i + 3}。先画两段同心圆弧，再求面积。角度下界从正东开始，遇到第二象限时要检查弧度和角度有没有混用。最后用大扇形减去小扇形验算，确认没有误计中间空洞。\n`,
).join("\n");

function call(name: string, args: Parameters<typeof fauxToolCall>[1], id: string) {
  return fauxToolCall(name, args, { id });
}

async function drain(events: AsyncGenerator<SessionEvent>) {
  const result = [];
  for await (const event of events) {
    if (event.type === "error" || (event.type === "tool" && event.status === "error")) {
      assert.fail(JSON.stringify(event));
    }
    result.push(event);
  }
  assert.equal(result.at(-1)?.type, "done");
  return result;
}

async function study(models: CaptureModel, engine: SessionEngine) {
  const flow = "学习会话";
  const start = await models.measure(
    flow,
    "1 检索并出题",
    [
      [
        "进测底并查题",
        toolReply(
          call("set_phase", { phase: "diagnose", reason: "先看面积元素" }, "study-phase"),
          call("bank_search", { subject: "数学", query: "极坐标" }, "study-search"),
        ),
      ],
      [
        "读题库与笔记",
        toolReply(
          call("bank_get", { id: "math-choice" }, "study-bank"),
          call("notes_read", { path: "圆环面积.md" }, "study-notes"),
        ),
      ],
      [
        "打开选择控件",
        toolReply(
          fauxText("先做一道小题，看看面积元素里有哪些量。"),
          call("open_question", { id: "math-choice" }, "study-question"),
        ),
      ],
    ],
    () =>
      drain(engine.send({ text: "我想练极坐标求面积，可以用笔记里的圆环例子。", subject: "数学" })),
  );
  const sessionId = start.find((event) => event.type === "session")?.sessionId;
  const widget = start.find((event) => event.type === "widget")?.widget;
  assert(sessionId && widget?.kind === "choice");
  await models.measure(
    flow,
    "2 作答与计划",
    [
      [
        "建计划并切换阶段",
        toolReply(
          call(
            "plan_init",
            {
              title: "圆环面积",
              nodes: [
                { id: "n1", label: "面积元素" },
                { id: "n2", label: "积分上下限", after: ["n1"] },
              ],
            },
            "study-plan",
          ),
          call("set_phase", { phase: "teach", reason: "学生漏乘半径" }, "study-teach"),
        ),
      ],
      [
        "讲解面积元素",
        fauxAssistantMessage(
          "先固定一个很小的角度。半径越大，外侧弧段越长，所以面积元素是 $r\\,dr\\,d\\theta$。用两个扇形的面积差也能验算。",
        ),
      ],
    ],
    () => drain(engine.answer(widget.id, { choice: ["A"] })),
  );
  await models.measure(
    flow,
    "3 追问",
    [
      [
        "解释内半径",
        fauxAssistantMessage(
          "内半径是圆环的内边界，直接用于半径积分下限。漏掉它相当于把洞也算成了草坪。",
        ),
      ],
    ],
    () => drain(engine.send({ sessionId, text: "内半径为什么不能从零开始？" })),
  );

  let compacted = false;
  for (let i = 1; i <= 8; i++) {
    const long = Array.from({ length: 72 }, (_, k) => {
      const a = i + k;
      return `样例 ${k + 1}。设内半径为 ${a}、外半径为 ${a + 2}，先算四分之一圆环。角度从零到直角，半径从内边界到外边界。对半径积分时保留面积元素中的半径因子，角度积分数值用弧度。最后用两个扇形面积相减验算，检查取值顺序和单位。\n`;
    }).join("");
    const step = await models.measure(
      flow,
      `长会话 ${i}`,
      [
        [
          i === 8 ? "整理后短答" : "长讲解",
          fauxAssistantMessage(i === 8 ? "继续用内半径为二、外半径为五的圆环验算。" : long),
        ],
      ],
      () => drain(engine.send({ sessionId, text: `第 ${i} 组再用几种取值演示面积验算。` })),
    );
    compacted ||= step.some((event) => event.type === "tool" && event.name === "compact_history");
  }
  assert(compacted, "长会话样例没有触发 A3");
  const before = await engine.getSession(sessionId);
  assert(before?.plan?.nodes.length === 2);
  assert(
    before.messages.some((message) =>
      message.parts.some((part) => part.type === "text" && part.text.includes("样例 72")),
    ),
  );
  await models.measure(
    flow,
    "压缩后续聊",
    [["沿摘要续聊", fauxAssistantMessage("下一步先独立列出积分，再用圆面积差校验。")]],
    () => drain(engine.send({ sessionId, text: "继续，下一步做什么？" })),
  );
}

const paperRows = [
  {
    no: "1",
    type: "填空",
    stem: "半径为 2 的圆的直径是多少？",
    point: "圆的直径",
    answer: "4",
    correct: "4",
    result: "correct",
    difficulty: 1,
    maxScore: 5,
    score: 5,
  },
  {
    no: "2",
    type: "解答",
    stem: "求内半径为 2、外半径为 5 的圆环面积。",
    point: "极坐标",
    answer: "6π",
    correct: "21π",
    result: "wrong",
    difficulty: 2,
    maxScore: 10,
    score: 0,
    note: "少乘半径",
    errorType: "方法错误",
    diagnosis: "半径积分被写成积分 1。",
  },
  {
    no: "3",
    type: "解答",
    stem: "写出第一象限同一圆环区域的极坐标积分。",
    point: "积分上下限",
    answer: "r 从 2 到 5，θ 从 0 到 π",
    correct: "r 从 2 到 5，θ 从 0 到 π/2",
    result: "partial",
    difficulty: 2,
    maxScore: 10,
    score: 5,
    note: "角度范围取错",
  },
];

async function gradePaper(models: CaptureModel, engine: SessionEngine, filesDir: string) {
  const flow = "照片讲题";
  const photo = saveImage(filesDir, paperPng(1200, 1600), "image/png", NOW);
  const first = await models.measure(
    flow,
    "1 上传并批改",
    [
      [
        "生成 log_paper 参数",
        toolReply(
          call("set_phase", { phase: "review", reason: "学生上传作答" }, "paper-phase"),
          call(
            "log_paper",
            { title: "圆环几何小测", subject: "数学", rows: paperRows },
            "paper-log",
          ),
        ),
      ],
      [
        "批改表后简报",
        fauxAssistantMessage("一题全对、一题部分对，第二题漏乘半径。可以点批改表里的题开始讲。"),
      ],
    ],
    () =>
      drain(engine.send({ text: "批一下这页圆环几何练习。", images: [photo], subject: "数学" })),
  );
  const grading = first.find((event) => event.type === "widget")?.widget;
  assert(grading?.kind === "grading" && grading.state?.rows?.length === paperRows.length);
  await models.measure(
    flow,
    "2 点讲第 2 题",
    [
      [
        "讲批改表选中行",
        fauxAssistantMessage("先写 $\\int_2^5 r\\,dr$，再乘整圈的 $2\\pi$，得到 $21\\pi$。"),
      ],
    ],
    () => drain(engine.answer(grading.id, { choice: ["2"] })),
  );
}

async function gradePractice(
  database: Database,
  models: CaptureModel,
  settings: SettingsRepo,
  filesDir: string,
) {
  const { sqlite } = database;
  const deps = { models, settings, filesDir };
  const set = createSet(
    sqlite,
    {
      title: "圆环快练",
      subject: "数学",
      mode: "quick",
      minutes: 0,
      ids: ["math-choice", "math-blank", "math-write", "math-photo"],
    },
    NOW,
  );
  const photo = saveImage(filesDir, paperPng(800, 600), "image/png", NOW);
  const flow = "快练判分";
  const res = await models.measure(
    flow,
    "1 交卷",
    [
      [
        "gradeOne 文字解答",
        json({
          score: 6,
          correct: false,
          feedback: "上下限对了，但面积元素漏乘 $r$。先写 $r\\,dr\\,d\\theta$。",
          errorType: "方法错误",
        }),
      ],
      [
        "gradeOne 照片作答",
        json({ score: 10, correct: true, feedback: "两种方法都得到 $21\\pi$ 平方米。" }),
      ],
      [
        "选择题错因",
        json({
          items: [{ index: 0, errorType: "概念不清", diagnosis: "极坐标面积元素要乘半径 $r$。" }],
        }),
      ],
    ],
    () =>
      submitSet(
        database,
        deps,
        set,
        {
          answers: {
            "math-choice": { choice: "A" },
            "math-blank": { text: "4" },
            "math-write": {
              text: "积分范围是 $2\\le r\\le 5$ 和 $0\\le\\theta\\le\\pi/2$。直接对 1 积分，得到 $3\\pi/2$。",
            },
            "math-photo": { images: [photo] },
          },
          ink: {},
          elapsedSec: 420,
        },
        { now: () => NOW },
      ),
  );
  assert.equal(res.items["math-blank"]?.result, "correct");
  const wrong = res.items["math-choice"];
  const written = res.items["math-write"];
  assert(wrong?.mistakeId && written?.mistakeId);
  assert.equal(written.result, "partial");
  assert.equal(res.items["math-photo"]?.result, "correct");

  const redo = await models.measure(
    "错题重做",
    "1 解答题重做",
    [
      [
        "gradeOne 补上旧错因",
        json({ score: 10, correct: true, feedback: "乘上了 $r$，上下限与结果都正确。" }),
      ],
    ],
    () =>
      checkRedo(
        database,
        deps,
        written.mistakeId as string,
        {
          text: "半径 2 到 5、角度 0 到 π/2，对 $r$ 积分得 $21\\pi/4$。",
        },
        null,
        NOW,
      ),
  );
  assert(redo.eventId && redo.result === "correct");
  await models.measure("错题重做", "2 选择题重做", [], async () => {
    const checked = await checkRedo(
      database,
      deps,
      wrong.mistakeId as string,
      { choice: "B" },
      null,
      NOW,
    );
    assert(checked.eventId && checked.result === "correct");
  });
}

async function english(database: Database, models: CaptureModel, settings: SettingsRepo) {
  const { sqlite } = database;
  const deps = { models, settings };
  const set = createSet(
    sqlite,
    {
      title: "合成英语阅读",
      subject: "英语",
      mode: "drill",
      minutes: 15,
      ids: readingIds,
    },
    NOW,
  );
  addWords(sqlite, [{ word: "building" }, { word: "library" }, { word: "figure" }], "合成生词");
  const flow = "英语专项";
  await models.measure(
    flow,
    "1 阅读交卷",
    [
      [
        "选择题错因",
        json({
          items: [
            {
              index: 0,
              errorType: "偷换概念",
              diagnosis: "题目问借阅记录漏掉了什么，学生选了装修需求。",
            },
          ],
        }),
      ],
    ],
    () =>
      submitSet(
        database,
        deps,
        set,
        {
          answers: Object.fromEntries(
            readingIds.map((id, i) => [id, { choice: i === 0 ? "C" : "B" }]),
          ),
          ink: {},
          elapsedSec: 840,
        },
        { now: () => NOW },
      ),
  );
  const review = await models.measure(
    flow,
    "2 按篇复盘",
    [
      [
        "reviewSet 复盘",
        json({
          summary: "四道阅读题错一道。第一题把图书馆的评估指标和装修需求混为一谈。",
          errorCauses: [
            { cause: "偷换概念", count: 1, detail: "记录的是借阅次数，遗漏了到访后的其他活动。" },
          ],
          teaching: [
            {
              no: "21",
              explanation:
                "定位首段第二句。这个指标只覆盖了借走的书，没有覆盖留在馆内参加活动的人。选 A。",
            },
          ],
          method: "先圈出题干问的对象，再用原文定位对应的指标，最后看选项有没有换成另一组名词。",
          vocab: [
            [
              "volunteer",
              "/ˌvɒlənˈtɪə/",
              "n.",
              "志愿者",
              "When a volunteer asked why the repair club had to meet in the entrance hall, the question prompted a broader review of what the building was for.",
            ],
            [
              "prompt",
              "/prɒmpt/",
              "v.",
              "促使",
              "When a volunteer asked why the repair club had to meet in the entrance hall, the question prompted a broader review of what the building was for.",
            ],
            [
              "renovation",
              "/ˌrenəˈveɪʃən/",
              "n.",
              "翻修",
              "The room belonged to the community on a trial basis, and the staff were free to move furniture and change the schedule without waiting for a permanent renovation.",
            ],
            [
              "trial",
              "/ˈtraɪəl/",
              "n.",
              "试行",
              "The director declined to call the trial a success on the evidence of a full calendar alone.",
            ],
            [
              "participant",
              "/pɑːˈtɪsɪpənt/",
              "n.",
              "参加者",
              "A participant in the repair club brought her children to a reading hour.",
            ],
            [
              "conceal",
              "/kənˈsiːl/",
              "v.",
              "掩盖",
              "A crowded timetable could conceal the fact that many activities served the same small group.",
            ],
            [
              "turn down",
              "/tɜːn daʊn/",
              "phr.",
              "拒绝",
              "Instead, staff recorded how often a visitor joined a second activity, whether people returned following an unsuccessful first repair, and when requests for evening access were turned down.",
            ],
            [
              "take part",
              "/teɪk pɑːt/",
              "phr.",
              "参与",
              "What the records did provide was a way for local staff to ask more specific questions about how people used the building and to identify who still found it difficult to take part.",
            ],
          ].map(([word, phonetic, pos, meaning, sentence]) => ({
            word,
            phonetic,
            pos,
            meaning,
            sentence,
          })),
          drillFocus: "定位原文指标，识别选项里的偷换概念。",
        }),
      ],
    ],
    () => reviewSet(sqlite, deps, set),
  );
  assert.equal(review[readingKey]?.vocab.length, 8);
  const drill = await models.measure(
    flow,
    "3 生成强化题",
    [
      [
        "aiDrill 阅读强化",
        json({
          material: drillPassage,
          questions: [
            [
              "What could the initial purchasing figure fail to show?",
              "Whether shoppers had a usable place to stop.",
            ],
            [
              "Why did staff collect paper and telephone comments?",
              "To reach people missed by the digital survey.",
            ],
            [
              "What stayed roughly unchanged after the screens were placed?",
              "The number of people passing the street.",
            ],
            [
              "What broader lesson does the trial suggest?",
              "Use evidence of actual use to guide further choices.",
            ],
          ].map(([stem, answer], i) => ({
            number: String(i + 1),
            stem,
            options: [
              { key: "A", text: "The council could spend more on trees." },
              { key: "B", text: answer },
              { key: "C", text: "The shops were able to hire more workers." },
              { key: "D", text: "Every section needed the same permanent design." },
            ],
            answer: "B",
            analysis:
              "定位上下文，注意观察结果是在回答使用体验的问题。A 把观察目的换成经费；C 并未在文中出现；D 把局部观察推广到全部街段。",
            topics: ["细节题"],
          })),
        }),
      ],
    ],
    () => aiDrill(sqlite, deps, set, readingKey, undefined, NOW),
  );
  assert.equal(drill.ids.length, 4);
}

export async function runScenarios() {
  const database = openDatabase(":memory:");
  const filesDir = mkdtempSync(join(tmpdir(), "vesper-a6-"));
  try {
    migrate(database.sqlite);
    const settings = new SettingsRepo(database.db);
    const vault = join(filesDir, "synthetic-vault");
    mkdirSync(vault);
    writeFileSync(join(vault, "圆环面积.md"), notes);
    await settings.set("models.slots", { main: faux, cheap: faux });
    await settings.set("notes.vaultPath", vault);
    await seedQuestions(database);
    const models = new CaptureModel();
    let time = NOW;
    const engine = new SessionEngine({
      database,
      settings,
      models,
      filesDir,
      now: () => (time += 1000),
    });
    await study(models, engine);
    await gradePaper(models, engine, filesDir);
    await gradePractice(database, models, settings, filesDir);
    await english(database, models, settings);
    return models.calls;
  } finally {
    database.close();
    rmSync(filesDir, { recursive: true, force: true });
  }
}
