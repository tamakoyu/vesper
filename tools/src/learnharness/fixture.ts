/**
 * 合成一份 LearnHarness 数据目录（假题目、假作答），给计分回放测试用。真实题库有版权、作答是隐私，都不进仓库。
 * 覆盖计分的各条路径：快练 / 模考（含部分得分、没作答）、会话里记录的原题（提示后做对、带细知识点）、
 * qlog（各种结果、对不上考点按章兜底、科目要猜）、带题库 id 和不带的错题（粗心错、重做、只有评分的重做）、
 * 新旧两版结算、墨墨单词、生词本。
 *
 *   pnpm --filter @vesper/tools fixture        # 重新生成 __fixtures__/lh 和 golden.json（golden 要本机装着插件）
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { POINTS, SYLLABUS_LEAVES, WORDS } from "@vesper/core";

export const FIXTURE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "__fixtures__/lh");
export const GOLDEN_FILE = join(
  dirname(fileURLToPath(import.meta.url)),
  "__fixtures__/golden.json",
);
/** 回放的时刻：固定，测试才稳定 */
export const FIXTURE_AT = Date.parse("2026-11-20T12:00:00.000Z");

const DAY = 86400000;
const iso = (t: number) => new Date(t).toISOString();
const T0 = Date.parse("2026-09-01T02:00:00.000Z");

/** 可复现的伪随机数（mulberry32）。 */
function rng(seed: number) {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function buildFixture() {
  const rand = rng(20261120);
  const pick = <T>(list: readonly T[]) => list[Math.floor(rand() * list.length)] as T;
  let n = 0;
  const uid = (p: string) => `${p}-${String(++n).padStart(4, "0")}`;

  const mathLeaves = SYLLABUS_LEAVES.filter((l) => l.subject === "数学");
  const csLeaves = SYLLABUS_LEAVES.filter((l) => l.subject === "408");
  const pointsOf = (leafId: string) => POINTS.filter((p) => p.leaf === leafId);

  const bank: Record<string, unknown>[] = [];
  const scoreMap = {
    map: {} as Record<string, string[]>,
    points: {} as Record<string, unknown>,
    at: iso(T0),
  };
  const difficulty: Record<string, number> = {};
  const q = (o: Record<string, unknown>) => {
    const id = uid("q");
    bank.push({
      id,
      paper: "",
      year: null,
      number: "",
      options: [],
      answer: "A",
      analysis: "略",
      score: null,
      topics: [],
      material: "",
      materialKey: "",
      hasFigure: false,
      images: [],
      source: "真题",
      createdAt: iso(T0),
      ...o,
    });
    return id;
  };

  // 数学一真题：10 年 × 6 题，题目标签用考点关键词和知识点名
  const mathIds: string[] = [];
  for (let y = 2015; y <= 2024; y++) {
    for (const [num, type, score] of [
      ["1", "单选", 5],
      ["2", "单选", 5],
      ["11", "填空", 5],
      ["17", "解答", 10],
      ["21", "解答", 12],
      ["22", "解答", 12],
    ] as const) {
      const leaf = pick(mathLeaves);
      const pts = pointsOf(leaf.id);
      const pt = pick(pts);
      const id = q({
        subject: "数学",
        paper: `${y} 数学一`,
        year: y,
        number: num,
        type,
        score,
        stem: `（合成题）关于${leaf.name}的${type}题，考到${pt.name}。`,
        topics: [pick(leaf.kw), pt.name],
      });
      mathIds.push(id);
      const r = rand();
      if (r < 0.35)
        scoreMap.points[id] = {
          tested: [pt.id, pick(pts).id],
          methods: [pick(pts).id],
          at: iso(T0),
        };
      else if (r < 0.55) scoreMap.map[id] = [leaf.id];
      else if (r < 0.58)
        scoreMap.points[id] = { tested: [], methods: [], empty: true, at: iso(T0) };
      if (rand() < 0.6) difficulty[id] = 1 + Math.floor(rand() * 5);
    }
  }
  // 408 真题
  const csIds: string[] = [];
  for (let y = 2019; y <= 2024; y++)
    for (const num of ["1", "12", "23", "41"]) {
      const leaf = pick(csLeaves);
      const id = q({
        subject: "408",
        paper: `${y} 408`,
        year: y,
        number: num,
        type: num === "41" ? "解答" : "单选",
        score: num === "41" ? 10 : 2,
        stem: `（合成题）${leaf.name}相关的题目。`,
        topics: [leaf.kw[0], leaf.kw[1] ?? leaf.name],
      });
      csIds.push(id);
      if (rand() < 0.5) scoreMap.map[id] = [leaf.id];
    }
  // 习题、AI 生成
  const exIds: string[] = [];
  for (let i = 0; i < 8; i++) {
    const leaf = pick(mathLeaves);
    exIds.push(
      q({
        subject: "数学",
        source: i < 6 ? "习题" : "AI生成",
        paper: i % 2 ? "某习题集·强化篇 第1章" : "某习题集·基础篇 第2章",
        book: "某习题集",
        number: String(i + 1),
        type: i % 3 ? "单选" : "解答",
        stem: `（合成习题）${leaf.name}练习。`,
        topics: [leaf.kw[0]],
      }),
    );
  }
  // 英语一真题：12 套（≥ 10 套时按题库统计词频），完形 + 一篇阅读 + 翻译
  const engIds: string[] = [];
  const engUnits: Record<string, unknown>[] = [];
  const passage = () => Array.from({ length: 120 }, () => pick(WORDS.slice(0, 1800))).join(" ");
  for (let y = 2013; y <= 2024; y++) {
    const paper = `${y} 英语一`;
    const cloze = `${paper}#完形`;
    const text1 = `${paper}#Text1`;
    engUnits.push({
      id: cloze,
      paper,
      year: y,
      key: "完形",
      directions: "Read the text.",
      translation: "译文",
      bookVocab: [],
    });
    engUnits.push({
      id: text1,
      paper,
      year: y,
      key: "Text1",
      directions: "",
      translation: "译文",
      bookVocab: [],
    });
    const clozeText = passage();
    const readText = passage();
    for (let k = 1; k <= 2; k++)
      engIds.push(
        q({
          subject: "英语",
          paper,
          year: y,
          number: String(k),
          type: "完形",
          part: "完形",
          score: 0.5,
          stem: `第 ${k} 空`,
          options: [
            { key: "A", text: pick(WORDS) },
            { key: "B", text: pick(WORDS) },
          ],
          topics: [k === 1 ? "词义辨析" : "逻辑关系"],
          material: clozeText,
          materialKey: cloze,
        }),
      );
    engIds.push(
      q({
        subject: "英语",
        paper,
        year: y,
        number: "21",
        type: "阅读",
        part: "Text1",
        score: 2,
        stem: "What can be learned from Paragraph 1?",
        options: [{ key: "A", text: pick(WORDS) }],
        topics: [pick(["细节题", "推理题", "主旨题"])],
        material: readText,
        materialKey: text1,
      }),
    );
    engIds.push(
      q({
        subject: "英语",
        paper,
        year: y,
        number: "46",
        type: "翻译",
        part: "翻译",
        score: 10,
        stem: "Translate.",
        topics: [],
      }),
    );
  }

  // ── 作答 ──
  const day = (k: number, h = 0) => T0 + k * DAY + h * 3600000;
  const ans = (choice: string) => ({ choice, text: "", hasImages: false });
  const attempts = [
    {
      id: "att-eng",
      mode: "english",
      subject: "英语",
      paper: "",
      title: "2024 英语一 Text 1",
      questionIds: engIds.slice(-8),
      minutes: 18,
      startedAt: iso(day(40)),
      status: "done",
      finishedAt: iso(day(40, 0.4)),
      elapsedSec: 1300,
      total: 10,
      got: 4,
      results: Object.fromEntries(
        engIds.slice(-8).map((id, i) => [
          id,
          {
            correct: i % 3 !== 0,
            score: i % 3 ? 2 : 0,
            max: 2,
            feedback: "",
            ...(i % 3 ? {} : { errorType: "偷换概念", diagnosis: "合成" }),
          },
        ]),
      ),
      answers: Object.fromEntries(
        engIds
          .slice(-8)
          .map((id, i) => [id, i === 7 ? { choice: "", text: "", hasImages: false } : ans("B")]),
      ),
    },
    {
      id: "att-math",
      mode: "full",
      subject: "数学",
      paper: "2020 数学一",
      title: "2020 数学一",
      questionIds: mathIds.slice(30, 36),
      minutes: 180,
      startedAt: iso(day(50)),
      status: "done",
      finishedAt: iso(day(50, 3)),
      results: Object.fromEntries(
        mathIds.slice(30, 36).map((id, i) => [
          id,
          {
            correct: i < 3 ? i !== 1 : null,
            score: i < 3 ? (i !== 1 ? 5 : 0) : [4, 12, 0][i - 3],
            max: i < 3 ? 5 : 12,
          },
        ]),
      ),
      answers: Object.fromEntries(
        mathIds
          .slice(30, 36)
          .map((id, i) => [
            id,
            i === 5
              ? { choice: "", text: "", hasImages: true }
              : { choice: i < 3 ? "A" : "", text: i < 3 ? "" : "过程", hasImages: false },
          ]),
      ),
    },
    {
      id: "att-doing",
      mode: "quick",
      subject: "408",
      paper: "",
      title: "快练",
      questionIds: csIds.slice(0, 4),
      minutes: 0,
      startedAt: iso(day(70)),
      status: "doing",
    },
  ];
  const chatA = "chat_fixture_a";
  const chatB = "chat_fixture_b"; // 会话文件不在（只在记录里出现）
  const chatOld = "chat_fixture_old";
  const bankLog = [
    {
      id: uid("bl"),
      qid: mathIds[3],
      at: iso(day(60, 1)),
      correct: false,
      score: 0,
      max: 10,
      source: "教学会话",
      chatId: chatA,
      answer: "不会",
      difficulty: 4,
    },
    {
      id: uid("bl"),
      qid: mathIds[3],
      at: iso(day(60, 1.2)),
      correct: true,
      score: 10,
      max: 10,
      source: "教学会话",
      chatId: chatA,
      answer: "会了",
      difficulty: 4,
    },
    {
      id: uid("bl"),
      qid: mathIds[7],
      at: iso(day(61, 2)),
      correct: true,
      score: 5,
      max: 5,
      source: "练习会话",
      chatId: chatA,
      answer: "A",
      hinted: true,
      pointIds: [POINTS[0]?.id, POINTS[1]?.id],
    },
    {
      id: uid("bl"),
      qid: mathIds[12],
      at: iso(day(65)),
      correct: true,
      score: 5,
      max: 5,
      source: "教学会话",
      chatId: chatB,
      answer: "B",
      difficulty: 2,
    },
    {
      id: uid("bl"),
      qid: csIds[2],
      at: iso(day(66)),
      correct: false,
      score: 0,
      max: 2,
      source: "教学会话",
      chatId: chatB,
      answer: "C",
    },
    {
      id: uid("bl"),
      qid: mathIds[3],
      at: iso(day(75)),
      correct: true,
      score: 10,
      max: 10,
      source: "练习会话",
      chatId: chatB,
      answer: "独立做对",
      difficulty: 4,
    },
  ];
  const limitLeaf = mathLeaves[3] as (typeof mathLeaves)[number];
  const qlog = [
    {
      id: uid("ql"),
      at: iso(day(60, 2)),
      chatId: chatA,
      subject: "数学",
      topic: limitLeaf.name,
      question: `改编：${limitLeaf.name}的一道小题，求参数。`,
      difficulty: 2,
      result: "独立做对",
      q: 1,
      note: "",
      src: "教学会话",
      pointIds: [pointsOf(limitLeaf.id)[0]?.id],
    },
    {
      id: uid("ql"),
      at: iso(day(60, 2.2)),
      chatId: chatA,
      subject: "数学",
      topic: limitLeaf.name,
      question: `改编：${limitLeaf.name}的一道小题，求参数。`,
      difficulty: 2,
      result: "提示后做对",
      q: 0.6,
      note: "重做同一题",
      src: "教学会话",
      pointIds: [],
    },
    {
      id: uid("ql"),
      at: iso(day(62)),
      chatId: chatA,
      subject: "数学",
      topic: "一道说不清考点的综合题",
      question: "设函数满足某个条件，求值。",
      difficulty: 3,
      result: "部分对",
      q: 0.5,
      note: "",
      src: "教学会话",
    },
    {
      id: uid("ql"),
      at: iso(day(63)),
      chatId: chatA,
      subject: "",
      topic: "进程同步 信号量",
      question: "用信号量实现互斥。",
      difficulty: 3,
      result: "做错",
      q: 0,
      note: "",
      src: "练习会话",
    },
    {
      id: uid("ql"),
      at: iso(day(76)),
      chatId: chatB,
      subject: "408",
      topic: "页表与地址转换",
      question: "逻辑地址转物理地址。",
      difficulty: 4,
      result: "独立做对",
      q: 1,
      note: "",
      src: "练习会话",
    },
  ];
  const card = (k: number, stab: number) => ({
    state: "review",
    due: iso(day(k + 7)),
    stability: stab,
    difficulty: 5,
    reps: 1,
    lapses: 0,
    last: iso(day(k)),
    lastRating: 3,
  });
  const mistakes = [
    // 题库题，同一会话里已经有 bankLog：不再单记一次做错
    {
      id: uid("mk"),
      subject: "数学",
      topic: "合成错题一",
      source: "教学会话",
      question: "题干",
      options: [],
      learnerAnswer: "不会",
      correctAnswer: "A",
      errorType: "概念不清",
      diagnosis: "合成",
      images: [],
      chatId: chatA,
      bankId: mathIds[3],
      card: card(61, 3),
      history: [{ at: iso(day(68)), rating: 3, correct: true, answer: "对了" }],
      archived: false,
      createdAt: iso(day(60, 1.1)),
      difficulty: 4,
    },
    // 题库题，粗心错，没有别的记录
    {
      id: uid("mk"),
      subject: "数学",
      topic: "合成错题二",
      source: "快练",
      question: "题干",
      options: [],
      learnerAnswer: "算错",
      correctAnswer: "B",
      errorType: "计算失误",
      diagnosis: "合成",
      images: [],
      chatId: null,
      bankId: mathIds[20],
      card: card(55, 3),
      history: [],
      archived: false,
      createdAt: iso(day(55)),
      difficulty: 3,
    },
    // 不在题库：重做做对、只有评分的重做
    {
      id: uid("mk"),
      subject: "数学",
      topic: limitLeaf.name,
      source: "学习模式",
      question: `${limitLeaf.name}：判断下面的说法。`,
      options: [
        { key: "A", text: "对" },
        { key: "B", text: "错" },
      ],
      learnerAnswer: "A",
      correctAnswer: "B",
      errorType: "审题错误",
      diagnosis: "合成",
      images: [],
      chatId: chatA,
      bankId: null,
      card: card(64, 15),
      history: [
        { at: iso(day(64)), rating: 4, correct: true, answer: "B" },
        { at: iso(day(72)), rating: 2 },
      ],
      archived: false,
      createdAt: iso(day(61)),
      difficulty: 2,
      pointIds: [pointsOf(limitLeaf.id)[1]?.id ?? ""],
    },
    {
      id: uid("mk"),
      subject: "408",
      topic: "TCP 拥塞控制",
      source: "测底",
      question: "慢开始门限减半之后……",
      options: [],
      learnerAnswer: "不知道",
      correctAnswer: "略",
      errorType: "知识盲区",
      diagnosis: "合成",
      images: [],
      chatId: chatB,
      bankId: null,
      card: null,
      history: [],
      archived: false,
      createdAt: iso(day(66, 1)),
    },
    // 旧版结算覆盖的会话：错题不单算
    {
      id: uid("mk"),
      subject: "数学",
      topic: "旧会话里的错题",
      source: "学习模式",
      question: "旧题干，很长很长的一句话。",
      options: [],
      learnerAnswer: "x",
      correctAnswer: "y",
      errorType: "其他",
      diagnosis: "",
      images: [],
      chatId: chatOld,
      bankId: null,
      card: null,
      history: [],
      archived: true,
      createdAt: iso(day(30)),
    },
  ];
  const settlements = [
    {
      id: uid("st"),
      chatId: chatOld,
      at: iso(day(30, 2)),
      settledAt: iso(day(30, 3)),
      by: "button",
      title: "旧会话",
      subject: "数学",
      summary: "合成",
      items: [
        {
          leaf: mathLeaves[0]?.id,
          kind: "practice",
          result: "基本会",
          q: 0.75,
          n: 12,
          note: "多数答对",
        },
        { leaf: mathLeaves[1]?.id, kind: "taught", result: "勉强", q: 0.4, n: 0, note: "只讲了" },
      ],
    },
    {
      id: uid("st"),
      v: 2,
      chatId: chatA,
      at: iso(day(62, 3)),
      settledAt: iso(day(62, 4)),
      by: "button",
      title: "带我复习极限",
      subject: "数学",
      summary: "合成",
      items: [
        {
          leaf: limitLeaf.id,
          kind: "practice",
          result: "勉强",
          q: 0.4,
          n: 3,
          level: 2,
          note: "",
          questions: [
            { text: `改编：${limitLeaf.name}的一道小题，求参数。`, q: 1, d: 2 },
            { text: "另一道没有逐题记录的题，用来检验结算按题计入。", q: 0, d: 3 },
            { text: "第三道题也没记录，做对了，难度一般。", q: 1, d: 2 },
          ],
        },
        {
          leaf: mathLeaves[5]?.id,
          kind: "practice",
          result: "没懂",
          q: 0.1,
          n: 2,
          level: 1,
          note: "",
        },
        { leaf: mathLeaves[6]?.id, kind: "taught", result: "基本会", q: 0.75, note: "" },
      ],
    },
  ];
  // 墨墨：300 个词，各种反馈和间隔
  const momoWords = WORDS.slice(0, 300).map((s, i) => {
    const first = day(i % 60);
    const last = first + (i % 9) * DAY;
    return {
      s,
      first: iso(first),
      last: i % 17 === 0 ? null : iso(last),
      next: iso(last + (1 + (i % 40)) * DAY),
      resp: ["FAMILIAR", "VAGUE", "FORGET", "FAMILIAR"][i % 4],
      n: 1 + (i % 7),
      stick: false,
    };
  });
  const vocab = ["mandate", "blaze", "curb"].map((w, i) => ({
    id: uid("v"),
    word: w,
    phonetic: "",
    pos: "n.",
    meaning: "合成",
    otherMeanings: "",
    collocations: "",
    contexts: [{ sentence: `A ${w} sentence.`, at: iso(day(40)) }],
    card: card(40 + i, 3.1262),
    createdAt: iso(day(40)),
  }));
  const chat = {
    id: chatA,
    title: "带我复习极限",
    createdAt: iso(day(60)),
    updatedAt: iso(day(62)),
    version: 1,
    tree: {
      nodes: [
        { id: "a", title: "等价替换" },
        { id: "b", title: "主项<br/>匹配" },
      ],
      edges: [{ from: "a", to: "b" }],
    },
    messages: [
      { id: "m1", role: "user", content: "带我复习极限", timestamp: day(60) },
      {
        role: "assistant",
        provider: "faux",
        model: "faux-1",
        usage: { input: 10, output: 20 },
        timestamp: day(60) + 1000,
        content: [
          { type: "thinking", thinking: "先测底" },
          { type: "text", text: "先做一道题。" },
          {
            type: "toolCall",
            id: "call1",
            name: "quiz",
            arguments: { question: "1+1=?", options: [{ label: "2", value: "two" }] },
          },
        ],
      },
      {
        id: "m3",
        role: "toolResult",
        toolCallId: "call1",
        toolName: "quiz",
        isError: false,
        timestamp: day(60) + 2000,
        content: [
          { type: "text", text: '{"answer":"two"}' },
          {
            type: "image",
            data: Buffer.from("fake-png").toString("base64"),
            mimeType: "image/png",
          },
        ],
      },
      {
        id: "m4",
        role: "custom",
        customType: "plan-block",
        content: "",
        display: true,
        details: { nodes: 2 },
        timestamp: day(60) + 3000,
      },
    ],
  };
  const settings = {
    examDate: "2027-12-18",
    vocabTarget: 5500,
    vaultPath: "/tmp/vault",
    momoToken: "fixture-token",
    models: [],
  };

  return {
    data: {
      bank,
      engUnits,
      scoreMap,
      difficulty: { map: difficulty, at: iso(T0) },
      attempts,
      bankLog,
      qlog,
      mistakes,
      settlements,
      coverage: [
        {
          pointId: POINTS[0]?.id,
          status: "独立做对",
          question: "题",
          chatId: chatA,
          at: iso(day(60)),
        },
      ],
      scoreHistory: { vocab: { "2026-11-01": 0.05, "2026-11-10": 0.06, "2026-11-19": 0.065 } },
      vocab,
      momo: {
        at: iso(day(80)),
        checkedAt: iso(day(80)),
        words: momoWords,
        progress: null,
        error: "",
      },
      dailyDone: { "2026-11-01": ["英语|每日 150 词"] },
      activity: [{ at: iso(day(40)), subject: "英语", minutes: 21, kind: "english" }],
      exportDrafts: {},
      settings,
    },
    chats: [chat],
  };
}

/** 写出合成数据目录：<root>/plugins/kaoyan/data/*.json + <root>/chats/*.json。 */
export function writeFixture(root = FIXTURE_ROOT) {
  const { data, chats } = buildFixture();
  rmSync(root, { recursive: true, force: true });
  const dir = join(root, "plugins/kaoyan/data");
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(root, "chats"), { recursive: true });
  const valueFiles = new Set([
    "scoreMap",
    "difficulty",
    "scoreHistory",
    "momo",
    "dailyDone",
    "exportDrafts",
    "settings",
  ]);
  for (const [name, v] of Object.entries(data))
    writeFileSync(
      join(dir, `${name}.json`),
      `${JSON.stringify(valueFiles.has(name) ? { version: 1, value: v } : { version: 1, items: v })}\n`,
    );
  for (const c of chats)
    writeFileSync(join(root, "chats", `${c.id}.json`), `${JSON.stringify(c)}\n`);
  return root;
}

// 直接运行：重新生成合成数据，并用本机的插件原引擎算出标准答案
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { originalEvaluate } = await import("./original.ts");
  const root = writeFixture();
  const plugin = process.argv[2] ?? join(homedir(), "claude/learnharness-kaoyan");
  const golden = originalEvaluate(plugin, join(root, "plugins/kaoyan/data"), FIXTURE_AT);
  writeFileSync(GOLDEN_FILE, `${JSON.stringify({ at: iso(FIXTURE_AT), ...golden }, null, 1)}\n`);
  console.log(
    `合成数据：${root}\n标准答案：总分 ${golden.total}，证据 ${golden.obs} 条 → ${GOLDEN_FILE}`,
  );
}
