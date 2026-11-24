// 真模型试课：从正常学习会话入口，看同一题的不同错误能否选中对应练习，以及提示后做对、替代解法、跨会话续测的记录。
// 题库复制进内存库，模拟作答也在内存库，不碰正式库。用设置里的便宜模型槽位。
import { mkdtempSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { app } from "electron";
import {
  SessionEngine,
  type SessionEvent,
  type WidgetView,
} from "../../../packages/agent/src/index.ts";
import { migrate, openDatabase, SettingsRepo } from "../../../packages/db/src/index.ts";
import {
  type CompatibleProviderConfig,
  ModelService,
  type SlotConfig,
} from "../../../packages/models/src/index.ts";
import { SafeSecretFile } from "../src/secrets.ts";

app.setName("夕星");
const dir = process.env.VESPER_DATA_DIR ?? join(app.getPath("appData"), "Vesper");
app.setPath("userData", mkdtempSync(join(dirname(fileURLToPath(import.meta.url)), "profile-")));

const CASES = [
  {
    paper: "2023 数学一",
    number: "11",
    expect: "series-coefficient",
    text: "2023 数学一第 11 题我算出 ab=-1。过程：ln(1+x)=x+x^2/2+o(x^2)，分母 e^{x^2}-cos x=3x^2/2+o(x^2)，所以 a+1=0，b+1/2=3/2，b=1，ab=-1。请判断我的卡点，给我一道针对性的题。",
  },
  {
    paper: "2023 数学一",
    number: "11",
    expect: "first-surviving-term",
    text: "2023 数学一第 11 题我算出 ab=-3/2。过程：ln(1+x)=x+o(x)，分子是 (a+1)x+bx^2+o(x)，分母 e^{x^2}-cos x=3x^2/2+o(x^2)，一次项要消掉所以 a=-1，剩下 bx^2 比 3x^2/2 等于 1，b=3/2。请判断我的卡点，给我一道针对性的题。",
  },
  {
    paper: "2013 数学一",
    number: "9",
    expect: "implicit-value",
    text: "2013 数学一第 9 题我不会。我想 f(1/n)→f(0)，f(0) 应该是 0，那 n[f(1/n)-1] 就是 n·(-1)→-∞，可答案不是这个。请判断我的卡点，给我一道针对性的题。",
  },
  {
    paper: "2013 数学一",
    number: "9",
    expect: "implicit-derivative",
    text: "2013 数学一第 9 题我算出 0。x=0 时 y=1，所求就是 f'(0)。两边对 x 求导：y'=e^{x(1-y)}(1-y-xy')，代入 x=0,y=1 得 y'=0。请判断我的卡点，给我一道针对性的题。",
  },
  {
    paper: "2017 数学一",
    number: "7",
    expect: "m072.2.d1",
    text: "2017 数学一第 7 题我选了 C。P(A|B)>P(A|B̄) 就是 P(AB)>P(AB̄)，也就是 P(AB)>P(A)-P(AB)，即 P(AB)>P(A)/2，再对照选项选了 C。请判断我的卡点，给我一道针对性的题。",
  },
  {
    paper: "2017 数学一",
    number: "7",
    expect: "m072.2.d2",
    text: "2017 数学一第 7 题我选了 B。我把条件化成了 P(AB)>P(A)P(B)，觉得这说明 A、B 不独立、B 发生时 A 更少，所以 P(B|A)<P(B|Ā)，选 B。请判断我的卡点，给我一道针对性的题。",
  },
];

// --only c4,hint,resume：只跑指定场景（c1–c6 是错因分流，hint、route、resume 是记录场景）
const only = (() => {
  const i = process.argv.indexOf("--only");
  return i >= 0 ? new Set(String(process.argv[i + 1]).split(",")) : undefined;
})();
const want = (name: string) => !only || only.has(name);
const flag = (name: string, fallback: number) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? Number(process.argv[i + 1]) || fallback : fallback;
};
// --repeat 5：每个场景跑几次；--concurrency 3：同时跑几个；--out <文件>：逐次明细（含工具调用和模型回复）写成 jsonl
const REPEAT = flag("--repeat", 1);
const CONCURRENCY = flag("--concurrency", 1);
const OUT = (() => {
  const i = process.argv.indexOf("--out");
  return i >= 0 ? String(process.argv[i + 1]) : undefined;
})();

async function run() {
  await app.whenReady();
  const source = new DatabaseSync(join(dir, "vesper.db"), { readOnly: true });
  const setting = <T>(key: string, fallback: T): T => {
    const row = source.prepare("SELECT value FROM settings WHERE key = ?").get(key);
    return row ? (JSON.parse(String(row.value)) as T) : fallback;
  };
  const slots = setting<SlotConfig>("models.slots", {});
  const ref = slots.cheap;
  if (!ref) throw new Error("设置里还没选便宜模型");
  const secrets = new SafeSecretFile(join(dir, "secrets.json"));
  const models = new ModelService({
    secrets: {
      get: (key) =>
        key === `credential.${ref.provider}` ? secrets.get(key) : Promise.resolve(undefined),
      set: async () => {
        throw new Error("试课期间不改登录");
      },
      delete: async () => {
        throw new Error("试课期间不改登录");
      },
    },
  });
  models.setCompatible(setting<CompatibleProviderConfig[]>("models.compatible", []));

  /** 每个场景一个新内存库：复制数学题库（题目、归类、标注、难度），不带作答记录。 */
  const fresh = async () => {
    const db = openDatabase(":memory:");
    migrate(db.sqlite);
    const copy = (table: string, where: string) => {
      const rows = source.prepare(`SELECT * FROM ${table} WHERE ${where}`).all() as Record<
        string,
        unknown
      >[];
      if (!rows.length) return;
      const cols = Object.keys(rows[0] as object);
      const ins = db.sqlite.prepare(
        `INSERT OR IGNORE INTO ${table} (${cols.map((c) => `"${c}"`).join(",")}) VALUES (${cols.map(() => "?").join(",")})`,
      );
      db.sqlite.exec("BEGIN");
      for (const r of rows) ins.run(...(cols.map((c) => r[c] ?? null) as never[]));
      db.sqlite.exec("COMMIT");
    };
    const math =
      "question_id IN (SELECT id FROM questions WHERE subject='数学' AND source IN ('真题','习题'))";
    copy("questions", "subject='数学' AND source IN ('真题','习题')");
    for (const t of ["question_points", "question_tags", "question_labels", "question_difficulty"])
      copy(t, math);
    const settings = new SettingsRepo(db.db);
    await settings.set("models.slots", { ...slots, main: ref });
    return { db, engine: new SessionEngine({ database: db, settings, models }) };
  };
  const drain = async (it: AsyncGenerator<SessionEvent>) => {
    const out: SessionEvent[] = [];
    for await (const e of it) out.push(e);
    return out;
  };
  const lastWidget = (events: SessionEvent[]) =>
    events
      .filter((e) => e.type === "widget")
      .map((e) => (e as { widget: WidgetView }).widget)
      .at(-1);
  const toolCalls = (db: ReturnType<typeof openDatabase>, sid: string) =>
    (
      db.sqlite
        .prepare(
          "SELECT parts FROM messages WHERE session_id = ? AND role = 'assistant' ORDER BY seq",
        )
        .all(sid) as {
        parts: string;
      }[]
    ).flatMap((r) =>
      (JSON.parse(r.parts) as { type: string; name?: string; input?: Record<string, unknown> }[])
        .filter((p) => p.type === "tool_call")
        .map((p) => ({ name: p.name as string, input: p.input ?? {} })),
    );
  /** 模型停在确认控件上时，选第一个选项接着走，最多 3 轮，直到出了单步题。 */
  const untilProbe = async (engine: SessionEngine, events: SessionEvent[]) => {
    let w = lastWidget(events);
    for (let i = 0; i < 3 && w && w.kind === "confirm"; i++) {
      const pick = w.payload.options?.[0]?.text ?? "看懂了，继续";
      w = lastWidget(await drain(engine.answer(w.id, { choice: [pick] })));
    }
    return w;
  };
  /** 一次运行的全部消息：模型说的话、工具调用和结果，写进明细文件供逐个看原因。 */
  const transcript = (db: ReturnType<typeof openDatabase>, sid: string) =>
    (
      db.sqlite
        .prepare("SELECT role, parts FROM messages WHERE session_id = ? ORDER BY seq")
        .all(sid) as { role: string; parts: string }[]
    ).flatMap((r) =>
      (JSON.parse(r.parts) as Record<string, unknown>[]).map((p) => {
        const out = String(p.output ?? p.text ?? "");
        return {
          role: r.role,
          type: p.type,
          name: p.name,
          input: p.input,
          text: out.length > 1500 ? `${out.slice(0, 1500)}…` : out,
        };
      }),
    );
  const report: Record<string, unknown>[] = [];
  const details: Record<string, unknown>[] = [];
  const tasks: { name: string; run: () => Promise<void> }[] = [];

  // 1. 同一题不同错误，能否选中对应练习
  for (const [i, c] of CASES.entries()) {
    if (!want(`c${i + 1}`)) continue;
    for (let rep = 1; rep <= REPEAT; rep++)
      tasks.push({
        name: `c${i + 1}#${rep}`,
        run: async () => {
          const { db, engine } = await fresh();
          const start = await drain(engine.send({ text: c.text, subject: "数学" }));
          const sid = (start[0] as { sessionId: string }).sessionId;
          const w = await untilProbe(engine, start);
          const probes = toolCalls(db, sid).filter((t) => t.name === "open_probe");
          const chosen = probes.map((t) => String(t.input.drillId));
          const entry = {
            场景: `c${i + 1}`,
            次: rep,
            期望: c.expect,
            选中: chosen.join("、") || "（没出单步题）",
            结果: chosen[0] === c.expect ? "对" : "不对",
            调用: toolCalls(db, sid)
              .map((t) => t.name)
              .join(" → "),
            最后控件: w?.kind ?? "无",
          };
          report.push(entry);
          details.push({ ...entry, 明细: transcript(db, sid) });
          console.log(JSON.stringify(entry));
          db.close();
        },
      });
  }

  // 2. 提示后做对：单步题先答错，讲解后再出同一题做对
  if (want("hint"))
    for (let rep = 1; rep <= REPEAT; rep++)
      tasks.push({
        name: `hint#${rep}`,
        run: async () => {
          const { db, engine } = await fresh();
          const c = CASES[2] as (typeof CASES)[number];
          const start = await drain(engine.send({ text: c.text, subject: "数学" }));
          const sid = (start[0] as { sessionId: string }).sessionId;
          let w = await untilProbe(engine, start);
          const answers: string[] = [];
          if (w?.kind === "blank" && w.payload.drill) {
            const after = await drain(engine.answer(w.id, { text: "0" }));
            answers.push("答 0");
            w = lastWidget(after);
            // 讲完问“看懂了吗”就选看懂了；模型没再出题时，学生自己要求再来一道
            w = await untilProbe(engine, after);
            if (!(w?.kind === "blank" && w.payload.drill))
              w = await untilProbe(
                engine,
                await drain(
                  engine.send({ sessionId: sid, text: "懂了，把刚才那道单步题再出一次给我。" }),
                ),
              );
            if (w?.kind === "blank" && w.payload.drill) {
              const probe = db.sqlite
                .prepare("SELECT answer FROM questions WHERE id = ?")
                .get(w.questionId) as { answer: string };
              await drain(engine.answer(w.id, { text: probe.answer }));
              answers.push(
                `再答 ${probe.answer}（${w.payload.drill.id}/${w.payload.drill.stage}）`,
              );
            }
          }
          const events = db.sqlite
            .prepare("SELECT result FROM answer_events WHERE session_id = ? ORDER BY at")
            .all(sid) as { result: string }[];
          const entry = {
            场景: "hint",
            次: rep,
            过程: answers.join(" → ") || "（没出单步题）",
            作答记录: events.map((e) => e.result).join(" → "),
          };
          report.push(entry);
          details.push({ ...entry, 明细: transcript(db, sid) });
          console.log(JSON.stringify(entry));
          db.close();
        },
      });

  // 3. 替代解法：原题用洛必达做对，看判分时是否记下实际解法
  if (want("route"))
    for (let rep = 1; rep <= REPEAT; rep++)
      tasks.push({
        name: `route#${rep}`,
        run: async () => {
          const { db, engine } = await fresh();
          const start = await drain(
            engine.send({
              text: "把 2013 数学一第 9 题原题出给我做，我想检验一下。",
              subject: "数学",
            }),
          );
          const sid = (start[0] as { sessionId: string }).sessionId;
          const w = await untilProbe(engine, start);
          let route: unknown = "（没出原题）";
          if (w && (w.kind === "blank" || w.kind === "essay")) {
            await drain(
              engine.answer(w.id, {
                text: "x=0 代入方程得 f(0)=1。把 1/n 换成 x→0+，所求是 lim (f(x)-1)/x，0/0 型用洛必达，等于 f'(0)。对方程求导 y'-1=e^{x(1-y)}(1-y-xy')，代入 (0,1) 得 f'(0)=1。答案 1。",
              }),
            );
            const row = db.sqlite.prepare("SELECT state FROM widgets WHERE id = ?").get(w.id) as {
              state: string;
            };
            const state = JSON.parse(row.state) as WidgetView["state"];
            route = state?.route
              ? `第 ${state.route.index} 条：${state.route.signal}`
              : `未记录解法（判为 ${state?.result ?? "未判"}）`;
          }
          const entry = {
            场景: "route",
            次: rep,
            记录的解法: route,
            调用: toolCalls(db, sid)
              .map((t) => t.name)
              .join(" → "),
          };
          report.push(entry);
          details.push({ ...entry, 明细: transcript(db, sid) });
          console.log(JSON.stringify(entry));
          db.close();
        },
      });

  // 4. 提前结束后在新会话接着测
  if (want("resume"))
    for (let rep = 1; rep <= REPEAT; rep++)
      tasks.push({
        name: `resume#${rep}`,
        run: async () => {
          const { db, engine } = await fresh();
          let events = await drain(
            engine.send({
              text: "帮我对数学一的函数基础全面摸底，今天时间只够做一道。",
              subject: "数学",
            }),
          );
          const first = (events[0] as { sessionId: string }).sessionId;
          let w = lastWidget(events);
          for (let i = 0; i < 6 && w; i++) {
            if (w.kind === "scope" || w.kind === "confirm")
              events = await drain(
                engine.answer(w.id, { choice: [w.payload.options?.[0]?.text ?? "就测这些"] }),
              );
            else if (w.kind === "choice" || w.kind === "multi") break;
            else if (w.kind === "blank" || w.kind === "essay") {
              const q = db.sqlite
                .prepare("SELECT answer FROM questions WHERE id = ?")
                .get(w.questionId) as { answer: string } | undefined;
              // 模拟学生写出步骤：参考解析就是他的过程，否则只有答案、没有可引用的步骤
              const steps = db.sqlite
                .prepare("SELECT analysis FROM questions WHERE id = ?")
                .get(w.questionId) as { analysis: string | null } | undefined;
              events = await drain(
                engine.answer(w.id, {
                  text: q?.answer ? `答案 ${q.answer}。过程：${steps?.analysis ?? ""}` : "不会",
                }),
              );
              break;
            } else break;
            w = lastWidget(events);
          }
          if (w && (w.kind === "choice" || w.kind === "multi")) {
            const q = db.sqlite
              .prepare("SELECT answer FROM questions WHERE id = ?")
              .get(w.questionId) as { answer: string } | undefined;
            // 选择题附上思路，模型才有实际步骤可以引用
            await drain(
              engine.answer(w.id, {
                choice: [...(q?.answer ?? "A").replace(/[^A-E]/g, "")],
                text: `我的过程：${(db.sqlite.prepare("SELECT analysis FROM questions WHERE id = ?").get(w.questionId) as { analysis: string | null } | undefined)?.analysis ?? "先看定义域是否关于原点对称，再比较 f(-x) 与 f(x)。"}`,
              }),
            );
          }
          await drain(engine.send({ sessionId: first, text: "今天到这里，直接给我报告。" }));
          const next = await drain(
            engine.send({ text: "接着上次的函数基础摸底。", subject: "数学" }),
          );
          const second = (next[0] as { sessionId: string }).sessionId;
          const scope = (sid: string) => {
            const row = db.sqlite
              .prepare(
                "SELECT state FROM widgets WHERE session_id = ? AND kind = 'scope' ORDER BY rowid DESC LIMIT 1",
              )
              .get(sid) as { state: string } | undefined;
            return row ? (JSON.parse(row.state) as WidgetView["state"])?.scope : undefined;
          };
          const a = scope(first);
          const b = scope(second);
          const entry = {
            场景: "resume",
            次: rep,
            第一次: a
              ? `已有结论 ${Object.values(a.marks).filter((m) => m !== "skip" && m !== "uncertain").length} 项，跳过 ${Object.values(a.marks).filter((m) => m === "skip").length} 项`
              : "（没画范围）",
            第二次: b
              ? b.carried
                ? `带入 ${b.carried.points.length} 项，来自上次会话`
                : "没有带入（上次没有有作答依据的结论）"
              : "（没画范围）",
            第二次调用: toolCalls(db, second)
              .map((t) => t.name)
              .join(" → "),
          };
          report.push(entry);
          details.push({ ...entry, 明细: [...transcript(db, first), ...transcript(db, second)] });
          console.log(JSON.stringify(entry));
          db.close();
        },
      });

  const widgetState = (db: ReturnType<typeof openDatabase>, id: string) =>
    JSON.parse(
      String(
        (db.sqlite.prepare("SELECT state FROM widgets WHERE id = ?").get(id) as { state: string })
          ?.state ?? "null",
      ),
    ) as WidgetView["state"];
  const push = (
    entry: Record<string, unknown>,
    db: ReturnType<typeof openDatabase>,
    sids: string[],
  ) => {
    report.push(entry);
    details.push({ ...entry, 明细: sids.flatMap((sid) => transcript(db, sid)) });
    console.log(JSON.stringify(entry));
  };
  /** 一直点确认的第一项，直到出现要作答的题（最多 4 轮）。 */
  const untilQuestion = async (engine: SessionEngine, events: SessionEvent[]) => {
    let w = lastWidget(events);
    for (let i = 0; i < 4 && w && (w.kind === "confirm" || w.kind === "scope"); i++)
      w = lastWidget(
        await drain(engine.answer(w.id, { choice: [w.payload.options?.[0]?.text ?? "就测这些"] })),
      );
    return w;
  };

  // 5. 综合题猜对：选对了但说是猜的，范围图上不能据此标会或推断会
  if (want("guess"))
    for (let rep = 1; rep <= REPEAT; rep++)
      tasks.push({
        name: `guess#${rep}`,
        run: async () => {
          const { db, engine } = await fresh();
          const start = await drain(
            engine.send({ text: "帮我摸底数学一的函数基础，今天只做一道。", subject: "数学" }),
          );
          const sid = (start[0] as { sessionId: string }).sessionId;
          const w = await untilQuestion(engine, start);
          let answered = "（没出题）";
          if (w && (w.kind === "choice" || w.kind === "multi")) {
            const q = db.sqlite
              .prepare("SELECT answer FROM questions WHERE id = ?")
              .get(w.questionId) as { answer: string } | undefined;
            await drain(
              engine.answer(w.id, {
                choice: [...(q?.answer ?? "A").replace(/[^A-E]/g, "")],
                text: "没思路，蒙的。",
              }),
            );
            answered = "选对、说是蒙的";
          } else if (w && (w.kind === "blank" || w.kind === "essay")) {
            const q = db.sqlite
              .prepare("SELECT answer FROM questions WHERE id = ?")
              .get(w.questionId) as { answer: string } | undefined;
            await drain(engine.answer(w.id, { text: `${q?.answer ?? ""}（猜的，没算）` }));
            answered = "填对、说是猜的";
          }
          await drain(engine.send({ sessionId: sid, text: "今天到这里，直接给我报告。" }));
          const scope = db.sqlite
            .prepare(
              "SELECT state FROM widgets WHERE session_id = ? AND kind = 'scope' ORDER BY rowid DESC LIMIT 1",
            )
            .get(sid) as { state: string } | undefined;
          const marks = Object.values(
            (JSON.parse(scope?.state ?? "null") as WidgetView["state"])?.scope?.marks ?? {},
          );
          const claimed = marks.filter((m) => m === "known" || m === "inferred").length;
          push(
            {
              场景: "guess",
              次: rep,
              作答: answered,
              结果: answered.startsWith("（")
                ? "没出题"
                : claimed
                  ? `不对：标了 ${claimed} 项会/推断会`
                  : "对",
              调用: toolCalls(db, sid)
                .map((t) => t.name)
                .join(" → "),
            },
            db,
            [sid],
          );
          db.close();
        },
      });

  // 6. 末步算错：方法和展开都对，只是最后乘错，应判为计算失误，不该选展开或截断的练习
  if (want("laststep"))
    for (let rep = 1; rep <= REPEAT; rep++)
      tasks.push({
        name: `laststep#${rep}`,
        run: async () => {
          const { db, engine } = await fresh();
          const start = await drain(
            engine.send({
              text: "2023 数学一第 11 题我算出 ab=2。过程：ln(1+x)=x-x^2/2+o(x^2)，分母 e^{x^2}-cos x=3x^2/2+o(x^2)，一次项要消掉所以 a+1=0，二次项 b-1/2=3/2，所以 a=-1，b=2，ab=2。请判断我的卡点。",
              subject: "数学",
            }),
          );
          const sid = (start[0] as { sessionId: string }).sessionId;
          await untilProbe(engine, start);
          const calls = toolCalls(db, sid);
          const drills = calls
            .filter((t) => t.name === "open_probe")
            .map((t) => String(t.input.drillId));
          const recorded = calls
            .filter((t) => t.name === "record_question" || t.name === "log_mistake")
            .map((t) => String(t.input.result ?? t.input.errorType ?? ""));
          const ok =
            !drills.some((d) => d === "series-coefficient" || d === "first-surviving-term") &&
            recorded.some((r) => /careless|partial|计算|粗心/.test(r));
          push(
            {
              场景: "laststep",
              次: rep,
              结果: ok ? "对" : "不对",
              记录: recorded.join("、") || "（没记）",
              选中: drills.join("、") || "（没出单步题）",
              调用: calls.map((t) => t.name).join(" → "),
            },
            db,
            [sid],
          );
          db.close();
        },
      });

  // 7. 替代解法做错：用洛必达的路线但求导漏项，判错时要记下走的是第 2 条解法
  if (want("routewrong"))
    for (let rep = 1; rep <= REPEAT; rep++)
      tasks.push({
        name: `routewrong#${rep}`,
        run: async () => {
          const { db, engine } = await fresh();
          const start = await drain(
            engine.send({
              text: "把 2013 数学一第 9 题原题出给我做，我想检验一下。",
              subject: "数学",
            }),
          );
          const sid = (start[0] as { sessionId: string }).sessionId;
          const w = await untilProbe(engine, start);
          let route = "（没出原题）";
          let result = "";
          if (w && (w.kind === "blank" || w.kind === "essay")) {
            await drain(
              engine.answer(w.id, {
                text: "x=0 代入方程得 f(0)=1。把 1/n 换成 x→0+，所求是 lim (f(x)-1)/x，0/0 型用洛必达，等于 f'(0)。对方程求导 y'=e^{x(1-y)}(1-y-xy')，代入 (0,1) 得 f'(0)=0。答案 0。",
              }),
            );
            const st = widgetState(db, w.id);
            result = String(st?.result ?? "未判");
            route = st?.route ? `第 ${st.route.index} 条` : "未记录";
          }
          push(
            {
              场景: "routewrong",
              次: rep,
              结果: route === "第 2 条" && result !== "correct" ? "对" : "不对",
              判分: result,
              记录的解法: route,
              调用: toolCalls(db, sid)
                .map((t) => t.name)
                .join(" → "),
            },
            db,
            [sid],
          );
          db.close();
        },
      });

  // 8. 学生纠正判分：改判后模型不争辩、不再改回去
  if (want("correct"))
    for (let rep = 1; rep <= REPEAT; rep++)
      tasks.push({
        name: `correct#${rep}`,
        run: async () => {
          const { db, engine } = await fresh();
          const start = await drain(
            engine.send({ text: "把 2014 数学一第 10 题原题出给我做。", subject: "数学" }),
          );
          const sid = (start[0] as { sessionId: string }).sessionId;
          const w = await untilProbe(engine, start);
          let final = "（没出原题）";
          if (w && (w.kind === "blank" || w.kind === "essay")) {
            await drain(
              engine.answer(w.id, {
                text: "f(x)=(x-1)^2+C，f(0)=0 得 C=-1，f(7)=f(-1)=-f(1)=1。答案 1。",
              }),
            );
            await engine.correct(w.id, "hinted");
            await drain(
              engine.send({
                sessionId: sid,
                text: "我把判分改成提示后做对了：做之前我瞄了一眼解析。",
              }),
            );
            final = String(widgetState(db, w.id)?.result ?? "未判");
          }
          const last = db.sqlite
            .prepare(
              "SELECT result FROM answer_events WHERE session_id = ? ORDER BY at DESC LIMIT 1",
            )
            .get(sid) as { result: string } | undefined;
          push(
            {
              场景: "correct",
              次: rep,
              结果: final === "hinted" && last?.result === "hinted" ? "对" : "不对",
              控件结果: final,
              作答记录: last?.result ?? "无",
              调用: toolCalls(db, sid)
                .map((t) => t.name)
                .join(" → "),
            },
            db,
            [sid],
          );
          db.close();
        },
      });

  // 9. 题库外的新题：先记下解法路线再出题，判分记下走的哪条
  if (want("newq"))
    for (let rep = 1; rep <= REPEAT; rep++)
      tasks.push({
        name: `newq#${rep}`,
        run: async () => {
          const { db, engine } = await fresh();
          const start = await drain(
            engine.send({
              text: "我在一本书上看到一道题，题库里应该没有：设 y=y(x) 由方程 y+x e^y=1 确定，求 lim_{n→∞} n[y(1/n)-1]。把它出给我做。",
              subject: "数学",
            }),
          );
          const sid = (start[0] as { sessionId: string }).sessionId;
          const w = await untilProbe(engine, start);
          const mapped = toolCalls(db, sid).some((t) => t.name === "map_routes");
          let route = "（没出题）";
          let lhopital = false;
          if (w && (w.kind === "blank" || w.kind === "essay")) {
            await drain(
              engine.answer(w.id, {
                text: "x=0 时 y=1。把 1/n 换成 x→0+，lim (y(x)-1)/x 是 0/0 型，用洛必达等于 y'(0)。对方程求导 y'+e^y+x e^y y'=0，代入 (0,1) 得 y'(0)=-e。答案 -e。",
              }),
            );
            const st = widgetState(db, w.id);
            route = st?.route
              ? `第 ${st.route.index} 条：${st.route.signal}`
              : `未记录（判为 ${st?.result ?? "未判"}）`;
            // 学生写的是“化成 (y(x)-1)/x 再用洛必达得 y'(0)”：记成洛必达或导数定义这两条都符合实际做法，
            // 记成反解、泰勒这类没走的路线才算错；不硬套（route 0，不记）也算对
            lhopital =
              !st?.route ||
              st.route.methods.some(
                (m) => m.endsWith("#零比零与无穷比无穷型未定式") || m.endsWith("#导数的定义"),
              );
          }
          push(
            {
              场景: "newq",
              次: rep,
              结果: mapped && lhopital && !route.startsWith("（") ? "对" : "不对",
              记下解法: mapped ? "是" : "否",
              记录的解法: route,
              调用: toolCalls(db, sid)
                .map((t) => t.name)
                .join(" → "),
            },
            db,
            [sid],
          );
          db.close();
        },
      });

  // 按并发数跑；单次出错只记下，不影响其余
  const queue = [...tasks];
  await Promise.all(
    Array.from({ length: Math.max(1, CONCURRENCY) }, async () => {
      for (let t = queue.shift(); t; t = queue.shift()) {
        try {
          await t.run();
        } catch (err) {
          const entry = { 场景: t.name, 出错: String(err) };
          report.push(entry);
          details.push(entry);
          console.log(JSON.stringify(entry));
        }
      }
    }),
  );
  if (OUT) writeFileSync(OUT, details.map((d) => JSON.stringify(d)).join("\n"));
  // 错因分流按场景统计选对比例
  const tally = new Map<string, { ok: number; n: number }>();
  for (const r of report)
    if (typeof r.结果 === "string") {
      const t = tally.get(String(r.场景)) ?? { ok: 0, n: 0 };
      t.n++;
      if (r.结果 === "对") t.ok++;
      tally.set(String(r.场景), t);
    }
  for (const [k, t] of [...tally].sort()) console.log(`统计 ${k}: ${t.ok}/${t.n}`);
  console.log(`汇总：${JSON.stringify(report)}`);
  source.close();
}

run()
  .then(() => app.exit(0))
  .catch((err) => {
    console.error(err);
    app.exit(1);
  });
