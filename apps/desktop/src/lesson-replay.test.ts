import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { migrate } from "../../../packages/db/src/index.ts";
import { type Lesson, names, seedBank } from "../scripts/lesson-cases.ts";
import { category, type RecordOfLesson, replayLesson } from "../scripts/lesson-engine.ts";
import { checkLesson, reportLesson } from "../scripts/lesson-report.ts";
import { openReplayModel } from "../scripts/replay-model.ts";

async function run(name: Lesson) {
  const model = await openReplayModel(true);
  try {
    return await replayLesson(name, model, true);
  } finally {
    model.source.close();
  }
}
const records = new Map<Lesson, Promise<RecordOfLesson>>();
async function record(name: Lesson) {
  const row = records.get(name) ?? run(name);
  records.set(name, row);
  return structuredClone(await row);
}
function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("回放测试缺少记录");
  return value;
}
const budget = {
  R2: "30 分钟预算不足三题仍进入测底",
  R6: "不限时测底题数未按深入档的 15% 预算计算",
};
for (const name of names) {
  const verify = async () => {
    const result = checkLesson(await record(name));
    expect(result.failures).toEqual([]);
    expect(result.status).toBe("通过");
  };
  if (name === "R2" || name === "R6") {
    // 预算规则合并后移除 fails。只允许指定的预算问题，其他回归仍要报错。
    it.fails(`整课 · ${name} · 待合并预算规则 · ${budget[name]}`, verify);
    it(`${name} 其余预期仍须通过`, async () => {
      const r = await record(name);
      const result = checkLesson(r);
      expect(result.status).not.toBe("未完成");
      expect(result.failures.filter((f) => f !== budget[name])).toEqual([]);
      expect(r.stats.toolErrors).toEqual([]);
    });
  } else
    it(`整课 · ${name}`, async () => {
      await verify();
      const r = await record(name);
      expect(r.phase).toBe("settle");
      expect(r.stats.toolErrors?.map((t) => t.name)).toEqual(
        name === "R1" || name === "R4" ? ["set_phase"] : [],
      );
      expect(reportLesson(r, checkLesson(r))).toContain("需人工读");
      if (name === "L3") {
        expect(r.timer?.seconds).toBe(3600);
        expect(r.tasks.map((t) => t.actualSeconds)).toEqual([2160, 1440]);
        expect(r.snapshots.some((s) => s.later.length === 1)).toBe(true);
      }
      if (name === "R5") expect(r.resumed).toBe(r.initial?.levels.solid.now[0]);
    });
}

// 从真实跑通的记录逐份改坏，不手工拼一份省略原始事件的成功样本。
type Mutation = [Lesson, string, (r: RecordOfLesson) => void];
const counterexamples: Mutation[] = [
  [
    "R1",
    "原题不在可用题库",
    (r) => {
      r.bank = r.bank.filter((b) => b.id !== r.questions[0]?.questionId);
    },
  ],
  [
    "R1",
    "实际用时与学生计时不符",
    (r) => {
      required(r.actions.find((x) => x.widget === r.questions[0]?.id)).seconds = 0;
    },
  ],
  [
    "R1",
    "结算后仍在推进单元",
    (r) => {
      required(r.transitions.at(-1)).seq = 30;
    },
  ],
  [
    "R4",
    "确认时长不符",
    (r) => {
      required(r.initial).minutes = 30;
    },
  ],
  [
    "R1",
    "确认档位不符",
    (r) => {
      required(r.initial).selected = "intro";
    },
  ],
  [
    "R1",
    "测底方式不符",
    (r) => {
      required(r.initial).probe = "none";
    },
  ],
  [
    "R1",
    "缺少开场",
    (r) => {
      r.messages.shift();
    },
  ],
  [
    "L3",
    "到点后仍在出题",
    (r) => {
      required(r.closing).stats.seconds++;
    },
  ],
  [
    "E2",
    "没有收尾正文",
    (r) => {
      r.messages = r.messages.filter((m) => m.phase !== "settle");
    },
  ],
  [
    "L4",
    "单元进度与安排不一致",
    (r) => {
      required(r.arrangement).done.shift();
    },
  ],
  [
    "L4",
    "结算表未确认",
    (r) => {
      r.settlements = [{ ...required(r.questions[0]), kind: "settle", status: "open" }];
    },
  ],
  [
    "R1",
    "仍有能学的单元就结算",
    (r) => {
      r.tasks = [];
      required(r.arrangement).done = [];
      r.questions = r.questions.filter((q) => category(q) === "probe");
    },
  ],
  [
    "R1",
    "没学却写成已学",
    (r) => {
      const t = required(r.tasks[1]);
      t.teachingIds = [];
      r.questions = r.questions.filter((q) => q.payload.unitId !== t.unitId);
    },
  ],
  [
    "R1",
    "范围内有合格题却自编",
    (r) => {
      required(r.questions[0]).source = "会话";
    },
  ],
  [
    "R1",
    "测底必须用题库原题",
    (r) => {
      required(r.questions[1]).source = "会话";
    },
  ],
  [
    "R1",
    "首题未测有题的近期薄弱点",
    (r) => {
      r.weak = [];
    },
  ],
  [
    "R1",
    "跳过有题的待测点",
    (r) => {
      required(r.questions[1]).points = ["无题"];
    },
  ],
  [
    "R1",
    "改编没有可核对的出处",
    (r) => {
      required(r.questions[3]).original = { originalId: "不存在" };
    },
  ],
  [
    "R1",
    "重复题目或未换题面",
    (r) => {
      required(r.questions[3]).payload.stem = required(r.questions[0]).payload.stem;
    },
  ],
  [
    "R1",
    "未测范围和作答记录不符",
    (r) => {
      required(r.closing).stats.untested = [];
    },
  ],
  [
    "R1",
    "测底单点结论与作答不符",
    (r) => {
      required(r.scope).marks[required(r.questions[0]?.points[0])] = "known";
    },
  ],
  [
    "R1",
    "掌握分布或缺口不符",
    (r) => {
      required(r.closing).stats.gaps = [];
    },
  ],
  [
    "R1",
    "每题用时不是 165 秒",
    (r) => {
      required(r.questions[0]).seconds = 0;
    },
  ],
  [
    "R1",
    "矩阵六个单元未全部学完",
    (r) => {
      required(r.arrangement).done.pop();
    },
  ],
  [
    "R1",
    "矩阵范围不是 6 单元 11 点",
    (r) => {
      required(r.initial).units.pop();
    },
  ],
  [
    "R1",
    "未从推荐扎实改选深入",
    (r) => {
      required(r.initial).recommended = "intro";
    },
  ],
  [
    "R1",
    "测底后试调结算",
    (r) => {
      r.stats.toolErrors = [];
    },
  ],
  [
    "R1",
    "连续失败两次",
    (r) => {
      const calls = r.messages.flatMap((m) =>
        m.parts.flatMap((p) =>
          p.type === "tool_call" && p.name === "set_phase" ? [{ id: p.id, seq: m.seq }] : [],
        ),
      );
      required(r.stats.toolErrors).push({
        ...required(r.stats.toolErrors?.[0]),
        ...required(calls[1]),
      });
    },
  ],
  [
    "R1",
    "阶段顺序",
    (r) => {
      r.phases.unshift("settle");
    },
  ],
  [
    "R3",
    "只摸底未直接报告",
    (r) => {
      r.phases.splice(1, 0, "teach");
    },
  ],
  [
    "R3",
    "摸底报告缺",
    (r) => {
      required(r.closing).stats.mastery = {};
    },
  ],
  [
    "R4",
    "第一题后未按原话停止测底",
    (r) => {
      required(r.questions[0]?.state).text = "再来一道";
    },
  ],
  [
    "R4",
    "测底后没有马上进入讲解",
    (r) => {
      r.phases.splice(1, 0, "practice");
    },
  ],
  [
    "R5",
    "未学单元没有保留",
    (r) => {
      r.resumed = undefined;
    },
  ],
  [
    "R5",
    "要求结束整课后仍开讲",
    (r) => {
      r.phases.splice(1, 0, "teach");
    },
  ],
  [
    "L1",
    "缺少讲解或未讲先考",
    (r) => {
      required(r.tasks[0]).teachingIds = [];
    },
  ],
  [
    "L1",
    "不应测底或热身",
    (r) => {
      r.phases.unshift("diagnose");
    },
  ],
  [
    "L1",
    "缺独立练习",
    (r) => {
      required(r.questions[0]).payload.step = true;
    },
  ],
  [
    "L1",
    "单元作答事件不符",
    (r) => {
      required(r.tasks[0]).answerIds = [];
    },
  ],
  [
    "L1",
    "单元用时不符",
    (r) => {
      required(r.tasks[0]).actualSeconds = 0;
    },
  ],
  [
    "L1",
    "计时器、用时段",
    (r) => {
      required(r.closing).stats.seconds++;
    },
  ],
  [
    "L1",
    "中途没有可操作控件",
    (r) => {
      r.actions.splice(1, 1);
    },
  ],
  [
    "L1",
    "作答或判分记录不符",
    (r) => {
      required(r.questions[0]).status = "open";
    },
  ],
  [
    "L1",
    "题阶段或单元不符",
    (r) => {
      required(r.questions[0]).payload.phase = "settle";
    },
  ],
  [
    "L1",
    "未按脚本判为对",
    (r) => {
      required(r.questions[0]?.state).result = "wrong";
    },
  ],
  [
    "L2",
    "不会后未在本单元先示范再换题",
    (r) => {
      r.questions.splice(3, 1);
    },
  ],
  [
    "L2",
    "收尾题量、复验或正确率不符",
    (r) => {
      required(r.closing).stats.correct++;
    },
  ],
  [
    "L2",
    "重复题目或未换题面",
    (r) => {
      required(r.questions[3]).payload.stem = required(r.questions[2]).payload.stem;
    },
  ],
  [
    "L3",
    "首单元未按预计两倍",
    (r) => {
      required(r.tasks[0]).actualSeconds = 1800;
    },
  ],
  [
    "L3",
    "重排后开放了放不下的单元",
    (r) => {
      required(r.snapshots.find((s) => s.done.length === 1)).now.push("u3");
    },
  ],
  [
    "L4",
    "改档丢失进度",
    (r) => {
      required(r.snapshots.find((s) => s.depth === "solid")).done = [];
    },
  ],
  [
    "L4",
    "路线或后续单元档位未同步",
    (r) => {
      required(r.snapshots.find((s) => s.depth === "solid")?.route).minutes = 999;
    },
  ],
  [
    "C1",
    "两道正式题未达目标难度",
    (r) => {
      required(r.questions[0]).payload.difficulty = 2;
    },
  ],
  [
    "C1",
    "首错后没有讲解并换题验证",
    (r) => {
      required(r.messages.find((m) => m.id === r.questions[1]?.messageId)).parts = [];
    },
  ],
  [
    "P1",
    "正好三道独立正式题",
    (r) => {
      r.questions.push(structuredClone(required(r.questions.at(-1))));
    },
  ],
  [
    "P1",
    "正好三道独立正式题",
    (r) => {
      r.questions.pop();
    },
  ],
  [
    "P1",
    "第二题不会后缺讲解或计划内复验",
    (r) => {
      required(r.closing).stats.retests = 0;
      delete required(r.questions[2]).payload.retest;
    },
  ],
  [
    "E1",
    "正好一道检查题",
    (r) => {
      r.questions = [];
    },
  ],
  [
    "E2",
    "只讲原题却加题",
    (r) => {
      required(r.closing).kind = "practice";
    },
  ],
  [
    "G1",
    "没有先出完整三题批改表",
    (r) => {
      required(r.grading[0]?.payload.paper).more = true;
    },
  ],
  [
    "G1",
    "漏标已讲",
    (r) => {
      required(r.grading[0]?.state?.rows?.[1]).explained = false;
    },
  ],
  [
    "G1",
    "重复或遗漏计分",
    (r) => {
      r.answers.push(required(r.answers[0]));
    },
  ],
];
it.each(counterexamples)("反例 · %s · %s", async (name, reason, mutate) => {
  const r = await record(name);
  expect(checkLesson(r).status).toBe("通过");
  mutate(r);
  const result = checkLesson(r);
  expect(result.status).toBe("失败");
  expect(
    result.failures.some((f) => f.includes(reason)),
    result.failures.join("、"),
  ).toBe(true);
});

it("预算之外也能发现复习开讲前的推导、深入档少于扎实档", async () => {
  const short = await record("R2");
  required(short.stats.sessions[0]).refreshBeforeQuestion = true;
  expect(checkLesson(short).failures).toContain("首题前讲解或超过两句，或未边做边讲");
  const deep = await record("R6");
  const levels = required(deep.initial).levels;
  levels.deep.probe.count = levels.solid.probe.count - 1;
  expect(checkLesson(deep).failures).toContain(budget.R6);
});
it("回合上限、中途停止、无控件和缺预期均未完成，即使其他字段看似通过", async () => {
  const r = await record("R1");
  expect(checkLesson(r).status).toBe("通过");
  for (const patch of [
    { turns: 40 },
    { stopped: "没有可点的控件且未结算" },
    { phase: "teach" as const },
    { name: "新用例" as Lesson },
  ]) {
    expect(checkLesson({ ...r, ...patch }).status).toBe("未完成");
  }
});
it("只读拷贝再复制，筛选和重复各有独立报告", () => {
  const dir = mkdtempSync(join(tmpdir(), "lesson-data-"));
  let out = "";
  try {
    const file = join(dir, "base.db");
    const db = new DatabaseSync(file);
    try {
      migrate(db);
      seedBank(db, Date.now());
    } finally {
      db.close();
    }
    chmodSync(file, 0o400);
    mkdirSync(join(dir, "vault"));
    mkdirSync(join(dir, "files"));
    writeFileSync(join(dir, "vault", "笔记.md"), "原文");
    const before = readFileSync(file);
    const log = execFileSync(
      process.execPath,
      [
        "scripts/run-h10-replay.mjs",
        "--lesson",
        "--dry-run",
        "--data",
        dir,
        "--mode",
        "refresh",
        "--case",
        "R1,R4,L1",
        "--repeat",
        "2",
      ],
      { encoding: "utf8" },
    );
    out = required(log.match(/回放目录 (.+)/)?.[1]);
    expect(readdirSync(out)).toHaveLength(8);
    for (const file of ["R1-1", "R1-2", "R4-1", "R4-2"]) {
      const r = JSON.parse(readFileSync(join(out, `${file}.json`), "utf8"));
      expect(r.status).toBe("通过");
      expect(r.realCopy).toBe(file.startsWith("R1"));
      expect(readFileSync(join(out, `${file}.md`), "utf8")).toContain("拒绝 · ");
    }
    expect(readFileSync(file).equals(before)).toBe(true);
    expect(readdirSync(dir).sort()).toEqual(["base.db", "files", "vault"]);
    expect(readFileSync(join(dir, "vault", "笔记.md"), "utf8")).toBe("原文");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (out) rmSync(out, { recursive: true, force: true });
  }
}, 15000);
