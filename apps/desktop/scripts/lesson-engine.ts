import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup } from "node:sqlite";
import {
  type Arrangement,
  readArrangement,
  SessionEngine,
  StudyTimer,
  studyContinuation,
  submitArrangement,
  WIDGET_ASKS,
  type WidgetView,
} from "../../../packages/agent/src/index.ts";
import { rankedCandidates } from "../../../packages/agent/src/question-selection.ts";
import { answerEvidence, DAY_MS, lostPoints } from "../../../packages/agent/src/scope-evidence.ts";
import { tasksFor } from "../../../packages/agent/src/study-tasks.ts";
import { widgetSync } from "../../../packages/agent/src/widgets.ts";
import {
  type Database,
  migrate,
  openDatabase,
  readQuestionKnowledge,
  SettingsRepo,
} from "../../../packages/db/src/index.ts";
import { ModelService } from "../../../packages/models/src/index.ts";
import { writeModelUsage } from "../../../packages/server/src/model-usage.ts";
import { collectStats } from "./l-study-report.ts";
import {
  type Lesson,
  notes,
  type Position,
  script,
  seedBank,
  seedPace,
  studentAnswer,
} from "./lesson-cases.ts";
import { fauxLesson } from "./lesson-faux.ts";
import type { openReplayModel } from "./replay-model.ts";

type Model = Awaited<ReturnType<typeof openReplayModel>>;
export const maxTurns = 40;
function snapshot(database: Database, a: Arrangement, seconds: number) {
  const route = a.routeId ? widgetSync(database, a.routeId)?.state?.scope?.route : undefined;
  const level = a.levels[a.selected];
  return {
    version: a.version,
    depth: a.selected,
    done: a.done,
    active: a.active,
    now: level.now,
    later: level.later,
    seconds,
    target: a.targetMinutes,
    estimate: level.nowMinutes,
    route,
    units: a.units.map((u) => ({
      id: u.id,
      cost: u.levels[a.selected].estimatedMinutes,
      points: u.pointIds,
    })),
  };
}
function available(database: Database, sessionId: string, a: Arrangement, now: () => number) {
  const points = a.units.flatMap((u) => u.pointIds);
  if (!points.length) return [];
  return rankedCandidates(
    { database, sessionId, now, messageId: "", emit: () => {} },
    { subject: "数学", points, types: ["单选", "多选", "填空", "解答"], low: 1, high: 5 },
  ).map(({ id, type, level, tested }) => ({ id, type, level, tested }));
}
export function category(w: WidgetView): Position["kind"] {
  return w.payload.phase === "diagnose"
    ? "probe"
    : w.payload.step
      ? "step"
      : w.payload.retest
        ? "retest"
        : "formal";
}
const isQuestion = (w: WidgetView) => WIDGET_ASKS.some((k) => k === w.kind);
async function drive(
  name: Lesson,
  model: Model,
  dry: boolean,
  database: Database,
  work: string,
  realCopy: boolean,
) {
  const c = script(name);
  const db = database.sqlite;
  let time = Date.now();
  const now = () => time;
  migrate(db);
  if (!realCopy) {
    seedBank(db, time);
    if (name === "R1" || name === "R2") seedPace(db, time);
  }
  const vault = join(work, "vault");
  mkdirSync(vault, { recursive: true });
  if (c.mode === "learn" && !existsSync(join(vault, "行列式.md")))
    writeFileSync(join(vault, "行列式.md"), notes);
  const settings = new SettingsRepo(database.db);
  await settings.set("models.slots", { main: model.ref });
  await settings.set("notes.vaultPath", vault);
  await settings.set("study.timer", true);
  const models = new ModelService({
    secrets: model.secrets,
    compatible: model.compatible,
    ...(dry ? { withFaux: { tokensPerSecond: 0 } } : {}),
    onUsage: (record) => writeModelUsage(database, record),
  });
  const timer = new StudyTimer({ database, now });
  const engine = new SessionEngine({
    database,
    settings,
    models,
    timer,
    now,
    filesDir: join(work, "files"),
  });
  let id = "";
  if (dry) fauxLesson(models, database, name, () => id);
  const weak = [
    ...new Set(
      answerEvidence(database)
        .filter((e) => e.at <= time && time - e.at <= 30 * DAY_MS && lostPoints(e))
        .flatMap((e) => e.ids),
    ),
  ];
  let events = engine.send({
    text: c.text,
    subject: "数学",
    supportsArrangement: true,
    setup: { version: 2, mode: c.mode, ...c.setup },
  });
  const actions: { turn: number; label: string; widget?: string; seconds?: number }[] = [];
  const snapshots: ReturnType<typeof snapshot>[] = [];
  let initial: Arrangement | undefined;
  let bank: ReturnType<typeof available> = [];
  const capture = () => {
    const a = readArrangement(database, id);
    if (!a?.confirmed) return;
    if (!initial) {
      initial = a;
      bank = available(database, id, a, now);
    }
    const last = snapshots.at(-1);
    if (
      !last ||
      last.version !== a.version ||
      last.active !== a.active ||
      last.done.length !== a.done.length
    )
      snapshots.push(snapshot(database, a, timer.state(id)?.seconds ?? 0));
    return a;
  };
  let changed = false;
  let turns = 0;
  let stopped = "";
  const counts = { probe: 0, step: 0, formal: 0, retest: 0 };
  try {
    for (let turn = 1; turn <= maxTurns; turn++) {
      turns = turn;
      if (id) timer.busy(id, true);
      let finished = false;
      for await (const event of events) {
        if (event.type === "session") {
          id = event.sessionId;
          timer.activity(id, "lesson", "view");
          timer.busy(id, true);
        }
        if (event.type === "error") stopped = event.message;
        if (event.type === "done") finished = true;
        if (event.type === "widget" && event.widget.status === "open" && isQuestion(event.widget))
          timer.questionShown(id, event.widget.id);
        if (
          event.type === "phase" ||
          event.type === "plan" ||
          event.type === "study_setup" ||
          (event.type === "tool" &&
            event.status === "done" &&
            ["plan_update", "propose_study"].includes(event.name))
        ) {
          const a = capture();
          // 在上一单元真正写成完成、下一单元还没开始时提交。若模型一批连开两项，记录真实结果交验收判定。
          if (c.changeAfterFirst && !changed && a?.done.length === 1) {
            timer.checkpoint(id);
            const change = submitArrangement(
              database,
              id,
              { version: a.version, depth: c.changeAfterFirst },
              now(),
            );
            if (!change.applied) throw new Error("课中改档未生效");
            changed = true;
            actions.push({ turn, label: "第一单元后改为扎实" });
            timer.locationChanged(id);
            capture();
          }
        }
      }
      if (!id) throw new Error(stopped || "未创建会话");
      timer.busy(id, false);
      timer.checkpoint(id);
      await timer.checkDue(id);
      const a = capture();
      const view = await engine.getSession(id);
      if (!view) throw new Error("会话丢失");
      if (stopped || !finished) {
        stopped ||= "回合中断";
        break;
      }
      if (view.phase === "settle") {
        const settle = view.widgets.find((w) => w.kind === "settle" && w.status === "open");
        if (settle) {
          await engine.confirmSettle(settle.id, settle.state?.settle?.results);
          actions.push({ turn, label: "确认结算表", widget: settle.id });
        }
        break;
      }
      if (turn === maxTurns) break;
      const open = view.widgets.filter((w) => w.status === "open");
      const card = open.find((w) => w.kind === "arrangement")?.state?.arrangement;
      if (card) {
        const change = submitArrangement(
          database,
          id,
          { version: card.version, ...c.select },
          now(),
        );
        if (!change.continueTurn) throw new Error("确认安排未开始");
        const started = change.arrangement;
        actions.push({
          turn,
          label: `确认安排 · ${started.selected} · ${started.minutes === undefined ? "沿用推荐" : started.minutes === null ? "不限" : `${started.minutes} 分钟`} · ${started.probe ?? "无测底"}`,
        });
        timer.locationChanged(id);
        capture();
        events = engine.resume(id);
        continue;
      }
      const q = open.find(isQuestion);
      if (q) {
        const kind = category(q);
        counts[kind]++;
        const action = c.answer({ ...counts, kind });
        // 自由发言随第一张题卡一起提交，服务端从作答原文识别意图，避免先触发下一道题。
        const say = counts.probe === 1 && kind === "probe" ? c.say : undefined;
        const answer = say ? { unknown: true, text: say } : studentAnswer(db, q, action);
        const first =
          name === "L3" &&
          a?.active === initial?.active &&
          a &&
          tasksFor(database, a.id).find((t) => t.unitId === a.active);
        // L3 首单元耗时翻倍。最后一个能排入的单元跑到计时目标，实际走一次到点处理。
        const untilTarget =
          name === "L3" &&
          kind === "formal" &&
          a?.targetMinutes &&
          a.levels[a.selected].now.length === 1
            ? Math.max(0, a.targetMinutes * 60 - (timer.state(id)?.seconds ?? 0))
            : undefined;
        const seconds =
          first && kind === "formal"
            ? Math.max(
                0,
                Math.round(
                  2 * (first.estimatedSeconds ?? first.baseSeconds) -
                    (timer.state(id)?.seconds ?? 0),
                ),
              )
            : (untilTarget ?? (name === "R1" ? 165 : kind === "probe" ? 150 : 60));
        // 每分钟报告一次输入，长题不会触发睡眠或空闲回退。计时器、引擎、安排共享时钟。
        for (let remaining = seconds; remaining > 0; remaining -= 60) {
          time += Math.min(60, remaining) * 1000;
          timer.activity(id, "lesson", "input");
        }
        timer.checkpoint(id);
        actions.push({
          turn,
          widget: q.id,
          seconds,
          label: say
            ? `不会，留言「${say}」`
            : action === "不会"
              ? "不会"
              : `${action} · ${answer.choice?.join("") ?? answer.text}`,
        });
        events = engine.answer(q.id, answer);
        continue;
      }
      const control = open.find((w) => w.kind === "confirm" || w.kind === "scope");
      if (control) {
        const pick = control.payload.options?.[0]?.text;
        if (!pick) throw new Error("确认卡没有选项");
        actions.push({ turn, label: pick, widget: control.id });
        events = engine.answer(control.id, { choice: [pick] });
        continue;
      }
      if (timer.state(id)?.due?.kind === "time") {
        actions.push({ turn, label: "到点，选择结算" });
        events = engine.command({ sessionId: id, name: "settle" });
        continue;
      }
      stopped = "没有可点的控件且未结算";
      break;
    }
  } catch (error) {
    stopped = String(error);
  }
  timer.flush();
  const view = await engine.getSession(id);
  if (!view) throw new Error(stopped || "未创建会话");
  const a = readArrangement(database, id);
  const stats = collectStats(db, { session: id }, true);
  const transitions = db
    .prepare(`SELECT p.phase,m.seq FROM session_phases p LEFT JOIN messages m ON p.message_id=m.id
    WHERE p.session_id=? ORDER BY p.at,p.rowid`)
    .all(id)
    .map((row) => ({ phase: String(row.phase), seq: Number(row.seq) }));
  const phases = transitions.map((t) => t.phase);
  const segments = db
    .prepare("SELECT phase,node_id,seconds FROM study_time WHERE session_id=? ORDER BY rowid")
    .all(id);
  const answers = answerEvidence(database, id);
  const seq = (message: string) => view.messages.find((m) => m.id === message)?.seq ?? -1;
  const questions = view.widgets
    .filter(isQuestion)
    .map((w) => {
      const qid = w.questionId ?? "";
      const row = db.prepare("SELECT source,adapted_from FROM questions WHERE id=?").get(qid);
      const duration =
        db.prepare("SELECT duration_ms FROM answer_events WHERE id=?").get(w.eventId)
          ?.duration_ms ?? w.state?.durationMs;
      const action = actions.find((x) => x.widget === w.id);
      return {
        ...w,
        seq: seq(w.messageId),
        points: readQuestionKnowledge(db, { questionId: qid })[0]?.tested ?? [],
        source: String(row?.source ?? ""),
        original: JSON.parse(String(row?.adapted_from ?? "null")) as {
          originalId?: string;
          change?: string;
        } | null,
        seconds:
          duration == null
            ? w.payload.step
              ? action?.seconds
              : undefined
            : Number(duration) / 1000,
      };
    })
    .sort((x, y) => x.seq - y.seq);
  // 未发题、预算耗尽等可正常返回，单独保留这些工具的流程说明，不抄候选题全文。
  const notices = view.messages.flatMap((m) =>
    m.parts.flatMap((p) => {
      if (
        p.type !== "tool_result" ||
        p.isError ||
        typeof p.output !== "string" ||
        !p.output.startsWith("{")
      )
        return [];
      try {
        const data = JSON.parse(p.output);
        const reason = data.测底结束 ?? data.收尾 ?? (data.未发题 && data.说明);
        return typeof reason === "string" ? [{ id: p.id, seq: m.seq, reason }] : [];
      } catch {
        return [];
      }
    }),
  );
  const messages = view.messages.map((m) => ({
    ...m,
    parts: m.parts.filter((p) =>
      ["text", "tool_call", "figure", "answer", "command"].includes(p.type),
    ),
  }));
  const record = {
    name,
    dry,
    realCopy,
    turns,
    stopped,
    actions,
    phases,
    transitions,
    phase: view.phase,
    messages,
    notices,
    stats,
    initial,
    snapshots,
    arrangement: a,
    tasks: a ? tasksFor(database, a.id) : [],
    segments,
    timer: timer.state(id),
    closing: view.closing,
    continuation: studyContinuation(database, id),
    questions,
    bank,
    weak: weak.filter((p) => a?.units.some((u) => u.pointIds.includes(p))),
    answers,
    grading: view.widgets.filter((w) => w.kind === "grading"),
    settlements: view.widgets.filter((w) => w.kind === "settle"),
    scope: a?.routeId ? widgetSync(database, a.routeId)?.state?.scope : undefined,
  };
  // 结课记录先冻结，再用即将销毁的副本实际提交一次续学，不能只看入口存在。
  const resume = record.continuation;
  let resumed: string | undefined;
  if (name === "R5" && resume && view.phase === "settle") {
    const { version, arrangementId, unitId } = resume;
    try {
      const result = submitArrangement(
        database,
        id,
        { version, resume: { arrangementId, unitId } },
        now(),
      );
      if (result.applied && result.continueTurn && result.arrangement.probe === "none")
        resumed = result.arrangement.active;
    } catch (error) {
      record.actions.push({ turn: turns, label: `续学提交失败 · ${String(error)}` });
    }
  }
  return { ...record, resumed };
}
export type RecordOfLesson = Awaited<ReturnType<typeof drive>>;

export async function replayLesson(name: Lesson, model: Model, dry: boolean, data?: string) {
  const work = mkdtempSync(join(tmpdir(), "vesper-lesson-work-"));
  try {
    const realCopy = name === "R1" && (!!data || !dry);
    const path = realCopy ? join(work, "lesson.db") : ":memory:";
    if (data) {
      if (realCopy) {
        const base = join(data, "base.db");
        copyFileSync(base, path);
        chmodSync(path, 0o600);
        if (existsSync(`${base}-wal`)) {
          copyFileSync(`${base}-wal`, `${path}-wal`);
          chmodSync(`${path}-wal`, 0o600);
        }
      }
      for (const dir of realCopy
        ? ["files", "vault"]
        : script(name).mode === "learn"
          ? ["vault"]
          : []) {
        const src = join(data, dir);
        if (existsSync(src))
          cpSync(src, join(work, dir), {
            recursive: true,
            filter: (path) => !lstatSync(path).isSymbolicLink(),
          });
      }
    } else if (realCopy) await backup(model.source, path);
    const database = openDatabase(path);
    try {
      return await drive(name, model, dry, database, work, realCopy);
    } finally {
      database.close();
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
