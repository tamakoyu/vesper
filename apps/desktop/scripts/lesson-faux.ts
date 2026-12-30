import { readArrangement, studySummary } from "../../../packages/agent/src/index.ts";
import { widgetSync } from "../../../packages/agent/src/widgets.ts";
import { exactPoints } from "../../../packages/core/src/index.ts";
import type { Database } from "../../../packages/db/src/index.ts";
import type { ModelService } from "../../../packages/models/src/index.ts";
import { determinants, type Lesson, matrix, matrixQuestion, script } from "./lesson-cases.ts";
import { fauxReplies } from "./replay-model.ts";

const matrixTeaching = [
  "对角阵只有主对角线上允许出现非零数。做加法和数乘时只改对应位置的元素，非对角元仍然是零。",
  "矩阵相乘时，用左矩阵的一行与右矩阵的一列逐项相乘再相加。方阵的平方也按这个规则，不能每项直接平方。",
  "转置把第 i 行第 j 列送到第 j 行第 i 列，行列式的值不变。同阶方阵乘积的行列式等于两个行列式的积。",
  "方阵行列式非零才有逆。对角阵求逆时，只需把每个非零的对角元换成它的倒数，乘回来就是单位阵。",
  "二阶矩阵求伴随矩阵时，交换两个主对角元，再把副对角元变号。也可把原矩阵与单位阵并排，用初等行变换求逆。",
  "在单位阵上做一次初等行变换就得到初等矩阵。用它左乘别的矩阵，相当于对那个矩阵做同样的行变换。",
];
const teaching = [
  "二阶行列式等于主对角线乘积减副对角线乘积。例如两积为 7 和 3，结果是 4。",
  "交换两行会让行列式变号。交换一次把 7 变成 −7，再交换一次恢复原值。",
  "沿第一行展开，各项用元素乘代数余子式相加，符号从正号开始交替。",
];

// 每次模型请求重新读实际进度，不预先假设测底次数、待学顺序、单元编号或题卡 id。
export function fauxLesson(
  models: ModelService,
  database: Database,
  name: Lesson,
  session: () => string,
) {
  const { call, reply, prose } = fauxReplies();
  const { mode } = script(name);
  const db = database.sqlite;
  const phase = (phase: string) => reply(call("set_phase", { phase, reason: "按本节进度继续" }));
  const ask = (
    stem: string,
    answer: string,
    pointIds: string[],
    extra: Record<string, unknown> = {},
  ) =>
    call("ask_question", {
      subject: "数学",
      type: "填空",
      difficulty: 2,
      stem,
      answer,
      pointIds,
      ...extra,
    });
  const update = (nodeId: string, status: string) => call("plan_update", { nodeId, status });
  function proposal() {
    if (mode === "paper-review")
      return reply(
        call("log_paper", {
          title: "幂函数求导",
          subject: "数学",
          rows: [3, 4, 2].map((n, i) => ({
            no: String(i + 1),
            type: "填空",
            point: "幂函数求导",
            stem: `求 x^${n} 在 2 处的导数`,
            answer: String(n * 2),
            correct: String(n * 2 ** (n - 1)),
            score: i === 2 ? 5 : 0,
            maxScore: 5,
            result: i === 2 ? "correct" : "wrong",
            difficulty: 1,
            note: i === 2 ? "正确" : "幂次未按指数减一",
            ...(i === 2 ? {} : { errorType: "概念不清", diagnosis: "幂次未按指数减一" }),
          })),
        }),
      );
    const length =
      mode === "refresh"
        ? 6
        : mode === "practice" || name === "L3" || name === "L4"
          ? 3
          : mode === "explain"
            ? 1
            : 2;
    const units = Array.from({ length }, (_, i) => {
      const points =
        mode === "learn"
          ? determinants.slice(i, i + 1)
          : mode === "refresh"
            ? matrix.slice(2 * i, 2 * i + 2)
            : mode === "practice"
              ? exactPoints("数学", ["定积分的换元法"])
              : [];
      const base = {
        id: `u${i + 1}`,
        goal:
          mode === "practice"
            ? (["识别换元关系", "三次幂换元", "四次幂换元"][i] ?? "换元")
            : mode === "challenge"
              ? i
                ? "比较区间端点"
                : "识别含参驻点"
              : points.map((p) => p.name).join("、") || "配方法",
        completion: "能独立完成计算",
        required: [],
      };
      if (mode === "learn")
        return {
          ...base,
          points: points.map((p) => p.id),
          levels: ["判断运算顺序", "独立进行计算", "辨析错误", "迁移应用"],
          // L4 第一单元含推导，后两项只做性质与展开的直接应用。
          effort: name === "L3" ? 3 : name === "L4" ? (i === 0 ? 3 : 1) : 2,
        };
      return {
        ...base,
        kind: mode === "practice" ? "question" : "lesson",
        pointIds: points.map((p) => p.id),
        optional: [],
        materials: ["原话"],
        additions: { intro: "识别条件", solid: "独立计算", deep: "辨析错误", advanced: "综合应用" },
        ...(mode === "practice"
          ? {
              exercise: {
                type: i === 0 ? "multi" : "blank",
                ...(i === 1 ? { retest: "blank" } : {}),
              },
            }
          : {}),
      };
    });
    return reply(
      call("propose_study", {
        mode,
        title: mode === "learn" ? "行列式" : mode === "refresh" ? "矩阵" : "独立训练",
        recommended: "solid",
        reason: "按已学基础安排",
        units,
      }),
    );
  }
  function* lesson() {
    yield proposal();
    const id = session();
    const current = () => {
      const a = readArrangement(database, id);
      if (!a?.confirmed) throw new Error("假模型未读到已确认安排");
      return a;
    };
    const last = () => {
      const row = db
        .prepare(
          "SELECT id FROM widgets WHERE session_id=? AND question_id IS NOT NULL ORDER BY rowid DESC LIMIT 1",
        )
        .get(id);
      return row && widgetSync(database, String(row.id));
    };
    const select = function* (probe: boolean, fallback?: ReturnType<typeof ask>, feedback = "") {
      yield reply(
        ...(feedback ? [prose(feedback)] : []),
        call(probe ? "next_probe" : "next_question", {}),
      );
      const row = db
        .prepare(
          "SELECT parts FROM messages WHERE session_id=? AND role='tool' ORDER BY seq DESC LIMIT 1",
        )
        .get(id);
      const result = JSON.parse(String(row?.parts)).at(-1);
      if (result.isError) throw new Error(result.output);
      const offer = JSON.parse(result.output);
      if (offer.收尾 || offer.测底结束) return false;
      const original = offer.候选题?.[0];
      if (original) yield reply(call("open_question", { id: original.id }));
      else if (probe) {
        const point = offer.下一个点.id;
        const q = matrixQuestion(
          matrix.findIndex((p) => p.id === point),
          13,
        );
        yield reply(ask(q.stem, q.answer, [point]));
      } else if (fallback) yield reply(fallback);
      else throw new Error("缺少练习题");
      return true;
    };
    function* grade() {
      const w = last();
      if (w?.state?.pending)
        yield reply(
          call("grade_answer", { widgetId: w.id, result: "correct", feedback: "结果与步骤一致。" }),
        );
    }
    if (current().levels[current().selected].probe.count) {
      while (yield* select(true)) {
        yield* grade();
        if (name === "R4" || name === "R5") break;
      }
      if (["R1", "R4", "R5", "R3"].includes(name)) yield phase("settle");
      if (name !== "R3" && name !== "R5") yield phase("teach");
    }
    while (db.prepare("SELECT phase FROM sessions WHERE id=?").get(id)?.phase !== "settle") {
      const a = current();
      if (!a.active) {
        const next = a.levels[a.selected].now[0];
        yield next ? reply(update(next, "doing")) : phase("settle");
        continue;
      }
      const key = a.active;
      const i = a.units.findIndex((u) => u.id === key);
      const ids = a.units[i]?.pointIds ?? [];
      const done = update(key, "done");
      switch (mode) {
        case "refresh": {
          const q = matrixQuestion(i * 2, 11);
          yield* select(
            false,
            ask(q.stem, q.answer, ids.slice(0, 1)),
            name === "R2" ? "先独立做一道。" : (matrixTeaching[i] ?? ""),
          );
          yield* grade();
          yield reply(...(name === "R2" ? [prose(matrixTeaching[i] ?? "")] : []), done);
          break;
        }
        case "learn": {
          if (name === "L2" && i === 0) {
            yield reply(
              prose(teaching[0] ?? ""),
              ask("主对角线两数为 2 和 3，积是多少？", "6", ids, { step: true }),
            );
            yield reply(
              prose(
                "先找到左上和右下的数 2、3，相乘得 2×3=6。这个积写在减号前。减号后面才写另外一条对角线的乘积。",
              ),
              ask("主对角线两数为 4 和 2，积是多少？", "A", ids, {
                step: true,
                type: "单选",
                options: [
                  { key: "A", text: "8" },
                  { key: "B", text: "6" },
                ],
              }),
            );
            yield reply(ask("主、副对角线乘积依次为 8 和 3，求行列式。", "5", ids));
            yield reply(
              prose(
                "写下主对角线乘积 8，再减副对角线乘积 3，得到 8−3=5。两项不能交换顺序，否则会把正负号写反。",
              ),
              ask("主、副对角线乘积为 11、4，求行列式。", "7", ids, { retest: true }),
            );
          } else {
            const q = [
              ["主、副对角线乘积依次为 9 和 2，求行列式。", "7"],
              ["行列式为 5，交换两行后是多少？", "-5"],
              ["按第一行展开，元素与代数余子式乘积依次为 3、2、4，求和。", "9"],
            ][i];
            yield reply(prose(teaching[i] ?? ""), ask(q?.[0] ?? "", q?.[1] ?? "", ids));
          }
          yield* grade();
          yield reply(done);
          break;
        }
        case "challenge": {
          const q = (n: number, retest = false) =>
            ask(
              `a>0，求 x³−3a²x 在 [0,${n}a] 上的最小值。`,
              (n === 1 ? "导数为 3(x²−a²)，区间上递减。" : "导数为 3(x²−a²)，先减后增。") +
                "在 a 处最小，值为 −2a³。",
              [],
              { type: "解答", difficulty: 4, retest },
            );
          if (i === 0) {
            yield reply(
              ask("a>0，求 x³−3a²x 在 [0,3a] 上的最小值。", "A", [], {
                type: "单选",
                difficulty: 4,
                options: [
                  { key: "A", text: "−2a³" },
                  { key: "B", text: "0" },
                ],
              }),
            );
            yield reply(
              prose(
                "只看端点会遗漏驻点。导数为 3(x²−a²)，在 a 处由负变正，故最小值是 −2a³。把驻点代回原式即可验证。",
              ),
              q(1, true),
            );
          } else yield reply(q(2));
          yield* grade();
          yield reply(done);
          break;
        }
        case "practice": {
          const integral = (n: number, ret = false) =>
            ask(`求 ∫₀¹ ${n}x^${n - 1} exp(x^${n}) dx。`, "e−1", ids, {
              ...(ret ? { retest: true } : {}),
            });
          yield* select(
            false,
            i === 0
              ? ask("对 ∫₀¹ 2x exp(x²) dx 令 u=x²，选出正确说法。", "AC", ids, {
                  type: "多选",
                  options: [
                    { key: "A", text: "du=2x dx" },
                    { key: "B", text: "上限变为 2" },
                    { key: "C", text: "结果为 e−1" },
                  ],
                })
              : integral(i + 2),
          );
          if (i === 1)
            yield reply(
              prose(
                "令 u=x³，微分是 3x² dx，换元后上下限仍为 0 和 1，求原函数得到 exp(u)，上限减下限，积分为 e−1。",
              ),
              integral(5, true),
            );
          yield reply(done);
          break;
        }
        case "explain": {
          const explain = prose(
            "把 −6 除以 2 得 −3，配成 (x−3)²+2。平方非负，故 x=3 时最小值为 2。",
          );
          if (name === "E1") {
            yield reply(explain, ask("求 x²−8x+19 的最小值。", "3", []));
            yield reply(
              prose(
                "一次项系数 −8 除以 2 得 −4。将 19 拆为 16+3，合并得 (x−4)²+3，故 x=4 时取最小值 3。",
              ),
              update(key, "weak"),
            );
          } else yield reply(explain, done);
          break;
        }
        case "paper-review":
          yield reply(
            prose(
              "第 1、2 题都把幂次写成了一次。求导时指数减一，分别得到 3x² 和 4x³，代入 2 得 12 和 32。",
            ),
            done,
          );
      }
    }
    const s = studySummary(database, id)?.stats;
    yield reply(
      prose(
        name === "P1"
          ? `答对 ${s?.correct}/${s?.denominator}，正确率约 67%，另复验 ${s?.retests} 题。`
          : name === "R3"
            ? `掌握分布 ${JSON.stringify(s?.mastery)}，缺口 ${s?.gaps?.join("、")}，未测 ${s?.untested?.join("、")}。`
            : name === "R5"
              ? "今天先到这里，下次从矩阵的概念与线性运算继续。"
              : "本节到这里。",
      ),
    );
  }
  const replies = lesson();
  models.scriptFaux(
    Array.from({ length: 480 }, () => () => {
      const result = replies.next();
      if (result.done) throw new Error("假模型脚本用尽");
      return result.value;
    }),
  );
}
