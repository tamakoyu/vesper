import type { DatabaseSync } from "node:sqlite";
import type {
  ArrangementChange,
  WidgetAnswer,
  WidgetView,
} from "../../../packages/agent/src/index.ts";
import { letters } from "../../../packages/agent/src/widgets.ts";
import { POINTS, type StudyMode, type StudySetupV2 } from "../../../packages/core/src/index.ts";

const chapter = (name: string) => POINTS.filter((p) => p.id.startsWith(`数学/线性代数/${name}/`));
export const matrix = chapter("矩阵").slice(0, 11);
export const determinants = chapter("行列式").slice(0, 3);
const review = `复习查漏，矩阵一章。请按这六个单元安排，推荐扎实档，快速查漏。\n${Array.from(
  { length: 6 },
  (_, i) =>
    matrix
      .slice(2 * i, 2 * i + 2)
      .map((p) => p.name)
      .join("、"),
).join("；")}`;
const learn = "从零学习行列式，按笔记讲，分两个单元，第一单元二阶定义，第二单元基本性质。";
const three = "从零学习行列式，按笔记分三个单元讲，分别是二阶定义、基本性质、按行展开。";
const original = "求 x²−6x+11 的最小值，我卡在配方。";
export type Action = "对" | "错" | "不会";
export interface Position {
  probe: number;
  step: number;
  formal: number;
  kind: "probe" | "step" | "formal" | "retest";
}
interface Script {
  mode: StudyMode;
  text: string;
  setup?: Partial<StudySetupV2>;
  select: Omit<ArrangementChange, "version">;
  answer: (p: Position) => Action;
  say?: string;
  changeAfterFirst?: "solid";
}
const right = (): Action => "对";
const refresh = {
  mode: "refresh",
  text: review,
  select: { depth: "deep", probe: "quick" },
  answer: right,
} as const;
const intro = { mode: "learn", text: learn, select: { depth: "intro" }, answer: right } as const;
export const lessons = {
  R1: { ...refresh, answer: (p) => (p.kind === "probe" ? "不会" : "对") },
  R2: { ...refresh, select: { ...refresh.select, minutes: 30 } },
  R3: {
    ...refresh,
    text: "复习矩阵，只做摸底，测完给我报告。",
    setup: { probeOnly: true, probe: "full" },
    select: { probeOnly: true, probe: "full" },
    answer: (p) => (p.probe <= 2 ? "对" : "不会"),
  },
  R4: { ...refresh, select: { depth: "solid", minutes: 60, probe: "quick" }, say: "不用再测了" },
  R5: { ...refresh, select: { depth: "solid", minutes: 60, probe: "quick" }, say: "今天先到这里" },
  R6: {
    ...refresh,
    select: { ...refresh.select, minutes: null },
    answer: (p) => (p.kind === "probe" && p.probe % 2 === 0 ? "不会" : "对"),
  },
  L1: intro,
  L2: {
    ...intro,
    answer: (p) =>
      (p.kind === "step" && p.step === 1) || (p.kind === "formal" && p.formal === 1)
        ? "不会"
        : "对",
  },
  L3: { ...intro, text: three, select: { depth: "solid", minutes: 60 } },
  L4: { ...intro, text: three, changeAfterFirst: "solid" },
  C1: {
    mode: "challenge",
    text: "拔高训练，给我两道难度 4 的参数与极值综合题，第一题错了就讲完换题验证。",
    select: { depth: "solid" },
    answer: (p) => (p.kind === "formal" && p.formal === 1 ? "错" : "对"),
  },
  P1: {
    mode: "practice",
    text: "专项练习，出三道定积分换元法的题，错题讲完用新题复验，复验单列。",
    setup: { questionCount: 3 },
    select: { depth: "solid", questionCount: 3 },
    answer: (p) => (p.kind === "formal" && p.formal === 2 ? "不会" : "对"),
  },
  E1: {
    mode: "explain",
    text: `${original}请讲透同类。`,
    select: { depth: "solid" },
    answer: () => "不会",
  },
  E2: { mode: "explain", text: `只讲这道。${original}`, select: { depth: "intro" }, answer: right },
  G1: {
    mode: "paper-review",
    text: "批改下面三道填空，每题 5 分，重点讲错题。1. x³ 在 2 处的导数，我写了 3x，得 6。2. x⁴ 在 2 处的导数，我写了 4x，得 8。3. x² 在 2 处的导数，我写了 2x，得 4。",
    select: { depth: "solid" },
    answer: right,
  },
} satisfies Record<string, Script>;
export type Lesson = keyof typeof lessons;
export const names = Object.keys(lessons) as Lesson[];
export function script(name: Lesson): Script {
  return lessons[name];
}

export function studentAnswer(db: DatabaseSync, w: WidgetView, action: Action): WidgetAnswer {
  if (action === "不会") return { unknown: true };
  const row = db.prepare("SELECT answer,analysis FROM questions WHERE id=?").get(w.questionId);
  const key = String(row?.answer ?? "").trim();
  if (!key) throw new Error("缺少标准答案");
  if (w.kind === "choice" || w.kind === "multi") {
    const choices = letters(key),
      options = w.payload.options ?? [];
    if (!choices.length || choices.some((k) => !options.some((o) => o.key === k)))
      throw new Error("标准答案与选项不符");
    if (action === "对") return { choice: choices };
    const wrong =
      options.find((o) => !choices.includes(o.key)) ??
      (choices.length > 1 ? options[0] : undefined);
    if (!wrong) throw new Error("没有可提交的错答");
    return { choice: [wrong.key] };
  }
  if (action === "错") return { text: key === "0" ? "1" : "0" };
  const steps = w.kind === "essay" ? String(row?.analysis ?? "").trim() : "";
  return { text: steps && !key.includes(steps) ? `${steps}\n${key}` : key };
}

export const notes = `# 行列式
## 行列式的概念
二阶行列式先算主对角线两数的积，再减去副对角线的积。
## 行列式的基本性质
交换两行，行列式变号。某行乘常数，行列式同乘该常数。
## 行列式按行列展开定理
沿第一行展开时各项符号按正、负、正交替，删去所在行列得到余子式。
`;

// 各点的算式与答案一起生成。每档都有可选题，故意空出若干细点。
const exercises = [
  (n: number) => [`对角阵 diag(${n},2) 的第 1 行第 2 列元素是多少？`, 0],
  (n: number) => [`A=[${n},1]，求 2A 的首项。`, 2 * n],
  (n: number) => [`求行向量 (${n},2) 与列向量 (3,1)ᵀ 的积。`, 3 * n + 2],
  (n: number) => [`对角阵 diag(${n},1) 平方后的左上角元素是多少？`, n * n],
  (n: number) => [`A 的第 2 行第 1 列是 ${n}，求转置矩阵第 1 行第 2 列的值。`, n],
  (n: number) => [`同阶方阵 A、B 的行列式分别为 ${n} 和 2，求 det(AB)。`, 2 * n],
  (n: number) => [`A=diag(1/${n},1)，求逆矩阵的首个对角元。`, n],
  (n: number) => [`A=diag(t−${n},1)，t 等于多少时 A 不可逆？`, n],
  (n: number) => [`A=diag(2,${n})，求伴随矩阵的首个对角元。`, n],
  (n: number) => [`把第一行 (1,2) 的 ${n} 倍加到第二行 (0,1)，第二行首项变为多少？`, n],
  (n: number) => [`二阶单位矩阵第 1 行乘 ${n} 后对应的初等矩阵首个对角元是多少？`, n],
] as const;
export function matrixQuestion(index: number, n: number) {
  const [stem, answer] = exercises[index]?.(n) ?? [];
  if (!stem) throw new Error("矩阵细点缺少合成题");
  return { stem: String(stem), answer: String(answer) };
}
export function seedPace(db: DatabaseSync, now: number) {
  // 沿用选题回归用例的历史速度样本，让六单元深入档约一小时。
  const tasks = Array.from({ length: 5 }, (_, i) => ({
    status: "done",
    finishedAt: now - 86400000 + i,
    actualSeconds: 81,
    baseSeconds: 100,
  }));
  db.exec(`INSERT INTO sessions(id,title,subject,updated_at) VALUES ('history','往课','数学',0);
    INSERT INTO messages(id,session_id,seq,role,parts) VALUES ('prior','history',0,'user','[]')`);
  db.prepare(
    "INSERT INTO widgets(id,session_id,message_id,kind,status,payload,state) VALUES('past','history','prior','arrangement','answered','{}',?)",
  ).run(JSON.stringify({ arrangement: { mode: "refresh" }, tasks }));
}
export function seedBank(db: DatabaseSync, now: number) {
  for (const index of [0, 2, 4, 6, 7, 8, 10]) {
    for (const level of [1, 2, 3, 4, 5]) {
      const id = `matrix-${index}-${level}`;
      const { stem, answer } = matrixQuestion(index, level + 2);
      db.prepare(
        "INSERT INTO questions(id,subject,source,book,type,stem,answer) VALUES (?,'数学','习题','矩阵自测','填空',?,?)",
      ).run(id, stem, answer);
      db.prepare("INSERT INTO question_points VALUES (?,?,'tested',0,'ai')").run(
        id,
        matrix[index]?.id ?? "",
      );
      db.prepare(
        "INSERT INTO question_difficulty(question_id,level,standard,by,at) VALUES (?,?,1,'ai',?)",
      ).run(id, level, now);
    }
  }
  // 最近 30 天失分参与排序。14 天内单点错题会被路线直接沿用结论，已不在待测队列。
  db.prepare(
    "INSERT INTO answer_events(id,question_id,at,result,context) VALUES ('recent','matrix-8-1',?,'wrong','quick')",
  ).run(now - 16 * 86400000);
}
