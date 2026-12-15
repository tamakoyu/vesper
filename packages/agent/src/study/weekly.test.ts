import { POINTS } from "@vesper/core";
import { migrate, openDatabase, SettingsRepo } from "@vesper/db";
import type { ModelService } from "@vesper/models";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  effortBetween,
  finishStudyLog,
  quietDays,
  saveTimeItems,
  startStudyLog,
  timeItems,
  todayEffort,
} from "./effort.ts";
import * as llm from "./llm.ts";
import {
  abandonSet,
  correctItem,
  createSet,
  type Draft,
  getSet,
  recentSets,
  saveDraft,
  submitSet,
} from "./practice.ts";
import {
  applyAdjustments,
  createKickoff,
  createWeekly,
  scopeOf,
  submitWords,
  weeklyReview,
  weeklyWords,
  weekStartFor,
} from "./weekly.ts";

const week = "2026-12-14";
const now = new Date("2026-12-20T12:00:00"),
  at = now.getTime();
const day = 86400000;
const det = "数学/线性代数/行列式",
  mat = "数学/线性代数/矩阵",
  ds = "408/数据结构",
  rank = `${mat}/矩阵的秩`,
  seq = `${ds}/线性表/顺序表`,
  chain = `${ds}/线性表/链表`,
  queue = `${ds}/栈、队列和数组/队列`;
const first = `${det}/行列式的概念与性质`,
  second = `${det}/行列式的计算与展开`;
let database: ReturnType<typeof openDatabase>, sqlite: typeof database.sqlite;
const deps = () => ({ settings: new SettingsRepo(database.db), models: {} as ModelService });
beforeEach(() => {
  database = openDatabase(":memory:");
  sqlite = database.sqlite;
  migrate(sqlite);
});
afterEach(() => {
  database.close();
  vi.restoreAllMocks();
});

function question(id: string, point: string, level = 1, pattern?: string) {
  const subject = point.split("/")[0] ?? "数学";
  const detail = POINTS.find((p) => p.leaf === point)?.id;
  if (!detail) throw new Error(point);
  sqlite
    .prepare(
      "INSERT INTO questions(id,subject,source,type,stem,answer,options) VALUES(?,?,'习题','单选','合成题','A',?)",
    )
    .run(
      id,
      subject,
      JSON.stringify([
        { key: "A", text: "甲" },
        { key: "B", text: "乙" },
      ]),
    );
  sqlite
    .prepare(
      "INSERT INTO question_difficulty(question_id,level,standard,at,by) VALUES(?,?,1,1,'user')",
    )
    .run(id, level);
  sqlite
    .prepare(
      "INSERT INTO question_labels(question_id,part,tested,methods,pattern_id,status,version,at) VALUES(?,'',?,'[]',?,'已复核',1,1)",
    )
    .run(id, JSON.stringify([detail]), pattern ?? null);
}
function event(id: string, result: string, when: number) {
  sqlite
    .prepare("INSERT INTO answer_events(id,question_id,result,at,context) VALUES(?,?,?,?,'quick')")
    .run(id + when, id, result, when);
}
function coverage(p: string, when: number) {
  sqlite
    .prepare("INSERT INTO coverage(id,point_id,status,at) VALUES(?,?,'taught',?)")
    .run(p + when, p, when);
}
const draft = (answers: Draft["answers"] = {}): Draft => ({ answers, elapsedSec: 120, ink: {} });
const submit = (id: string, d: Draft) =>
  submitSet(database, deps(), id, d, { now: () => at + 120000 });
const start = (planTexts = ["行列式"]) => createWeekly(sqlite, { planTexts, now });

it("六种真实写法按章和考点匹配，未匹配的短语原样返回", () => {
  expect(scopeOf("第一章 行列式（2）（视频 41min）")).toEqual({
    chapters: [det],
    points: [],
    unmatched: [],
  });
  expect(scopeOf("第二章-第五节 矩阵的秩（1）（2）")).toEqual({
    chapters: [],
    points: [rank],
    unmatched: [],
  });
  expect(scopeOf("数据结构 第 2 章 线性表：顺序表课后题")).toEqual({
    chapters: [`${ds}/线性表`],
    points: [seq],
    unmatched: [],
  });
  expect(scopeOf("数据结构 第 3 章 队列：循环队列的判空和判满")).toEqual({
    chapters: [],
    points: [queue],
    unmatched: [],
  });
  expect(
    scopeOf(
      "周日小测：高数一元函数积分学＋线代行列式＋数据结构绪论、顺序表＋英语阅读 1 篇＋单词 20 个",
    ),
  ).toEqual({
    chapters: ["数学/高等数学/一元函数积分学", det, `${ds}/基本概念与算法分析`],
    points: [seq],
    unmatched: [],
  });
  expect(scopeOf("周日小测：高数常微分方程＋线代矩阵＋数据结构链表、栈")).toEqual({
    chapters: ["数学/高等数学/常微分方程", mat],
    points: [chain, `${ds}/栈、队列和数组/栈`],
    unmatched: [],
  });
  expect(scopeOf("线代矩阵＋虚构范围").unmatched).toEqual(["虚构范围"]);
});

it("同考法换题、旧知识、当周范围和整篇阅读，各档不足时补齐，整周复用", () => {
  for (let i = 0; i < 4; i++) question(`fresh${i}`, i < 2 ? first : second);
  for (let i = 0; i < 2; i++) {
    question(`pattern${i}`, `${mat}/矩阵运算`, 2, "同考法");
    question(`old${i}`, rank, 2);
  }
  question("wrong", first, 1, "同考法");
  event("wrong", "wrong", at - day);
  coverage(rank, at - 14 * day);
  for (let i = 0; i < 6; i++)
    question(`cs${i}`, i < 3 ? seq : chain, i === 5 ? 5 : i === 4 ? 4 : 2);
  question("bad", seq);
  sqlite.exec("UPDATE questions SET answer='Z' WHERE id='bad'");
  question(" recent", chain);
  event(" recent", "correct", at - day);
  for (const year of [2020, 2016, 2014]) {
    sqlite
      .prepare(
        "INSERT INTO materials(id,subject,key,kind,body) VALUES(?,'英语',?,'阅读','合成材料')",
      )
      .run(String(year), String(year));
    for (const n of [2, 1])
      sqlite
        .prepare(`INSERT INTO questions(id,subject,source,type,stem,answer,options,material_id,year,material_ord)
     VALUES(?,'英语','真题','阅读','合成题',?,'[{"key":"A","text":"甲"}]',?,?,?)`)
        .run(`${year}-${n}`, year === 2014 && n === 2 ? "" : "A", String(year), year, n);
  }
  const id = start(["周日小测：线代行列式＋数据结构线性表"]);
  const set = getSet(sqlite, id);
  expect(set).toMatchObject({ subject: "综合", mode: "weekly", minutes: 66 });
  // 同一档里随机取，比的是每一档各取了哪些
  const picked = set.questions.map((q) => q.id);
  expect(picked.slice(0, 2).sort()).toEqual(["pattern0", "pattern1"]);
  expect(picked.slice(2, 4).sort()).toEqual(["old0", "old1"]);
  expect(picked.slice(4, 8).sort()).toEqual(["fresh0", "fresh1", "fresh2", "fresh3"]);
  expect(picked.slice(8, 13).sort()).toEqual(["cs0", "cs1", "cs2", "cs3", "cs4"]);
  expect(picked.slice(13)).toEqual(["2016-1", "2016-2"]);
  expect(set.questions[0]?.answer).toBeUndefined();
  expect(recentSets(sqlite)).toEqual([]);
  expect(start()).toBe(id);
  abandonSet(sqlite, id);
  expect(start()).toBe(id);
  expect(weekStartFor(sqlite, new Date("2026-12-21T09:00:00"))).toBe(week);
  expect(todayEffort(sqlite, now).pending).toHaveLength(1);
});

it("小测行优先，限制同考点三道，周一补交的作答计入上周", async () => {
  for (let i = 0; i < 5; i++) question(`a${i}`, first);
  question("b", rank);
  question("c", seq);
  coverage(seq, at - day);
  const opts = {
    planTexts: ["矩阵", "周日小测：线代行列式"],
    now: new Date("2026-12-21T09:00:00"),
  };
  const id = createWeekly(sqlite, opts);
  const picked = getSet(sqlite, id).questions.map((q) => q.id);
  expect(picked).toHaveLength(3);
  expect(picked.every((q) => q.startsWith("a"))).toBe(true);
  await submitSet(database, deps(), id, draft({ [picked[0] as string]: { choice: "A" } }), {
    now: () => opts.now.getTime(),
  });
  expect(weekStartFor(sqlite, opts.now)).toBe("2026-12-21");
  expect(getSet(sqlite, id).weekStart).toBe(week);
  expect(weeklyReview(sqlite, week, opts.now).effort.数学?.independent).toBe(1);
  expect(() => start()).toThrow("已经交卷");
});

it("复盘按不同日期判独立做对，保留把握，补弱优先，过期建议拒绝", async () => {
  question("a", first);
  question("b", second);
  question("c", rank);
  question("d", chain);
  question("e", seq);
  event("a", "correct", at - 5 * day);
  event("a", "correct", at - 5 * day + 1);
  event("c", "hinted", at - 4 * day);
  event("d", "correct", at - 6 * day);
  event("d", "correct", at - 4 * day);
  coverage(queue, at - day);
  const id = start(["矩阵的秩", "行列式", "数据结构线性表"]);
  const d = draft({
    a: { choice: "A", confident: false },
    b: { confident: true },
    c: { choice: "A" },
    d: {},
    e: { confident: true },
  });
  saveDraft(sqlite, id, d);
  expect(getSet(sqlite, id).draft?.answers.a?.confident).toBe(false);
  await submit(id, d);
  const r = weeklyReview(sqlite, week, new Date(at + 121000));
  expect(r.previous).toBeNull();
  expect(r.quiz.subjects.数学).toMatchObject({ correct: 2, total: 3, elapsedSec: 72 });
  expect(r.quiz.lucky.map((q) => q.id)).toEqual(["a"]);
  expect(r.quiz.overconfident.map((q) => q.id)).toEqual(["b", "e"]);
  expect(Object.fromEntries(r.points.map((p) => [p.id, p.status]))).toMatchObject({
    [first]: "solid",
    [second]: "weak",
    [rank]: "shaky",
    [chain]: "shaky",
    [queue]: "untested",
  });
  expect(r.adjustments).toHaveLength(3);
  expect(r.adjustments[0]?.tasks).toHaveLength(4);
  expect(r.adjustments[0]?.tasks[0]).toEqual({
    date: "2026-12-21",
    subject: "数学",
    text: "补弱 20 分钟：行列式的计算与展开",
  });
  expect(r.adjustments[1]?.tasks[0]?.date).toBe("2026-12-23");
  expect(r.effort.数学?.target).toBe(630);
  expect(
    sqlite
      .prepare("SELECT DISTINCT context,source_label FROM answer_events WHERE set_id=?")
      .all(id),
  ).toEqual([{ context: "quick", source_label: "周日小测" }]);
  const ids = r.adjustments.map((a) => a.id);
  await correctItem(database, id, "b", "correct", at + 122000);
  expect(() => applyAdjustments(sqlite, week, ids, now)).toThrow("刷新");
  expect(weeklyReview(sqlite, week, now).appliedAt).toBeNull();
  const next = weeklyReview(sqlite, week, now).adjustments.map((a) => a.id);
  expect(applyAdjustments(sqlite, week, next, now)).toEqual({ applied: next });
  expect(() => applyAdjustments(sqlite, week, [], now)).toThrow("已确认");
});

it("抽查固定 20 词，空白也要释义，一次批改，失败后可自判且旧请求不会覆盖", async () => {
  question("a", first);
  const id = start();
  await submit(id, draft());
  const ins = sqlite.prepare(
    "INSERT INTO momo_words(spelling,study_count,last_study) VALUES(?,1,?)",
  );
  for (let n = 0; n < 25; n++) ins.run(`word${n}`, at - day);
  ins.run("expired", at - 8 * day);
  const quiz = weeklyWords(sqlite, week);
  expect(quiz.words).toHaveLength(20);
  expect(quiz.words.some((w) => w.word === "expired")).toBe(false);
  sqlite.exec("DELETE FROM momo_words");
  expect(weeklyWords(sqlite, week)).toEqual(quiz);
  const words = quiz.words.map(({ word }, i) => ({ word, meaning: i ? "" : "含义" }));
  const ask = vi.spyOn(llm, "askJson").mockResolvedValue({ items: [] });
  expect((await submitWords(sqlite, week, words, deps())).graded).toBe(false);
  expect(ask).toHaveBeenCalledTimes(1);
  expect(ask.mock.calls[0]?.[1]).toMatchObject({
    slot: "cheap",
    text: JSON.stringify(words),
  });
  const pending = submitWords(sqlite, week, words, deps());
  await submitWords(
    sqlite,
    week,
    words.map((w) => ({ ...w, correct: true })),
    deps(),
  );
  await expect(pending).rejects.toThrow("已更新");
  expect(weeklyReview(sqlite, week, now).words).toEqual({ total: 20, correct: 1 });
});

it("组卷、停表、交卷中途异常均回滚，允许重试，纠正双向同步验证状态", async () => {
  question("a", first);
  question("b", second, 2);
  question("c", first, 3);
  sqlite.exec(
    "CREATE TRIGGER fail BEFORE INSERT ON weekly_reviews BEGIN SELECT RAISE(ABORT,'注入失败'); END",
  );
  expect(() => start()).toThrow("注入失败");
  expect(sqlite.prepare("SELECT id FROM practice_sets").all()).toEqual([]);
  const log = startStudyLog(sqlite, "数学", "行列式", new Date(at - 100000));
  expect(() => startStudyLog(sqlite, "408", "队列", now)).toThrow("进行中");
  sqlite.exec(
    "CREATE TRIGGER fail2 BEFORE UPDATE OF set_id ON study_logs BEGIN SELECT RAISE(ABORT,'停表失败'); END",
  );
  expect(() => finishStudyLog(sqlite, log, true, now)).toThrow("停表失败");
  expect(todayEffort(sqlite, now).running?.id).toBe(log);
  expect(sqlite.prepare("SELECT id FROM practice_sets").all()).toEqual([]);
  sqlite.exec("DROP TRIGGER fail2");
  const id = finishStudyLog(sqlite, log, true, now).setId as string;
  expect(() => finishStudyLog(sqlite, log, true, now)).toThrow("已结束");
  expect(todayEffort(sqlite, now).checks).toHaveLength(1);
  sqlite.exec(
    "CREATE TRIGGER fail3 BEFORE UPDATE OF submitted_at ON practice_sets BEGIN SELECT RAISE(ABORT,'交卷失败'); END",
  );
  const d = draft({ a: { choice: "A" } });
  await expect(submit(id, d)).rejects.toThrow("交卷失败");
  expect(sqlite.prepare("SELECT id FROM mistakes").all()).toEqual([]);
  expect(sqlite.prepare("SELECT id FROM answer_events").all()).toEqual([]);
  sqlite.exec("DROP TRIGGER fail3");
  await submit(id, d);
  const status = () => sqlite.prepare("SELECT status FROM study_logs").get()?.status;
  expect(status()).toBe("unverified");
  await correctItem(database, id, "b", "correct", at + 121000);
  expect(status()).toBe("verified");
  expect(getSet(sqlite, id).checkStatus).toBe("verified");
  await correctItem(database, id, "a", "wrong", at + 122000);
  expect(status()).toBe("unverified");
  expect(sqlite.prepare("SELECT DISTINCT context,source_label FROM answer_events").all()).toEqual([
    { context: "quick", source_label: "确认题" },
  ]);
  const english = startStudyLog(sqlite, "英语", "背词", now);
  expect(finishStudyLog(sqlite, english, true, now)).toEqual({ setId: null });
});

it("起步先按计划取最低档，再找最近错题，最后取全库最低档", async () => {
  question("a", first, 2);
  question("b", second, 3);
  question("c", seq);
  event("b", "wrong", at - day);
  const id = createKickoff(sqlite, { text: "行列式", now });
  expect(getSet(sqlite, id).questions[0]?.id).toBe("a");
  expect(getSet(sqlite, createKickoff(sqlite, { now })).questions[0]?.id).toBe("b");
  await submit(id, draft());
  expect(
    sqlite.prepare("SELECT source_label FROM answer_events WHERE set_id=?").get(id)?.source_label,
  ).toBe("热身");
  expect(recentSets(sqlite)).toEqual([]);
});

it("跨年午夜按天切，主支线共用验证，按题数分科，排除放弃、墨墨不抵消安静天数", () => {
  const t = new Date("2027-01-01T00:00:00").getTime();
  const from = "2026-12-31",
    to = "2027-01-01";
  question("a", first);
  question("b", seq);
  sqlite.exec(`INSERT INTO sessions(id,title,parent_id,subject,updated_at) VALUES ('s','主',NULL,'数学',1),('br','支','s','英语',1),('x','无',NULL,NULL,1);
 INSERT INTO study_time(id,session_id,started_at,ended_at,seconds) VALUES ('a','s',${t - 60000},${t + 60000},80),('b','x',${t},${t + 10000},10);
 INSERT INTO answer_events(id,question_id,result,context,at,session_id) VALUES('e','a','wrong','quick',${t + 1000},'br');
 INSERT INTO activity(id,kind,at,subject,minutes) VALUES('r','redo',${t + 120000},'408',2);
 INSERT INTO momo_days VALUES ('2027-01-01',10,10,90),('2027-01-03',10,10,60);`);
  const log = startStudyLog(sqlite, "英语", "听课", new Date(t - 7200000));
  finishStudyLog(sqlite, log, false, new Date(t + 7200000));
  for (const minutes of [0, 1, 2]) {
    const id = createSet(
      sqlite,
      { mode: "quick", subject: "综合", minutes, title: "合成", ids: ["a", "b"] },
      t - 30000,
    );
    if (minutes === 2) abandonSet(sqlite, id);
    else
      sqlite
        .prepare(
          `UPDATE practice_sets SET status='submitted',submitted_at=?,result='{"elapsedSec":9000}' WHERE id=?`,
        )
        .run(t + 30000, id);
  }
  const days = effortBetween(sqlite, from, to);
  expect(days).toEqual({
    [from]: {
      数学: { verified: 480, unverified: 40 },
      "408": { verified: 480, unverified: 0 },
      英语: { verified: 0, unverified: 3600 },
    },
    [to]: {
      数学: { verified: 520, unverified: 0 },
      "408": { verified: 600, unverified: 0 },
      英语: { verified: 90, unverified: 3600 },
      其他: { verified: 0, unverified: 10 },
    },
  });
  expect(effortBetween(sqlite, to, to)[to]).toEqual(days[to]);
  expect(quietDays(sqlite, new Date(t + 2 * day))).toBe(2);
  expect(todayEffort(sqlite, new Date(t)).items).toEqual([
    { name: "数学", minutes: 90, ...days[to]?.数学 },
    { name: "408", minutes: 60, ...days[to]?.["408"] },
    { name: "英语", minutes: 30, ...days[to]?.英语 },
  ]);
  expect(todayEffort(sqlite, new Date(t + 2 * day)).items.map((i) => i.minutes)).toEqual([
    90, 60, 30,
  ]);
});

it("结算、覆盖、作答三种来源取并集，没有题时不创建空周测", () => {
  expect(() => start([])).toThrow("没有符合条件的题");
  expect(sqlite.prepare("SELECT * FROM weekly_reviews").all()).toEqual([]);
  question("a", first);
  question("b", rank);
  question("c", chain);
  question("d", seq);
  coverage(first, at - day);
  sqlite.exec("INSERT INTO sessions(id,title,updated_at) VALUES('s','合成',1)");
  sqlite
    .prepare(
      `INSERT INTO settlements(id,session_id,"by",items,covers_up_to,settled_at) VALUES('st','s','user',?,?,?)`,
    )
    .run(JSON.stringify([{ leaf: rank }]), at - day, at - day);
  event("d", "correct", at - day);
  sqlite.prepare("UPDATE answer_events SET point_ids=?").run(JSON.stringify([chain]));
  expect(
    getSet(sqlite, start([]))
      .questions.map((q) => q.id)
      .sort(),
  ).toEqual(["a", "b", "c"]);
});

it("章之间均分；带没学过内容的题和近年真题排在最后", () => {
  for (let i = 0; i < 9; i++)
    question(`m${i}`, [rank, `${mat}/矩阵运算`, `${mat}/分块矩阵`][i % 3] as string);
  for (let i = 0; i < 3; i++) question(`d${i}`, first);
  question("混着特征值", second);
  // 标注以 question_labels 为准
  const eigen = POINTS.find((p) => p.leaf.endsWith("/特征值与特征向量"))?.id;
  sqlite
    .prepare(
      "UPDATE question_labels SET tested=json_insert(tested,'$[#]',?) WHERE question_id='混着特征值'",
    )
    .run(eigen as string);
  question("近年", second);
  sqlite.exec("UPDATE questions SET year=2024 WHERE id='近年'");
  const ids = getSet(sqlite, start(["周日小测：线代行列式＋线代矩阵"])).questions.map((q) => q.id);
  expect(ids).toHaveLength(8);
  expect(ids.filter((q) => q.startsWith("d"))).toHaveLength(3);
  expect(ids).not.toContain("混着特征值");
});

it("课表里的节名对到考点，不落到整章", () => {
  for (const [text, points] of [
    ["第二章-第一节 矩阵的概念及其运算（2）（3）（视频 22＋41min）", [`${mat}/矩阵运算`]],
    ["第二章-第二节 伴随矩阵和逆矩阵（1）（2）（视频 25＋26min）", [`${mat}/逆矩阵与伴随矩阵`]],
    ["第二章-第三节 分块矩阵（1）（2）（视频 26＋28min）", [`${mat}/分块矩阵`]],
    ["第二章-第四节 矩阵的初等变换（1）（2）（视频 31＋36min）", [`${mat}/初等变换与初等矩阵`]],
    ["第二章-第五节 矩阵的秩（1）（2）（视频 16＋36min）", [rank]],
  ] as const)
    expect(scopeOf(text, "数学"), text).toMatchObject({ chapters: [], points });
});

it("有周测之前的那个周日不用补；冒号后面只在这一章里找", () => {
  const monday = new Date("2026-12-21T09:00:00");
  expect(weekStartFor(sqlite, monday)).toBe(week);
  sqlite.exec(
    "INSERT INTO settings(key,value,updated_at) VALUES('weekly.since','\"2026-12-21\"',1)",
  );
  expect(weekStartFor(sqlite, monday)).toBe("2026-12-21");
  expect(scopeOf("数据结构 第 2 章 线性表：顺序表的插入、删除、查找")).toMatchObject({
    chapters: [`${ds}/线性表`],
    points: [seq],
  });
});

it("不足六成顺延，六成到八成只补弱，下一周能读上周的数字", async () => {
  for (let i = 0; i < 5; i++) {
    question(`m${i}`, i < 3 ? first : second);
    question(`c${i}`, i < 3 ? seq : chain);
  }
  const texts = ["行列式", "数据结构线性表"];
  const id = start(texts);
  const answers: Draft["answers"] = { m4: { confident: true } };
  await submit(id, draft(answers));
  const review = () => weeklyReview(sqlite, week, new Date(at + 130000));
  expect(review().adjustments.map((a) => a.shift)).toEqual([
    { subject: "数学", days: 2 },
    { subject: "408", days: 1 },
    undefined,
  ]);
  expect(review().adjustments[0]?.tasks[0]?.text).toBe("补弱：行列式的计算与展开（同考法 5 题）");
  for (const q of ["m0", "m1", "m2", "c0", "c1", "c2"])
    await correctItem(database, id, q, "correct", at + 122000);
  expect(
    review()
      .adjustments.slice(0, 2)
      .map((a) => [a.shift, a.tasks.length]),
  ).toEqual([
    [undefined, 4],
    [undefined, 2],
  ]);
  // 正好 80% 算过关，不再安排补弱
  await correctItem(database, id, "c3", "correct", at + 123000);
  expect(review().adjustments.some((a) => a.text.startsWith("408 "))).toBe(false);
  const next = new Date(at + 7 * day);
  const id2 = createWeekly(sqlite, { planTexts: texts, now: next });
  await submitSet(database, deps(), id2, draft(), { now: () => next.getTime() });
  expect(weeklyReview(sqlite, "2026-12-21", next).previous?.quiz).toEqual(review().quiz);
});

it("复盘只剩到期、未验证、没测过时按优先级排，任务都在下周", async () => {
  question("a", first);
  for (let i = 0; i < 10; i++) {
    const q = `due${i}`;
    question(q, seq);
    sqlite
      .prepare(`INSERT INTO mistakes(id,question_id,state,due,stability,fsrs_difficulty,created_at)
    VALUES(?,?,'new',?,1,1,?)`)
      .run(q, q, at - 5 * day, at - 7 * day);
  }
  const log = startStudyLog(sqlite, "数学", "行列式", new Date(at - 3600000));
  finishStudyLog(sqlite, log, false, now);
  const id = start();
  await submit(id, draft({ a: { choice: "A" } }));
  const r = weeklyReview(sqlite, week, new Date(at + 120000));
  expect(r.mistakes).toEqual({ due: 10, overdueDays: 5 });
  expect(r.adjustments.map((a) => a.tasks.length)).toEqual([5, 0, 1]);
  expect(r.adjustments[0]?.tasks.at(-1)?.date).toBe("2026-12-25");
  expect(r.adjustments[1]?.text).toBe("看完书先做两道题确认，再结束专注");
  expect(r.adjustments[2]?.tasks[0]).toEqual({
    subject: "数学",
    date: "2026-12-22",
    text: "先测再学：行列式的计算与展开 2 题",
  });
});

it("模型返回有效释义只保存一次，两个交卷请求只写一条作答", async () => {
  question("a", first);
  const id = start();
  const requests = await Promise.allSettled([submit(id, draft()), submit(id, draft())]);
  expect(requests.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(sqlite.prepare("SELECT count(*) n FROM answer_events").get()?.n).toBe(1);
  sqlite
    .prepare("INSERT INTO momo_words(spelling,study_count,last_study) VALUES('orange',1,?)")
    .run(at);
  const ask = vi
    .spyOn(llm, "askJson")
    .mockResolvedValue({ items: [{ word: "orange", correct: true, definition: "橙子" }] });
  const answers = [{ word: "orange", meaning: "橙" }];
  const quiz = await submitWords(sqlite, week, answers, deps());
  expect(quiz).toEqual({
    graded: true,
    words: [{ word: "orange", meaning: "橙", correct: true, definition: "橙子" }],
  });
  expect(await submitWords(sqlite, week, answers, deps())).toEqual(quiz);
  expect(ask).toHaveBeenCalledTimes(1);
});

it("空白词保留释义但始终算错，改判只改该词并同步复盘", async () => {
  question("a", first);
  await submit(start(), draft());
  for (const word of ["orange", "pear"])
    sqlite
      .prepare("INSERT INTO momo_words(spelling,study_count,last_study) VALUES(?,1,?)")
      .run(word, at);
  const answers = weeklyWords(sqlite, week).words.map(({ word }) => ({
    word,
    meaning: word === "pear" ? "" : "橙",
  }));
  const ask = vi.spyOn(llm, "askJson").mockResolvedValue({
    items: answers.map(({ word }) => ({
      word,
      correct: true,
      definition: word === "pear" ? "梨" : "橙子",
    })),
  });
  const result = await submitWords(sqlite, week, answers, deps());
  expect(result.words.find((x) => x.word === "pear")).toMatchObject({
    definition: "梨",
    correct: false,
  });
  const change = { word: "orange", meaning: "橙", correct: false, definition: "篡改" };
  const corrected = await submitWords(sqlite, week, [change], deps());
  expect(corrected.words.find((x) => x.word === "orange")).toMatchObject({
    definition: "橙子",
    correct: false,
  });
  expect(weeklyReview(sqlite, week, now).words).toEqual({ correct: 0, total: 2 });
  await submitWords(
    sqlite,
    week,
    [
      { ...change, correct: true },
      { word: "pear", meaning: "", correct: true },
    ],
    deps(),
  );
  expect(weeklyReview(sqlite, week, now).words.correct).toBe(1);
  await expect(submitWords(sqlite, week, [{ ...change, meaning: "别的" }], deps())).rejects.toThrow(
    "更新",
  );
  expect(ask).toHaveBeenCalledTimes(1);
});

it("计时内容认不出考点时，出口题退到本周计划的范围", () => {
  question("x", first);
  question("y", second);
  const log = startStudyLog(sqlite, "数学", "数学", new Date(at - 60000));
  expect(finishStudyLog(sqlite, log, true, now).setId).toBeNull();
  const again = startStudyLog(sqlite, "数学", "数学", new Date(at));
  const { setId } = finishStudyLog(sqlite, again, true, new Date(at + 60000), [
    "数学第一章 行列式（2）",
    "408数据结构 第 2 章 线性表",
  ]);
  expect(getSet(sqlite, setId as string).questions).toHaveLength(2);
});

it.each([
  { old: undefined, minutes: [90, 60, 30] },
  { old: { 数学: 101, "408": 52, 英语: 31 }, minutes: [101, 52, 31] },
  { old: { 数学: 0, "408": 0, 英语: 0 }, minutes: [0, 0, 0] },
  { old: { 数学: 1440, 英语: 0 }, minutes: [600, 60, 0] },
])("首次读取按原界面顺序迁移 $old，周日照常使用，之后只读新键", async ({ old, minutes }) => {
  const { settings } = deps();
  if (old) await settings.set("study.targets", old);
  const expected = ["数学", "408", "英语"].map((name, i) => ({ name, minutes: minutes[i] }));
  expect(todayEffort(sqlite, now).items).toEqual(
    expected.map((item) => ({
      ...item,
      verified: 0,
      unverified: 0,
    })),
  );
  expect(await settings.get("study.timeItems")).toEqual(expected);
  expect(await settings.get("study.targets")).toEqual(old);
  await settings.set("study.targets", { 数学: 1 });
  expect(timeItems(sqlite)).toEqual(expected);
});

it("自定义项目按名称归集，改名和删除不迁移记录，复盘保留旧时间并计算七天目标", async () => {
  question("a", first);
  question("b", second);
  const items = [
    { name: "专业课", minutes: 0 },
    { name: "数学", minutes: 600 },
  ];
  saveTimeItems(sqlite, items);
  const id = startStudyLog(sqlite, "专业课", "行列式", new Date(at - 600000));
  expect(() => saveTimeItems(sqlite, [{ name: "数学", minutes: 60 }])).toThrow("请先停止");
  expect(timeItems(sqlite)).toEqual(items);
  expect(finishStudyLog(sqlite, id, true, now, ["行列式"])).toEqual({ setId: null });
  expect(todayEffort(sqlite, now).items[0]).toEqual({ ...items[0], verified: 0, unverified: 600 });
  expect(todayEffort(sqlite, now).checks).toEqual([]);
  saveTimeItems(sqlite, [{ name: "政治", minutes: 25 }]);
  expect(todayEffort(sqlite, now).items).toEqual([
    { name: "政治", minutes: 25, verified: 0, unverified: 0 },
  ]);
  expect(() => startStudyLog(sqlite, "专业课", "专业课", now)).toThrow("现有的专注项目");
  await submit(start(), draft());
  const { effort } = weeklyReview(sqlite, week, new Date(at + 121000));
  expect(effort.专业课).toMatchObject({ target: 0, unverified: 10 });
  expect(effort.政治?.target).toBe(175);
  saveTimeItems(sqlite, items);
  expect(todayEffort(sqlite, now).items[0]?.unverified).toBe(600);
});

it("保存遇到并发改动或数据库失败，不留下部分更新", () => {
  const base = timeItems(sqlite);
  const items = [{ name: "政治", minutes: 60 }];
  saveTimeItems(sqlite, items, base);
  expect(() => saveTimeItems(sqlite, base, base)).toThrow("别处改过了");
  sqlite.exec(
    "CREATE TRIGGER fail BEFORE UPDATE ON settings BEGIN SELECT RAISE(ABORT,'写入失败'); END",
  );
  expect(() => saveTimeItems(sqlite, base, items)).toThrow("写入失败");
  expect(timeItems(sqlite)).toEqual(items);
});
