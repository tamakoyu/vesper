import {
  type Context,
  fauxToolCall as call,
  type FauxContentBlock,
  fauxText,
} from "@earendil-works/pi-ai";
import { exactPoints, type StudyMode } from "@vesper/core";
import type { Database } from "@vesper/db";

const scenarios = [
  ["演示行列式", "learn"],
  ["演示求导", "refresh"],
  ["演示已会", "refresh"],
  ["演示极值", "challenge"],
  ["演示换元", "practice"],
  ["演示配方", "explain"],
  ["演示批改", "paper-review"],
  ["演示插卷", "learn"],
  ["演示续学", "learn"],
  ["演示出错", "learn"],
] as const;
const point = (name: string) => exactPoints("数学", [name]).map((p) => p.id);
const determinant = point("行列式的概念");
const method = point("定积分的换元法");
const derivative = point("复合函数求导");

/** 仅在指定的演示库内生成单点独立做对记录，由真实的历史证据判断掌握程度。 */
export function seedKnownReview(database: Database) {
  for (const id of derivative) {
    const key = `demo-known-review:${id}`;
    if (database.sqlite.prepare("SELECT 1 FROM questions WHERE id=?").get(key)) continue;
    database.sqlite
      .prepare(
        "INSERT INTO questions(id,subject,source,type,stem,answer) VALUES (?,'数学','自编','填空','求 (x+1)² 在 x=1 处的导数。','4')",
      )
      .run(key);
    database.sqlite
      .prepare(
        "INSERT INTO answer_events(id,question_id,at,result,context,point_ids,difficulty,answer_text) VALUES (?,?,?,'correct','quick',?,3,'4')",
      )
      .run(crypto.randomUUID(), key, Date.now() - 1000, JSON.stringify([id]));
  }
}

function propose(mode: StudyMode) {
  const practice = mode === "practice";
  const [title, ids] = (
    {
      learn: ["行列式", determinant],
      refresh: ["复合函数求导", derivative],
      challenge: ["参数与极值", []],
      practice: ["定积分的换元法", method],
      explain: ["配方求最小值", []],
      "paper-review": ["导数小测", []],
    } satisfies Record<StudyMode, [string, string[]]>
  )[mode];
  const topics = ["二阶行列式", "三阶行列式", "排列与逆序数", "按定义展开", "行列互换", "行变换"];
  const goals =
    mode === "learn"
      ? topics
      : mode === "refresh"
        ? ["外层求导", "内层求导", "连乘", "代入"]
        : practice
          ? Array.from({ length: 10 }, (_, i) => `换元练习 ${i + 1}`)
          : [title];
  return call("propose_study", {
    mode,
    title,
    recommended: "solid",
    reason: "先掌握关键步骤，再独立完成。",
    units: goals.map((goal, i) => ({
      id: `u${i + 1}`,
      kind: practice ? "question" : "lesson",
      goal,
      pointIds: ids,
      materials: ["原话"],
      required: [],
      optional: [],
      completion: "能独立说明关键步骤",
      additions: practice
        ? {
            intro: "直接换元，练熟基本公式",
            solid: "加上换限和符号判断",
            deep: "自己找代换，处理多步计算",
            advanced: "混合分部积分与对称换元",
          }
        : {
            intro: "看懂原理，跟着算一遍",
            solid: "独立完成一道同类题",
            deep: "换一种题面，辨别相近方法",
            advanced: "把几种方法用在一道综合题里",
          },
      ...(practice ? { exercise: { type: "blank" } } : {}),
    })),
  });
}
function grade() {
  const data = [
    ["x² 在 2 处", "4", "4", "correct", "代入正确"],
    ["x³ 在 2 处", "6", "12", "wrong", "幂次少写了一次"],
    ["(x+1)² 在 1 处", "$2(x+1)$，先求外层导数再乘以内层导数，最后代入", "4", "partial", "未代入"],
    ["x⁴ 在 2 处", "16", "32", "wrong", "幂次少写了一次"],
  ] as const;
  return call("log_paper", {
    title: "导数小测",
    subject: "数学",
    rows: data.map(([expr, answer, correct, result, note], i) => ({
      no: String(i + 1),
      type: i === 2 ? "解答" : "填空",
      stem: `求 ${expr} 的导数`,
      point: "幂函数与复合函数求导",
      answer,
      correct,
      ...(i === 2 ? {} : { score: i ? 0 : 5 }),
      maxScore: i === 2 ? 10 : 5,
      result,
      difficulty: 2,
      note,
    })),
  });
}
const ask = (stem: string, answer: string, extra: Record<string, unknown> = {}) =>
  call("ask_question", { subject: "数学", type: "填空", stem, answer, difficulty: 2, ...extra });
const settle = () => call("set_phase", { phase: "settle", reason: "讲评完毕" });
const failed = new Set<number>();

// 每次只为当前会话生成一步，不向多个窗口共用的假模型队列预塞下一轮。
export function studyDemo(context: Context): FauxContentBlock[] | undefined {
  const users = context.messages.filter((m) => m.role === "user");
  const visible = users.map((m) =>
    typeof m.content === "string"
      ? m.content
      : m.content.map((p) => (p.type === "text" ? p.text : "")).join("\n"),
  );
  const first = visible[0] ?? "";
  const scenario = scenarios.find(([key]) => first.includes(key));
  if (!scenario) return;
  const [name, mode] = scenario;
  const last = visible.at(-1) ?? "";
  const step = context.messages.at(-1);
  const calls = context.messages.flatMap((m) =>
    m.role === "assistant" ? m.content.filter((p) => p.type === "toolCall").map((p) => p.name) : [],
  );
  if (step?.role === "toolResult" && step.isError)
    return [fauxText("演示工具未完成，请查看工具记录。")];
  if (name === "演示出错" && !calls.length) {
    const key = users[0]?.timestamp ?? 0;
    if (!failed.has(key)) {
      failed.add(key);
      throw new Error("未能读取笔记");
    }
  }
  const paper = mode === "paper-review" || visible.some((s) => s.includes("批改新试卷"));
  if (paper && !calls.includes("log_paper")) return [grade()];
  if (!calls.length) return [propose(mode)];
  if (name === "演示已会" && calls.includes("next_probe") && calls.includes("ask_question")) {
    if (calls.includes("set_phase")) {
      if (context.tools?.some((t) => t.name === "ask_question")) {
        if (!calls.includes("plan_update"))
          return [call("plan_update", { nodeId: "u1", status: "doing" })];
        return [fauxText("对 (x+5)² 求导，外层导数是 2(x+5)，再乘内层导数 1。代入 x=1 得 12。")];
      }
      return [fauxText("摸底结束，复合函数求导的作答已记录。")];
    }
    const only = context.systemPrompt?.includes("只测不讲，收尾只报告");
    return [call("set_phase", { phase: only ? "settle" : "teach", reason: "复合函数求导已测完" })];
  }
  if (step?.role === "toolResult" && step.toolName === "set_phase") return [fauxText("讲评结束。")];
  if (paper && !last.includes("接回原进度") && !last.includes("【续学】")) {
    return [
      fauxText(
        "求幂函数的导数，指数放到前面，再把指数减一。比如 x³ 的导数是 3x²，代入 x=2 得 12。",
      ),
      settle(),
    ];
  }
  if (last.includes("【结算】") || calls.includes("ask_question"))
    return [fauxText("把刚才的关键步骤连起来，再检查一次结果。")];
  switch (mode) {
    case "learn": {
      const prose = fauxText(
        "二阶行列式等于主对角线两数的积减去副对角线两数的积。例如两积分别为 8 和 3，行列式就是 5。",
      );
      if (
        (name === "演示插卷" || name === "演示续学") &&
        !paper &&
        !last.includes("【继续】") &&
        !last.includes("【续学】")
      )
        return [step?.role === "assistant" ? fauxText("相减时注意顺序。") : prose];
      return [
        prose,
        ask("主、副对角线乘积分别为 7、4，行列式等于多少？", "3", {
          pointIds: determinant,
          step: true,
        }),
      ];
    }
    case "refresh":
      return !calls.includes("next_probe") && context.tools?.some((t) => t.name === "next_probe")
        ? [call("next_probe", {})]
        : [
            ...(name === "演示已会" && calls.includes("next_probe")
              ? []
              : [fauxText("对复合函数求导，先求外层导数，再乘内层导数。")]),
            ask("求 (x+5)² 在 x=1 处的导数。", "12", { pointIds: derivative }),
          ];
    case "challenge":
      return !calls.includes("next_question")
        ? [call("next_question", { type: "填空", difficulty: 4 })]
        : [ask("设 0<a<1，求 x³−3ax 在 [0,1] 上的最小值。", "-2a^(3/2)", { difficulty: 4 })];
    case "practice":
      return !calls.includes("next_question")
        ? [call("next_question", { methodId: method[0] ?? "", type: "填空" })]
        : [ask("令 u=x²，求 ∫₀¹ 2x exp(x²) dx。", "e-1", { pointIds: method })];
    case "explain":
      return [
        fauxText(
          "把一次项系数除以二，得到 −3。配方得 f(x)=(x−3)²+2，平方非负，所以 x=3 时最小值为 2。",
        ),
        ask("用配方求 x²−8x+19 的最小值。", "3"),
      ];
  }
}
