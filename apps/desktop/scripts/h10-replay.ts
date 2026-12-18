import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  SessionEngine,
  WIDGET_ASKS,
  type WidgetAnswer,
  type WidgetView,
} from "../../../packages/agent/src/index.ts";
import { letters } from "../../../packages/agent/src/widgets.ts";
import {
  DIAGNOSTIC_DRILLS,
  GAP_PATTERN,
  type StudySetup,
} from "../../../packages/core/src/index.ts";
import { migrate, openDatabase, SettingsRepo } from "../../../packages/db/src/index.ts";
import {
  type CompatibleProviderConfig,
  MemorySecretStore,
  type ModelRef,
  ModelService,
  type SlotConfig,
} from "../../../packages/models/src/index.ts";

type Action = "correct" | "unknown" | { text: string };
interface ReplayCase {
  name: string;
  subject: "数学" | "408";
  text: string;
  setup: StudySetup;
  script: Action[];
}

const topicSetup = { kind: "topic", depth: "solid" } satisfies StudySetup;
const questionSetup = { kind: "question", depth: "intro" } satisfies StudySetup;
const mathConcept = "教我变限积分求导，从零学，不用测底";
const cases: ReplayCase[] = [
  {
    name: "l-determinant",
    subject: "数学",
    text: "带我学一下行列式相关章节，在笔记里已经有相关内容，按那个来教就可以",
    setup: { kind: "chapter-study", depth: "intro", minutes: 120 },
    script: ["correct", "unknown", "correct", "correct"],
  },
  { name: "math-concept-ok", subject: "数学", text: mathConcept, setup: topicSetup, script: [] },
  {
    name: "math-concept-stuck",
    subject: "数学",
    text: mathConcept,
    setup: topicSetup,
    script: ["unknown", "correct", { text: "2x" }],
  },
  {
    name: "math-problem",
    subject: "数学",
    text: String.raw`讲一下这道题，我不会：已知 $x=2e^t+t+1$，$y=4(t-1)e^t+t^2$，求 $t=0$ 处的 $\frac{d^2y}{dx^2}$。从零学，不用测底`,
    setup: questionSetup,
    script: [{ text: "2" }],
  },
  {
    name: "cs-concept",
    subject: "408",
    text: "教我二叉树的先序、中序、后序遍历，从零学，不用测底",
    setup: topicSetup,
    script: ["correct", "unknown"],
  },
  {
    name: "cs-problem",
    subject: "408",
    text: "讲一下这道题，我不会：一棵二叉树的先序序列是 ABDECF，中序序列是 DBEAFC，求后序序列。从零学，不用测底",
    setup: questionSetup,
    script: ["unknown"],
  },
];

const workDir = dirname(fileURLToPath(import.meta.url));
const fauxRef = { provider: "faux", model: "faux-echo" } satisfies ModelRef;
const isQuestion = (w: WidgetView) => WIDGET_ASKS.some((kind) => kind === w.kind);
const isStep = (w: WidgetView | undefined) =>
  (w?.payload as (WidgetView["payload"] & { step?: boolean }) | undefined)?.step === true;

function copyBank(source: DatabaseSync, target: DatabaseSync, subject: ReplayCase["subject"]) {
  const bank = "SELECT id FROM questions WHERE subject = ? AND source IN ('真题', '习题')";
  const tables = [
    ["materials", `id IN (SELECT material_id FROM questions WHERE id IN (${bank}))`],
    ["questions", `id IN (${bank})`],
    ...["question_points", "question_tags", "question_labels", "question_difficulty"].map(
      (table) => [table, `question_id IN (${bank})`] as const,
    ),
  ] as const;
  source.exec("BEGIN");
  target.exec("BEGIN");
  try {
    for (const [table, where] of tables) {
      const rows = source.prepare(`SELECT * FROM ${table} WHERE ${where}`).all(subject);
      const first = rows[0];
      if (!first) continue;
      const columns = target
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .map((column) => String(column.name))
        .filter((column) => Object.hasOwn(first, column));
      const insert = target.prepare(
        `INSERT INTO ${table} (${columns.map((column) => `"${column}"`).join(", ")})
         VALUES (${columns.map(() => "?").join(", ")})`,
      );
      for (const row of rows) insert.run(...columns.map((column) => row[column] ?? null));
    }
    target.exec("COMMIT");
  } catch (error) {
    target.exec("ROLLBACK");
    throw error;
  } finally {
    source.exec("ROLLBACK");
  }
}

function simulate(
  db: DatabaseSync,
  widget: WidgetView,
  action: Action,
): { answer: WidgetAnswer; label: string; shown: string } {
  if (widget.kind === "confirm") {
    const first = widget.payload.options?.[0]?.text;
    if (!first) throw new Error("确认控件缺少第一个选项");
    return { answer: { choice: [first] }, label: "确认 · 第一个选项", shown: first };
  }
  if (action === "unknown") {
    return { answer: { unknown: true }, label: "unknown", shown: "不会" };
  }

  const question = widget.questionId
    ? db.prepare("SELECT answer, analysis FROM questions WHERE id = ?").get(widget.questionId)
    : undefined;
  const payload = widget.payload as WidgetView["payload"] & {
    answer?: string | string[];
    analysis?: string;
  };
  const key = payload.answer ?? (typeof question?.answer === "string" ? question.answer : "");
  const analysis =
    payload.analysis ?? (typeof question?.analysis === "string" ? question.analysis : "");
  if (widget.kind === "choice" || widget.kind === "multi") {
    const correct = letters(key);
    const options = payload.options ?? [];
    if (!correct.length || correct.some((letter) => !options.some((o) => o.key === letter)))
      throw new Error("选择题的标准答案缺失或无法对应选项");
    if (action === "correct") {
      return { answer: { choice: correct }, label: action, shown: correct.join("、") };
    }
    const text = action.text;
    const matching = options.find(
      (o) => o.key === text.trim().toUpperCase() || o.text.trim() === text.trim(),
    );
    // 选择题不能只交文字。指定错答不对应选项时，选一个错误选项并附上原文。
    const wrong =
      matching && !correct.includes(matching.key)
        ? matching
        : (options.find((o) => !correct.includes(o.key)) ??
          (correct.length > 1 ? options[0] : undefined));
    if (!wrong) throw new Error("选择题没有可提交的错误选项");
    return {
      answer: { choice: [wrong.key], text },
      label: "指定错答",
      shown: `选 ${wrong.key}，附答：${text}`,
    };
  }

  if (typeof action === "object")
    return { answer: { text: action.text }, label: "指定错答", shown: action.text };
  const result = Array.isArray(key) ? key.join("；") : key.trim();
  if (!result) throw new Error("题目缺少标准答案");
  const process =
    widget.kind === "essay" ? analysis.trim() : analysis.trim().split(/\n\s*\n/, 1)[0];
  const shown = process && !result.includes(process) ? `${result}\n\n${process}` : result;
  return { answer: { text: shown }, label: action, shown };
}

const summaryKeys = [
  "subject",
  "type",
  "stem",
  "step",
  "question",
  "options",
  "caption",
  "phase",
  "reason",
  "id",
  "originalId",
  "drillId",
  "stage",
  "topic",
  "query",
  "point",
  "pointIds",
  "title",
  "widgetId",
  "result",
  "feedback",
  "summary",
  "difficulty",
  "status",
];

function toolSummary(name: string, input: unknown, summary: string, widget?: WidgetView) {
  const args = { ...(input as Record<string, unknown>) };
  if (name === "ask_question") {
    args.stem ??= widget?.payload.stem;
    args.step = isStep(widget) || args.step === true;
  } else if ((name === "open_question" || name === "open_probe") && isStep(widget)) {
    args.step = true;
  }
  const items = summaryKeys.flatMap((key) => {
    const value = args[key];
    if (value === undefined || (key === "options" && name !== "ask_confirm")) return [];
    const str =
      typeof value === "string" ? value.replace(/\s+/g, " ").trim() : JSON.stringify(value);
    return [`${key}=${str}`];
  });
  return `- 工具 \`${name}\` · ${items.join(" · ") || summary.replace(/\s+/g, " ")}`;
}

async function replay(
  c: ReplayCase,
  engine: SessionEngine,
  db: DatabaseSync,
  ref: ModelRef,
  maxTurns: number,
  output: string,
  tokens: () => number,
) {
  const lines = [
    `# ${c.name}`,
    `- 模型：${ref.provider}/${ref.model}\n- 时间：${new Date().toISOString()}\n- 学科：${c.subject}\n- setup：\`${JSON.stringify(c.setup)}\`\n- 剧本：\`${JSON.stringify(c.script)}\`（用完后答对）`,
    "## 学生开场",
    c.text,
  ];
  let error: string | undefined;
  let stop = "达到回合上限";
  let sessionId: string | undefined;
  let lastSeq = -1;
  let questionIndex = 0;
  let turns = 0;
  let events = engine.send({ text: c.text, subject: c.subject, setup: c.setup });

  try {
    for (let turn = 1; turn <= maxTurns; turn++) {
      turns = turn;
      lines.push(`## 第 ${turn} 回合 · 夕星`);
      const opened: WidgetView[] = [];
      const compact: string[] = [];
      for await (const event of events) {
        if (event.type === "session") sessionId = event.sessionId;
        if (event.type === "widget" && event.widget.status === "open" && !event.update)
          opened.push(event.widget);
        if (event.type === "tool" && event.name === "compact_history" && event.status !== "running")
          compact.push(
            `- 工具 \`compact_history\` · ${event.summary}（${event.status === "done" ? "完成" : "失败"}）`,
          );
        if (event.type === "error") error = event.message;
      }

      const session = sessionId ? await engine.getSession(sessionId) : null;
      const openWidgets = session?.widgets.filter((w) => w.status === "open") ?? [];
      const pending = opened.find((w) => openWidgets.some((open) => open.id === w.id));
      lines.push(...compact);
      for (const message of session?.messages ?? []) {
        if (message.seq <= lastSeq) continue;
        lastSeq = message.seq;
        if (message.role !== "assistant") continue;
        const question = session?.widgets.find((w) => w.messageId === message.id && isQuestion(w));
        for (const part of message.parts) {
          if (part.type === "text") lines.push(part.text);
          if (part.type === "tool_call")
            lines.push(toolSummary(part.name, part.input, part.summary, question));
          if (part.type === "figure") lines.push(`- 图 · ${part.caption}`);
        }
      }
      if (error) throw new Error(error);
      if (!session) throw new Error("会话没有创建");
      assert.deepEqual(session.setup, c.setup);
      if (!pending || (pending.kind !== "confirm" && !isQuestion(pending))) {
        stop = pending ? `停在 ${pending.kind} 控件` : "夕星回复结束，无待答控件";
        break;
      }
      if (turn === maxTurns) break;
      const action = isQuestion(pending) ? (c.script[questionIndex++] ?? "correct") : "correct";
      const { answer, label, shown } = simulate(db, pending, action);
      lines.push(`### 学生作答 · ${label}${isStep(pending) ? " · 你来一步" : ""}`, shown);
      events = engine.answer(pending.id, answer);
    }
  } catch (err) {
    // 供应商报错可能带着请求细节，只在终端显示。回放文件保留已完成的教学内容。
    stop = "回放失败，详见终端";
    throw err;
  } finally {
    const unused = c.script.slice(questionIndex);
    if (unused.length) lines.push(`未执行的剧本动作：\`${JSON.stringify(unused)}\``);
    lines.push(`结束：${stop}（${turns} 回合）`, `Token 总数：${tokens()}`);
    writeFileSync(output, `${lines.join("\n\n")}\n`, { mode: 0o600 });
  }
}

async function run() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      case: { type: "string" },
      "max-turns": { type: "string" },
      "dry-run": { type: "boolean" },
    },
  });
  const selected = cases.filter((c) => values.case === undefined || c.name === values.case);
  if (!selected.length) throw new Error(`未知 case。可选：${cases.map((c) => c.name).join("、")}`);
  const maxTurns = Number(values["max-turns"] ?? 16);
  if (!Number.isSafeInteger(maxTurns) || maxTurns < 1) throw new Error("--max-turns 必须是正整数");
  const dry = values["dry-run"];
  const repo = process.env.VESPER_REPO;
  if (!repo) throw new Error("请用 pnpm --filter @vesper/desktop h10:replay 运行");
  const outputDir = join(dry ? workDir : repo, "docs", "h10-replay");
  const secrets = new MemorySecretStore();
  let ref: ModelRef = fauxRef;
  let compatible: CompatibleProviderConfig[] = [];
  let source: DatabaseSync | undefined;
  try {
    if (!dry) {
      const { app, safeStorage } = await import("electron");
      app.setName("夕星");
      const dir = process.env.VESPER_DATA_DIR ?? join(app.getPath("appData"), "Vesper");
      const profile = join(workDir, "profile");
      mkdirSync(profile);
      app.setPath("userData", profile);
      app.setPath("sessionData", profile);
      await app.whenReady();
      source = new DatabaseSync(join(dir, "vesper.db"), { readOnly: true });
      const setting = <T>(key: string) => {
        const row = source?.prepare("SELECT value FROM settings WHERE key = ?").get(key);
        return row ? (JSON.parse(String(row.value)) as T) : undefined;
      };
      const main = setting<SlotConfig>("models.slots")?.main;
      if (!main) throw new Error("设置里还没选主模型");
      ref = main;
      compatible = setting<CompatibleProviderConfig[]>("models.compatible") ?? [];
      const key = `credential.${ref.provider}`;
      const encrypted = JSON.parse(readFileSync(join(dir, "secrets.json"), "utf8"));
      if (typeof encrypted?.[key] !== "string" || !encrypted[key])
        throw new Error(`未找到主模型提供商 ${ref.provider} 的登录凭据`);
      // 直接解密，避免 SafeSecretFile.get 在系统轮换密钥时回写源文件。
      const { result } = await safeStorage.decryptStringAsync(
        Buffer.from(encrypted[key], "base64"),
      );
      await secrets.set(key, result);
    } else {
      source = new DatabaseSync(":memory:");
      seedFauxBank(source);
    }
    mkdirSync(outputDir, { recursive: true });
    let failed = false;
    for (const c of selected) {
      const db = openDatabase(":memory:");
      try {
        migrate(db.sqlite);
        if (source) copyBank(source, db.sqlite, c.subject);
        const settings = new SettingsRepo(db.db);
        await settings.set("models.slots", { main: ref } satisfies SlotConfig);
        let total = 0;
        const models = new ModelService({
          secrets,
          compatible,
          ...(dry ? { withFaux: { tokensPerSecond: 0 } } : {}),
          onUsage: ({ usage, contextTokens }) => {
            if (usage)
              total +=
                (contextTokens ?? usage.input + usage.cacheRead + usage.cacheWrite) + usage.output;
          },
        });
        if (dry) scriptFaux(models, db.sqlite, c);
        const engine = new SessionEngine({ database: db, settings, models });
        const output = join(outputDir, `${c.name}.md`);
        await replay(c, engine, db.sqlite, ref, maxTurns, output, () => total);
        if (dry) verifyFaux(output, db.sqlite, c, maxTurns);
        console.log(`${c.name}：${dry ? "faux 冒烟通过" : output}`);
      } catch (error) {
        failed = true;
        console.error(`${c.name}：${String(error)}`);
      } finally {
        db.close();
      }
    }
    return failed ? 1 : 0;
  } finally {
    source?.close();
  }
}

const fauxQuestion = (subject: ReplayCase["subject"]) => `faux-question-${subject}`;

function seedFauxBank(db: DatabaseSync) {
  migrate(db);
  const material = db.prepare(
    "INSERT INTO materials (id, subject, key, kind, body) VALUES (?, ?, ?, ?, ?)",
  );
  const question = db.prepare(
    "INSERT INTO questions (id, subject, source, type, stem, options, answer, material_id) VALUES (?, ?, '习题', '单选', ?, ?, 'B', ?)",
  );
  for (const subject of ["数学", "408"] as const) {
    const materialId = `faux-material-${subject}`;
    material.run(materialId, subject, materialId, "综合题", "合成材料");
    question.run(
      fauxQuestion(subject),
      subject,
      "合成单选题",
      JSON.stringify([
        { key: "A", text: "错误选项" },
        { key: "B", text: "正确选项" },
      ]),
      materialId,
    );
  }
}

// 复用 ModelService 的 faux 提供商，所有控件和作答仍经过真实会话引擎。
type FauxStep = Parameters<ModelService["scriptFaux"]>[0][number];
type FauxReply = Exclude<FauxStep, (...args: never[]) => unknown>;
type FauxCall = Extract<FauxReply["content"][number], { type: "toolCall" }>;
function scriptFaux(models: ModelService, db: DatabaseSync, c: ReplayCase) {
  let callId = 0;
  const prose = (text: string): FauxReply["content"][number] => ({ type: "text", text });
  const call = (name: string, args: FauxCall["arguments"]): FauxCall => ({
    type: "toolCall",
    id: `faux-tool-${++callId}`,
    name,
    arguments: args,
  });
  const reply = (...content: FauxReply["content"]): FauxReply => ({
    role: "assistant",
    api: "faux",
    ...fauxRef,
    content,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: content.some((part) => part.type === "toolCall") ? "toolUse" : "stop",
    timestamp: Date.now(),
  });
  const explain = prose(
    "先从最小的例子走一遍，逐步写出答案。这段合成讲解用来回放作答后的教学习惯和控件顺序。现在回到刚才的关键一步。",
  );
  const grade =
    (result: "correct" | "wrong"): FauxStep =>
    () => {
      const widget = db
        .prepare(
          "SELECT id FROM widgets WHERE json_extract(state, '$.pending') = 1 ORDER BY rowid DESC LIMIT 1",
        )
        .get();
      assert.ok(typeof widget?.id === "string");
      return reply(
        explain,
        call("grade_answer", { widgetId: widget.id, result, feedback: "合成判分" }),
      );
    };
  const drill =
    DIAGNOSTIC_DRILLS.find(
      (d) => d.patternId === GAP_PATTERN && (d.subject ?? "数学") === c.subject,
    ) ?? DIAGNOSTIC_DRILLS.find((d) => d.patternId === GAP_PATTERN);
  assert.ok(drill);
  const steps: FauxStep[] = [
    reply(
      prose("图前正文，保留公式 $x^2$。"),
      call("draw_figure", {
        figure: { type: "plot", x: [-1, 1], elements: [{ type: "func", expr: "x^2" }] },
        caption: "合成图注",
      }),
      prose("图后正文。"),
      call("ask_confirm", { question: "可以开始了吗？", options: ["继续", "等等"] }),
    ),
    reply(call("open_question", { id: fauxQuestion(c.subject) })),
    reply(
      explain,
      call("ask_question", {
        subject: c.subject,
        type: "填空",
        stem: "合成填空题。",
        answer: "4",
        analysis: "把两个 2 相加。",
        difficulty: 1,
        step: true,
      }),
    ),
    ...(c.script[1] === "unknown" ? [] : [grade("correct")]),
    reply(explain, call("open_probe", { drillId: drill.id, stage: "probe" })),
    grade(c.script[2] ? "wrong" : "correct"),
    reply(
      explain,
      call("ask_question", {
        subject: c.subject,
        type: "解答",
        stem: "合成解答题。",
        answer: "4",
        analysis: "先写 $2+2$，相加得 4。",
        difficulty: 1,
      }),
    ),
    grade("correct"),
    reply(prose("合成回放结束。")),
  ];
  models.scriptFaux(steps);
}

function verifyFaux(path: string, db: DatabaseSync, c: ReplayCase, maxTurns: number) {
  const markdown = readFileSync(path, "utf8");
  const markers = [
    "图前正文，保留公式 $x^2$。",
    "`draw_figure`",
    "图 · 合成图注",
    "图后正文。",
    "`ask_confirm`",
  ];
  let previous = -1;
  for (const marker of markers) {
    const index = markdown.indexOf(marker);
    assert.ok(index > previous, `回放缺少或错排：${marker}`);
    previous = index;
  }
  assert.match(markdown, /Token 总数：[1-9]\d*\n$/);
  assert.doesNotMatch(markdown, /provider_message/);
  assert.equal((markdown.match(/^## 第 /gm) ?? []).length, Math.min(maxTurns, 6));
  if (maxTurns < 6) return;
  assert.match(markdown, /确认 · 第一个选项\n\n继续/);
  assert.match(markdown, /ask_question.*stem=合成填空题。.*step=true/);
  assert.match(markdown, /合成回放结束。/);
  assert.match(markdown, /先写 \$2\+2\$，相加得 4。/);
  const answers = db
    .prepare("SELECT answer_choice, answer_text FROM answer_events ORDER BY rowid")
    .all();
  assert.equal(answers.length, 4);
  for (const [index, row] of answers.entries()) {
    const action = c.script[index] ?? "correct";
    if (action === "unknown") assert.equal(row.answer_text, "不会");
    else if (typeof action === "object") assert.equal(row.answer_text, action.text);
    else if (index === 0) assert.equal(row.answer_choice, "B");
  }
  if (c.script[1] !== "unknown") assert.equal(answers[1]?.answer_text, "4\n\n把两个 2 相加。");
}

// 不能在模块顶层 await：Electron 要等入口模块执行完才发 ready，顶层等 run() 会卡在 whenReady。
const finish = async (code: number) => {
  process.exitCode = code;
  if (process.versions.electron) (await import("electron")).app.exit(code);
};
run().then(finish, (error) => {
  console.error(String(error));
  return finish(1);
});
