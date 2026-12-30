import {
  displayStudyMinutes,
  estimateStudy,
  type GradedStudyQuestion,
  isStudySetup,
  newId,
  normalizeStudySetup,
  POINT_BY_ID,
  POINTS,
  paperReviewUnits,
  quickReview,
  routeKind,
  STUDY_COSTS,
  STUDY_DEPTHS,
  STUDY_MODES,
  type StudyDepth,
  type StudyMode,
  type StudySetupV2,
  type StudyUnitDraft,
  type StudyUnitScope,
  spokenMode,
  studyGoal,
  studyTargetMinutes,
  tierAt,
  validateStudyUnits,
} from "@vesper/core";
import { type Database, type MessagePart, STUDY_SETUP_KEY } from "@vesper/db";
import { notesAllowed } from "./note-access.ts";
import { noteHistory } from "./note-session.ts";
import { readableVault } from "./note-vault.ts";
import { nextProbeCosts, probeSpentMinutes } from "./probe-budget.ts";
import { atomic } from "./study/study-days.ts";
import {
  evaluatedUnits,
  historyBrief,
  type LessonLink,
  lessonForStart,
  matchingLesson,
  refreshLesson,
} from "./study-history.ts";
import {
  practiceCounts,
  saveTasks,
  startTask,
  taskPace,
  tasksFor,
  timerDisabled,
  updateTask,
} from "./study-tasks.ts";
import type {
  Phase,
  ScopeGroup,
  ScopeRoute,
  StudyArrangement,
  ToolContext,
  ToolDef,
  WidgetView,
} from "./types.ts";

export const arrangementCommand = "study-arrangement-v1";
export function supportsArrangement(database: Database, id: string) {
  return !!database.sqlite
    .prepare(`SELECT 1 FROM messages m,json_each(m.parts) p WHERE m.session_id=? AND m.seq=0
 AND p.value->>'$.type'='command' AND p.value->>'$.name'=?`)
    .get(id, arrangementCommand);
}

type Options = Pick<StudySetupV2, "depth" | "minutes" | "probe" | "probeOnly" | "questionCount"> & {
  questionNos?: string[];
  unitIds?: string[];
};
export interface ArrangementChange extends Options {
  version: number;
  restore?: boolean;
  resume?: { arrangementId: string; unitId: string };
}
export interface Arrangement extends StudyArrangement, Options {
  id: string;
  title: string;
  reason: string;
  selected: StudyDepth;
  levels: ReturnType<typeof estimateStudy>["levels"];
  units: ReturnType<typeof estimateStudy>["units"];
  targetMinutes: number | null;
  confirmed: boolean;
  source: StudyUnitDraft[];
  materials: string[];
  gradingId?: string;
  graded?: GradedStudyQuestion[];
  planId?: string;
  routeId?: string;
  previousId?: string;
  previousLesson?: LessonLink;
  paused?: { phase: Phase; setup: StudySetupV2; timer: string | null; atSeconds?: number };
  done: string[];
  active?: string;
  /** 已开始的单元沿用当时档位，连续调整也不能改变。 */
  startedDepths?: Record<string, StudyDepth>;
  spent: number;
  paceFactor?: number;
  gradingWaitMs?: number;
  /** 插入试卷和接回原安排时，排除另一份安排已经使用的时间。 */
  offsetSeconds?: number;
  fixedQuantity?: boolean;
  skipped?: string[];
  reopened?: string[];
  previousSeconds?: number;
}
type Proposal = {
  title: string;
  mode: StudyMode;
  recommended: StudyDepth;
  reason: string;
  units: (StudyUnitDraft & { effort?: number })[];
};
const list = { type: "array", items: { type: "string" } };
const string = { type: "string" };
const questionType = { type: "string", enum: ["choice", "multi", "blank", "essay"] };
export const proposeStudy: ToolDef<Proposal> = {
  name: "propose_study",
  description: "按本次学习情况提交教学单元。目标、依据、前置、完成条件和逐档增量必填。",
  parameters: {
    type: "object",
    properties: {
      title: { ...string, description: "非空的学习主题" },
      mode: {
        type: "string",
        enum: Object.keys(STUDY_MODES).filter((m) => m !== "paper-review"),
        description:
          "从零学习 learn，复习查漏 refresh，拔高训练 challenge，专项练习 practice，题目讲解 explain。",
      },
      recommended: { type: "string", enum: STUDY_DEPTHS },
      reason: { ...string, description: "推荐该档的具体理由，不能为空" },
      units: {
        type: "array",
        minItems: 1,
        items: {
          type: "object",
          properties: {
            id: { ...string, description: "唯一短 id，不含首尾空格" },
            kind: {
              type: "string",
              enum: ["lesson", "question"],
              description: "通常用 lesson，专项每题一个 question，题目讲解只用一个 lesson。",
            },
            goal: { ...string, description: "具体目标，不重复单元。同法多题写明条件或问法差异。" },
            pointIds: {
              ...list,
              description:
                "逐字复制开场资料按考纲分组或必要前置中的完整细点 id（含 #）。从零学习每单元必填。测底给待测细点。讲原题找不到匹配时填 [] 并引用材料。",
            },
            leaves: {
              ...list,
              description: "建议省略，让程序推导。若填须包含 pointIds 中每项 # 前的完整路径。",
            },
            materials: {
              ...list,
              description:
                '学生文字固定填 ["原话"]，不抄内容。图片填图片1，文件填原文件名，笔记填返回的 path。无则填 []。',
            },
            required: {
              ...list,
              description:
                "必需前置的单元短 id，须覆盖本单元各档。不得自指、循环或与 optional 重复。无则 []。",
            },
            optional: { ...list, description: "其他可选前置的单元短 id，无则 []。" },
            completion: { ...string, description: "可检查的完成条件，不能为空" },
            additions: {
              type: "object",
              properties: { intro: string, solid: string, deep: string, advanced: string },
              description:
                "至少一个单元及每道专项题从 intro 起填。每个单元从首个适用档连续填到 advanced，不跳档，省略未适用的低档，不填空串。学生会看到，写他能学会什么，不写备课说明。",
            },
            exercise: {
              type: "object",
              description: "专项每单元必填 type，另有复验时 retest 也填题型，不能填布尔值。",
              properties: {
                type: questionType,
                difficulty: {
                  type: "integer",
                  minimum: 1,
                  maximum: 5,
                  description: "学生明确指定正式题难度时填，未指定则省略。",
                },
                retest: questionType,
                guided: { type: "boolean" },
                reteach: { type: "boolean" },
              },
              required: ["type"],
            },
          },
          required: [
            "id",
            "kind",
            "goal",
            "pointIds",
            "materials",
            "required",
            "optional",
            "completion",
            "additions",
          ],
        },
      },
    },
    required: ["title", "mode", "recommended", "reason", "units"],
  },
  summary: () => "安排学习",
  run: async (ctx, input) => propose(ctx, input),
};

function session(database: Database, id: string) {
  const row = database.sqlite
    .prepare(
      "SELECT setup,subject,phase,timer FROM sessions WHERE id=? AND archived_from IS NULL AND parent_id IS NULL AND origin IS NULL",
    )
    .get(id);
  if (!row || !supportsArrangement(database, id)) throw new Error("此会话未启用学习安排");
  return {
    setup: JSON.parse(String(row.setup)) as StudySetupV2,
    subject: row.subject as string | null,
    phase: row.phase as Phase | null,
    timer: row.timer as string | null,
  };
}
/** 同一版本返回同一份切分和估时。实时进度单列，不随计时刷新而改变提交回执。 */
export function readArrangement(database: Database, id: string): Arrangement | null {
  const row = database.sqlite
    .prepare(
      "SELECT state FROM widgets WHERE session_id=? AND kind='arrangement' AND status!='expired' ORDER BY rowid DESC LIMIT 1",
    )
    .get(id);
  if (!row) return null;
  const a = JSON.parse(String(row.state)).arrangement as Arrangement;
  // 同批提交、确认后才首次补查或断线恢复时，沿用落库的工具结果。
  if (
    a?.mode === "explain" &&
    !a.pointLookupMiss &&
    !a.units.some((u) => u.pointIds.length) &&
    missedPoints(database, id)
  )
    a.pointLookupMiss = true;
  return a;
}

function missedPoints(database: Database, id: string) {
  const row = database.sqlite
    .prepare(`SELECT p.value->>'$.output' AS output
    FROM messages m,json_each(m.parts) p WHERE m.session_id=? AND m.role='tool'
    AND p.value->>'$.name'='find_points' AND p.value->>'$.isError' IS NOT 1
    ORDER BY m.seq DESC,p.key DESC LIMIT 1`)
    .get(id);
  const output = String(row?.output ?? "");
  return output.includes('"pointLookupMiss":true');
}

export function arrangementProgress(database: Database, id: string) {
  const a = readArrangement(database, id);
  if (!a?.confirmed) return null;
  const progress = progression(database, id, a);
  const skipped = tasksFor(database, a.id)
    .filter((t) => t.excluded === "skip" || t.status === "skipped")
    .map((t) => t.unitId);
  return { ...progress, done: progress.done.filter((k) => !skipped.includes(k)), skipped };
}

function options(a: Options): Options {
  const { depth, minutes, probe, probeOnly, questionCount, questionNos, unitIds } = a;
  return Object.fromEntries(
    Object.entries({
      depth,
      minutes,
      probe,
      probeOnly,
      questionCount,
      questionNos,
      unitIds,
    }).filter(([, v]) => v !== undefined),
  );
}

function select(ids: string[] | undefined, available: string[]) {
  if (ids === undefined) return;
  if (
    !Array.isArray(ids) ||
    !ids.length ||
    ids.some((id) => !available.includes(id)) ||
    new Set(ids).size !== ids.length
  )
    throw new Error("选项重复、为空或超出安排");
  return new Set(ids);
}

function exerciseUnits(units: StudyUnitDraft[], count: number) {
  if (!Number.isSafeInteger(count) || count < 1 || count > 500)
    throw new Error("专项题量应为 1 至 500 道");
  const result = units.slice();
  for (let i = units.length; i < count; i++) {
    const template = units[i % units.length];
    if (!template) throw new Error("缺少专项题目");
    result.push({
      ...template,
      id: `repeat:${i + 1}:${template.id}`,
      goal: `${template.goal}（第 ${i + 1} 道，换题面）`,
    });
  }
  return result;
}

function probesIssued(database: Database, id: string) {
  return Number(
    database.sqlite
      .prepare(
        `SELECT count(*) AS n FROM widgets WHERE session_id=? AND question_id IS NOT NULL AND payload->>'$.phase'='diagnose' AND payload->>'$.step' IS NOT 1`,
      )
      .get(id)?.n,
  );
}

function sessionSeconds(database: Database, id: string) {
  return Number(
    database.sqlite
      .prepare("SELECT coalesce(sum(seconds),0) s FROM study_time WHERE session_id=?")
      .get(id)?.s,
  );
}

function hasPlan(database: Database, a: Base) {
  return a.planId && database.sqlite.prepare("SELECT 1 FROM plans WHERE id=?").get(a.planId);
}

function progression(database: Database, id: string, a: Base) {
  const db = database.sqlite;
  if (!a.confirmed) return { spent: 0, done: [] as string[], active: "", used: 0 };
  const graph = hasPlan(database, a);
  const done = graph ? [] : [...(a.done ?? [])];
  let active = graph ? "" : (a.active ?? "");
  if (graph && a.planId) {
    const rows = db
      .prepare("SELECT id,status FROM plan_nodes WHERE plan_id=? AND status!='todo' ORDER BY ord")
      .all(a.planId);
    for (const row of rows) {
      const unit = String(row.id).slice(a.planId.length + 1);
      if (row.status === "doing") {
        if (active) throw new Error("有多个进行中的单元");
        active = unit;
      } else done.push(unit);
    }
  }
  const used = active
    ? Number(
        db
          .prepare("SELECT sum(seconds) AS s FROM study_time WHERE session_id=? AND node_id=?")
          .get(id, `${a.planId ?? a.id}:${active}`)?.s ?? 0,
      ) / 60
    : 0;
  const spent = Math.max(0, sessionSeconds(database, id) - (a.offsetSeconds ?? 0)) / 60;
  const prior = active
    ? tasksFor(database, a.id).find((t) => t.unitId === active)?.priorSeconds
    : 0;
  return { spent, done, active, used: Math.max(0, used - (prior ?? 0) / 60) };
}

type Base = Pick<
  Arrangement,
  | "id"
  | "version"
  | "mode"
  | "title"
  | "reason"
  | "recommended"
  | "confirmed"
  | "source"
  | "materials"
> &
  Partial<
    Pick<
      Arrangement,
      | "planId"
      | "routeId"
      | "previousId"
      | "previousLesson"
      | "gradingId"
      | "graded"
      | "units"
      | "selected"
      | "startedDepths"
      | "done"
      | "active"
      | "offsetSeconds"
      | "paceFactor"
      | "fixedQuantity"
      | "reopened"
      | "previousSeconds"
      | "skipped"
      | "gradingWaitMs"
    >
  > &
  Options;

// 草稿只依赖已核实的材料、教学单元和已落库的进度。不读会回写的路线或计时器视图。
function calculate(
  database: Database,
  id: string,
  a: Base,
  patch: Options,
  reflow: { allowedNow?: string[]; targetMinutes?: number; afterProbe?: boolean; at?: number } = {},
  resumeProgress?: ReturnType<typeof progression>,
): Arrangement {
  const choice = { ...options(a), ...options(patch) };
  if (a.graded) {
    if (patch.questionNos && !patch.unitIds) delete choice.unitIds;
    if (patch.unitIds && !patch.questionNos) delete choice.questionNos;
    if (choice.probeOnly === true) {
      choice.depth = "intro";
      delete choice.probeOnly;
    }
  }
  const { questionNos, unitIds, ...setup } = choice;

  if (!isStudySetup({ version: 2, mode: a.mode, ...setup })) throw new Error("学习设置无效");
  if (questionNos !== undefined && !a.graded) throw new Error("只有批改表能选题号");
  const selected = choice.depth ?? a.selected ?? a.recommended;
  const { done, spent, active, used } = resumeProgress ?? progression(database, id, a);
  if (a.graded && selected === "intro" && (active || done.length))
    throw new Error("已经开始讲评，不能切回只批改");
  if (choice.probeOnly && (active || done.length)) throw new Error("已经开讲，不能切回只做测底");
  // 早期保存的安排只有一个 tier。只在预览或继续执行时展开，不改写旧会话。
  const assessed =
    (a.mode === "learn" || a.mode === "refresh") && a.source.some((u) => !u.tiers)
      ? evaluatedUnits(database, a.source, Date.now(), selected)
      : a.source;
  const source = assessed.map((u) =>
    u.tiers ? { ...u, tier: u.tiers[a.startedDepths?.[u.id] ?? selected] } : u,
  );
  let drafts = source;
  if (a.graded) {
    const nos = select(
      questionNos,
      a.graded.map((q) => q.id),
    );
    drafts = paperReviewUnits(a.graded.filter((q) => !nos || nos.has(q.id)));
  }
  if (a.mode === "practice") drafts = exerciseUnits(drafts, choice.questionCount ?? drafts.length);
  const chosen = select(
    unitIds,
    drafts.map((u) => u.id),
  );
  if (chosen)
    drafts = drafts
      .filter((u) => chosen.has(u.id))
      .map((u) => ({ ...u, optional: u.optional.filter((dep) => chosen.has(dep)) }));
  const started = new Set([...done, ...(active ? [active] : [])]);
  const previous = new Map(a.units?.map((u) => [u.id, u]));
  for (const key of started) {
    const draft = drafts.find((u) => u.id === key);
    if (!draft || JSON.stringify(draft.review) !== JSON.stringify(previous.get(key)?.review))
      throw new Error("不能更改已开始的单元");
  }
  const startedDepths = Object.fromEntries(
    [...started].map((key) => [
      key,
      Object.hasOwn(a.startedDepths ?? {}, key)
        ? (a.startedDepths?.[key] ?? selected)
        : (a.selected ?? selected),
    ]),
  );
  const snapshot = active
    ? tasksFor(database, a.id).find((t) => t.unitId === active)?.estimatedSeconds
    : undefined;
  const remaining = active
    ? Math.max(
        0,
        (snapshot === undefined
          ? (previous.get(active)?.levels[startedDepths[active] ?? selected].estimatedMinutes ?? 0)
          : snapshot / 60) - used,
      )
    : 0;
  const scope: StudyUnitScope = {
    pointIds: a.source.flatMap((u) => u.pointIds),
    leaves: a.source.flatMap((u) => u.leaves),
    materials: a.materials,
  };
  // 结束测底后不能二次预留。尚在测底时，本次累计已经包含刚才测过的部分。
  const probing = a.confirmed && a.mode === "refresh" && choice.probe !== "none";
  const diagnosing = probing && !reflow.afterProbe && session(database, id).phase === "diagnose";
  const probeSpent = probing ? Math.min(spent, probeSpentMinutes(database, id)) : 0;
  const probeCount = probing ? probesIssued(database, id) : 0;
  const nextProbeMinutes =
    diagnosing && quickReview({ mode: a.mode, ...setup })
      ? nextProbeCosts(
          database,
          id,
          [...new Set(drafts.flatMap((u) => u.pointIds))],
          reflow.at ?? Date.now(),
        )
      : undefined;
  const estimated = estimateStudy({
    ...(probing && !diagnosing ? { probes: [] } : {}),
    mode: a.mode,
    scope,
    units: drafts,
    recommended: a.recommended,
    ...setup,
    paceFactor: a.paceFactor ?? 1,
    progress: {
      startedDepths,
      spent,
      probeSpent,
      probeCount,
      diagnosing,
      ...(nextProbeMinutes ? { nextProbeMinutes } : {}),
      done,
      ...(a.reopened ? { reopened: a.reopened } : {}),
      ...(reflow.allowedNow ? { allowedNow: reflow.allowedNow } : {}),
      ...(reflow.targetMinutes ? { targetMinutes: reflow.targetMinutes } : {}),
      ...(active ? { active: { id: active, remaining } } : {}),
    },
  });
  const level = estimated.levels[selected];
  const targetMinutes = studyTargetMinutes(choice.minutes, level.nowMinutes);
  const base = { ...a };
  if (a.graded) {
    delete base.questionNos;
    delete base.unitIds;
    delete base.probeOnly;
  }
  return {
    ...base,
    ...choice,
    ...estimated,
    source,
    selected,
    targetMinutes,
    spent,
    done,
    active,
    startedDepths,
  };
}

function checkVersion(a: Arrangement, change: ArrangementChange) {
  if (!change || !Number.isSafeInteger(change.version) || change.version < 1)
    throw new Error("请提供安排版本");
  return a.version === change.version;
}
export function previewArrangement(
  database: Database,
  id: string,
  change: ArrangementChange,
  at = Date.now(),
) {
  session(database, id);
  const a = readArrangement(database, id);
  if (!a) throw new Error("还没有学习安排");
  if (!checkVersion(a, change) || a.paused) return a;
  if (change.resume !== undefined) return prepareContinuation(database, id, a, change).next;
  return calculate(database, id, refreshLesson(database, a, at), change, { at });
}

function scopeWidget(a: Arrangement, messageId: string): WidgetView {
  if (!a.routeId) throw new Error("缺少路线 id");
  const level = a.levels[a.selected];
  const byId = new Map(a.units.map((u) => [u.id, u]));
  const points = (keys: string[]) => [...new Set(keys.flatMap((k) => byId.get(k)?.pointIds ?? []))];
  const now = points(
    a.probeOnly
      ? a.units.filter((u) => u.levels[a.selected].estimatedMinutes > 0).map((u) => u.id)
      : [...a.done, ...level.now],
  );
  const later = points(level.later).filter((p) => !now.includes(p));
  const done = points(a.done.filter((k) => !a.skipped?.includes(k))).filter(
    (p) => !points(level.now).includes(p),
  );
  const groups = new Map<string, ScopeGroup>();
  for (const id of [...now, ...later]) {
    const p = POINT_BY_ID.get(id);
    if (!p) throw new Error("细点不存在");
    const group = groups.get(p.leaf) ?? {
      leaf: p.leaf,
      name: p.leaf.split("/").at(-1) ?? p.leaf,
      role: "core",
      points: [],
    };
    group.points.push({ id, name: p.name });
    groups.set(p.leaf, group);
  }
  const route: ScopeRoute = {
    kind: routeKind({ version: 2, mode: a.mode }) ?? "topic",
    depth: a.selected,
    minutes: a.targetMinutes,
    now,
    later,
    pins: {},
    details: {
      queue: [...now, ...later],
      done,
      completed: done,
      totalMinutes: displayStudyMinutes(level.minutes),
      thisMinutes: displayStudyMinutes(level.nowMinutes),
      laterMinutes: displayStudyMinutes(level.laterMinutes),
      teachingMinutes: displayStudyMinutes(
        level.nowMinutes - level.wrapMinutes - level.probe.minutes,
      ),
      budget: a.targetMinutes,
      share: 0,
      compressible: [...now, ...later].filter((id) =>
        a.units
          .filter((u) => u.pointIds.includes(id))
          .every((u) => tierAt(u, a.startedDepths?.[u.id] ?? a.selected) === "known"),
      ),
      sessionsLeft: level.sessionsLeft ?? 0,
    },
  };
  return {
    id: a.routeId,
    kind: "scope",
    messageId,
    questionId: null,
    eventId: null,
    status: "answered",
    payload: {
      stem: "学习路线",
      title: a.title,
      purpose: "learning",
      scope: [...groups.values()],
      arrangementVersion: a.version,
      probeCap: level.probe.count,
      ...(level.probe.count
        ? {
            probeBudget: {
              limit: level.probe.timeLimit,
              ...(quickReview(a)
                ? { paceFactor: a.paceFactor ?? 1 }
                : { next: STUDY_COSTS.probe * (a.paceFactor ?? 1) }),
            },
          }
        : {}),
    },
    state: {
      scope: { marks: {}, route, ...(level.probe.retest ? { retest: level.probe.retest } : {}) },
    },
  };
}

function saveWidget(database: Database, id: string, w: WidgetView, at: number) {
  database.sqlite
    .prepare(`INSERT INTO widgets(id,session_id,message_id,kind,payload,state,status,created_at,answered_at)
 VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,state=excluded.state,status=excluded.status,answered_at=coalesce(widgets.answered_at,excluded.answered_at)`)
    .run(
      w.id,
      id,
      w.messageId,
      w.kind,
      JSON.stringify(w.payload),
      JSON.stringify(w.state),
      w.status,
      at,
      w.status === "open" ? null : at,
    );
}

function saveCard(
  database: Database,
  id: string,
  a: Arrangement,
  messageId: string,
  at: number,
  direct = false,
) {
  const w: WidgetView = {
    id: a.id,
    kind: "arrangement",
    messageId,
    questionId: null,
    eventId: null,
    status: a.confirmed ? "answered" : "open",
    payload: { stem: a.title, ...(direct ? { direct: true } : {}) },
    state: { arrangement: a },
  };
  saveWidget(database, id, w, at);
  if (a.confirmed) startTask(database, id, a);
  return w;
}

/** 只改安排，不覆盖任务快照和首次确认时间。 */
function saveProgress(database: Database, a: Arrangement) {
  database.sqlite
    .prepare("UPDATE widgets SET state=json_set(state,'$.arrangement',json(?)) WHERE id=?")
    .run(JSON.stringify(a), a.id);
}

function writeRoute(
  database: Database,
  id: string,
  a: Arrangement,
  messageId: string,
  at: number,
  create: boolean,
) {
  const route = scopeWidget(a, messageId);
  const prior = database.sqlite.prepare("SELECT state FROM widgets WHERE id=?").get(route.id);
  if (prior && route.state?.scope) {
    // 重排给的是还能测几题，路线记录含已发题在内的上限。末题仍等作答时也要保留。
    if (route.payload.probeCap || (quickReview(a) && session(database, id).phase === "diagnose"))
      route.payload.probeCap = (route.payload.probeCap ?? 0) + probesIssued(database, id);
    const { retest: _priorRetest, ...previous } = JSON.parse(String(prior.state)).scope;
    route.state.scope = {
      ...previous,
      ...(route.state.scope.retest ? { retest: route.state.scope.retest } : {}),
      route: route.state.scope.route,
    };
  }
  if (prior || create) saveWidget(database, id, route, at);
  return route;
}

function writePlan(
  database: Database,
  id: string,
  a: Arrangement,
  at: number,
  diagnosing: boolean,
  autoStart: boolean,
) {
  const db = database.sqlite;
  const planId = a.planId ?? newId(at);
  const level = a.levels[a.selected];
  const keep = new Set([...a.done, ...level.now]);
  db.prepare("UPDATE plans SET active=0 WHERE session_id=?").run(id);
  db.prepare(
    "INSERT INTO plans(id,session_id,title,created_at,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET active=1,updated_at=excluded.updated_at",
  ).run(planId, id, a.title, at, at);
  db.prepare("DELETE FROM plan_edges WHERE plan_id=?").run(planId);
  db.prepare("DELETE FROM plan_nodes WHERE plan_id=? AND status='todo'").run(planId);
  const insert = db.prepare(
    "INSERT INTO plan_nodes(id,plan_id,label,detail,point_ids,status,ord) VALUES(?,?,?,?,?,?,?)",
  );
  const edge = db.prepare("INSERT INTO plan_edges(plan_id,from_id,to_id) VALUES(?,?,?)");
  for (const [i, u] of a.units.entries()) {
    if (!keep.has(u.id)) continue;
    const key = `${planId}:${u.id}`;
    if (a.done.includes(u.id) || a.active === u.id) {
      db.prepare("UPDATE plan_nodes SET ord=? WHERE id=?").run(i, key);
      continue;
    }
    const doing = autoStart && !diagnosing && !a.active && u.id === level.now[0];
    insert.run(
      key,
      planId,
      studyGoal(u, a).slice(0, 24),
      u.levels[a.selected].content,
      JSON.stringify(u.pointIds),
      doing ? "doing" : "todo",
      i,
    );
  }
  for (const u of a.units)
    if (keep.has(u.id))
      for (const dep of u.required)
        if (keep.has(dep)) edge.run(planId, `${planId}:${dep}`, `${planId}:${u.id}`);
  a.planId = planId;
  if (autoStart && !diagnosing && !a.active) a.active = level.now[0] ?? "";
  if (a.active && !Object.hasOwn(a.startedDepths ?? {}, a.active))
    a.startedDepths = { ...a.startedDepths, [a.active]: a.selected };
}

function setSession(
  database: Database,
  id: string,
  setup: StudySetupV2,
  phase: Phase | null,
  at: number,
  messageId: string,
  timer: string | null = null,
) {
  const db = database.sqlite;
  const old = db.prepare("SELECT phase FROM sessions WHERE id=?").get(id)?.phase;
  db.prepare("UPDATE sessions SET setup=?,phase=?,timer=?,updated_at=? WHERE id=?").run(
    JSON.stringify(setup),
    phase,
    timer,
    at,
    id,
  );
  if (phase && phase !== old)
    db.prepare(
      "INSERT INTO session_phases(id,session_id,phase,message_id,reason,at) VALUES(?,?,?,?,?,?)",
    ).run(newId(at), id, phase, messageId, "按学习安排继续", at);
}

function ready(a: Arrangement) {
  const level = a.levels[a.selected];
  return (
    level.now.length ||
    level.probe.count ||
    (!level.later.length &&
      (a.done.length ||
        (a.mode === "refresh" && !a.probeOnly) ||
        (a.mode === "paper-review" && a.selected === "intro")))
  );
}

function apply(
  database: Database,
  id: string,
  a: Arrangement,
  at: number,
  messageId: string,
  direct = false,
  resuming = false,
) {
  if (!a.confirmed && !ready(a)) throw new Error("没有可开始的完整单元，请调整时间、范围或档位");
  const { setup, phase } = session(database, id);
  const level = a.levels[a.selected];
  const diagnosing =
    level.probe.count > 0 ||
    (phase === "diagnose" && quickReview(a) && !!unfinishedQuestion(database, id));
  const initial: Phase = diagnosing
    ? "diagnose"
    : !level.now.length
      ? "settle"
      : a.mode === "paper-review"
        ? "review"
        : a.mode === "challenge" || a.mode === "practice"
          ? "practice"
          : "teach";
  const next =
    a.confirmed && phase && !["diagnose", "settle"].includes(phase) && level.now.length
      ? phase
      : initial;
  const first = !a.confirmed;
  a.initialMinutes ??= level.nowMinutes;
  a.confirmed = true;
  a.version++;
  const resultOnly = a.mode === "paper-review" && a.selected === "intro";
  if (!resultOnly) a.routeId ??= newId(at);
  const updated: StudySetupV2 = {
    ...setup,
    version: 2,
    mode: a.mode,
    depth: a.selected,
    minutes: a.targetMinutes,
    probe: a.probe ?? "none",
    probeOnly: a.probeOnly ?? false,
    ...(a.questionCount ? { questionCount: a.questionCount } : {}),
  };
  if (!resultOnly && (first || hasPlan(database, a)))
    writePlan(database, id, a, at, diagnosing, first || resuming);
  else if (resuming && !a.active) a.active = level.now[0] ?? "";
  const route = resultOnly ? null : writeRoute(database, id, a, messageId, at, first);
  setSession(database, id, updated, next, at, messageId);
  database.sqlite
    .prepare(
      "INSERT INTO settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
    )
    .run(STUDY_SETUP_KEY, JSON.stringify({ setup: updated }), at);
  if (first) saveCard(database, id, a, messageId, at, direct);
  else {
    saveProgress(database, a);
    if (resuming) startTask(database, id, a);
  }
  return { route, phase: next };
}

function studentCommand(database: Database, id: string, text: string, at: number) {
  const messageId = newId(at);
  database.sqlite
    .prepare(`INSERT INTO messages(id,session_id,seq,role,phase,parts,created_at)
 SELECT ?,?,(SELECT coalesce(max(seq),-1)+1 FROM messages WHERE session_id=?),'user',phase,?,? FROM sessions WHERE id=?`)
    .run(
      messageId,
      id,
      id,
      JSON.stringify([{ type: "command", name: "arrangement", text }]),
      at,
      id,
    );
  return messageId;
}

export function submitArrangement(
  database: Database,
  id: string,
  change: ArrangementChange,
  at = Date.now(),
) {
  return atomic(database.sqlite, () => {
    const { phase } = session(database, id);
    const current = readArrangement(database, id);
    if (!current) throw new Error("还没有学习安排");
    if (!checkVersion(current, change))
      return { applied: false, continueTurn: false, arrangement: current };
    if (change.resume !== undefined) return resumeStudy(database, id, current, change, at);
    if (change.restore === true) return restore(database, id, current, at);
    if (current.paused) throw new Error("请先完成批改");
    const a = calculate(database, id, refreshLesson(database, current, at), change, { at });
    if (change.questionCount !== undefined) a.fixedQuantity = true;
    const messageId = studentCommand(
      database,
      id,
      current.confirmed
        ? "【学习安排】已调整，保留进度。"
        : "【学习安排】开始学习。按已确认安排直接继续。",
      at,
    );
    const direct = database.sqlite
      .prepare("SELECT payload->>'$.direct' AS direct FROM widgets WHERE id=?")
      .get(a.id)?.direct;
    const next = apply(database, id, a, at, messageId, !!direct);
    const startTeaching = phase === "diagnose" && quickReview(current) && next.phase === "teach";
    return { applied: true, continueTurn: !current.confirmed || startTeaching, arrangement: a };
  });
}

export function openingParts(database: Database, id: string, latest = false) {
  const parts = database.sqlite
    .prepare(
      `SELECT parts FROM messages WHERE session_id=? AND role='user' ORDER BY seq ${latest ? "DESC" : "ASC"} LIMIT 1`,
    )
    .get(id)?.parts;
  return JSON.parse(String(parts ?? "[]")) as MessagePart[];
}

function numberOf(s: string) {
  if (/^\d+$/.test(s)) return Number(s);
  const digit = (d: string) => "零一二三四五六七八九".indexOf(d.replace("两", "二"));
  const [ten, one] = s.split("十");
  return one === undefined ? digit(s) : (ten ? digit(ten) : 1) * 10 + (one ? digit(one) : 0);
}

const limitedWork =
  /只(?:想|要)?(?:讲(?:这[一]?道|这题|[一1]道|原题)|(?:练|做|出)\s*[一二三四五六七八九十两几这\d]+\s*(?:道|题))|别再加题|不要加题/;

/** 学生中途补充的限制和开场要求一样有效。 */
export function rememberQuantityLimit(database: Database, id: string, text: string) {
  if (!limitedWork.test(text)) return;
  const a = readArrangement(database, id);
  if (!a?.confirmed || a.paused || a.fixedQuantity) return;
  a.fixedQuantity = true;
  a.version++;
  saveProgress(database, a);
}

export function openingOptions(text: string, mode: StudyMode) {
  const duration = text.match(/(\d+(?:\.\d+)?|[一二三四五六七八九十两]+|半)\s*个?(半?小时|分钟)/);
  const quantity = duration?.[1] ?? "";
  const amount = quantity === "半" ? 0.5 : Number(quantity) || numberOf(quantity);
  const minutes = duration
    ? Math.ceil(duration[2] === "分钟" ? amount : amount * 60 + (duration[2] === "半小时" ? 30 : 0))
    : 0;
  const count =
    mode === "practice" &&
    text.match(/(?<![第一二三四五六七八九十两\d])([一二三四五六七八九十两\d]+)\s*(?:道|题)/);
  const only =
    (mode === "explain" && /(?<!不|别|不要|不用)只讲(?:这[一]?道|这题|[一1]道|原题)/.test(text)) ||
    (mode === "paper-review" && /只(?:批改|判卷|打分)|不用讲评|不要讲评/.test(text));
  const depth: StudyDepth | undefined = only
    ? "intro"
    : mode === "learn"
      ? /入门/.test(text)
        ? "intro"
        : /扎实/.test(text)
          ? "solid"
          : /深入/.test(text)
            ? "deep"
            : /综合档/.test(text)
              ? "advanced"
              : undefined
      : undefined;
  const choice: Options = {
    ...(depth ? { depth } : {}),
    ...(minutes > 0 ? { minutes } : /时间不限|不限时/.test(text) ? { minutes: null } : {}),
    ...(count ? { questionCount: numberOf(count[1] ?? "") } : {}),
  };
  return { choice, direct: only || /(?<!不要|不想|不用|先别)直接开始/.test(text) };
}

function confirmedSource(
  ctx: ToolContext,
  input: Proposal,
  parts: MessagePart[],
  subject: string | null,
) {
  const { database } = ctx;
  let images = 0;
  const materials = parts.flatMap((p) =>
    p.type === "text"
      ? ["原话"]
      : p.type === "file"
        ? [p.name]
        : p.type === "image"
          ? [`图片${++images}`]
          : [],
  );
  const brief = JSON.parse(ctx.studyBrief || "{}") as {
    笔记?: { path: string }[];
    按考纲分组?: [string, string, number][][];
    必要前置?: string[];
  };
  if (ctx.allowNotes ?? notesAllowed(database, ctx.sessionId)) {
    if (Array.isArray(brief.笔记)) materials.push(...brief.笔记.map((n) => n.path));
    const root = readableVault(database);
    if (root) {
      const history = noteHistory(database, ctx.sessionId, root);
      materials.push(...history.paths);
      if (Array.isArray(input.units))
        for (const u of input.units) {
          if (Array.isArray(u?.materials))
            for (const path of u.materials)
              if (typeof path === "string" && history.known(path) && !materials.includes(path))
                materials.push(path);
        }
    }
  }
  const points = brief.按考纲分组?.flatMap((g) => g.map(([id]) => id));
  const allowed = new Set(
    points
      ? [...points, ...(brief.必要前置 ?? [])]
      : POINTS.filter((p) => !subject || p.subject === subject).map((p) => p.id),
  );
  const scope = {
    pointIds: [...allowed],
    leaves: [...new Set([...allowed].map((id) => POINT_BY_ID.get(id)?.leaf ?? ""))],
    materials,
  };
  if (!Array.isArray(input.units) || !input.units.length)
    throw new Error("units 请填至少一个教学单元组成的数组");
  for (const [i, u] of input.units.entries()) {
    const path = `units[${i}]`;
    if (!u || typeof u !== "object") throw new Error(`${path} 请填教学单元对象`);
    for (const key of ["id", "goal", "completion"] as const)
      if (typeof u[key] !== "string" || !u[key].trim())
        throw new Error(`${path}.${key} 请填非空文字`);
    for (const key of ["pointIds", "materials", "required", "optional", "leaves"] as const) {
      const refs = u[key];
      if (key === "leaves" && refs === undefined) continue;
      if (!Array.isArray(refs) || refs.some((v) => typeof v !== "string"))
        throw new Error(`${path}.${key} 请填字符串数组，无则 []`);
    }
    if (input.mode === "learn" && !u.pointIds.length)
      throw new Error(`${path}.pointIds 从零学习请复制完整细点 id（含 #）`);
    if (
      !["lesson", "question"].includes(u.kind) ||
      (input.mode === "practice" && u.kind !== "question")
    )
      throw new Error(`${path}.kind 专项填 question，其余用 lesson 或 question`);
    if (input.mode === "practice" && !u.exercise)
      throw new Error(`${path}.exercise.type 专项每题必填，如 {"type":"blank"}`);
    const target = u.exercise?.difficulty;
    if (target !== undefined && (!Number.isInteger(target) || target < 1 || target > 5))
      throw new Error(`${path}.exercise.difficulty 只填学生指定的 1–5 整数，未指定则省略`);
    if (u.exercise)
      for (const key of ["type", "retest"] as const) {
        const value = u.exercise[key];
        if (key === "retest" && value === undefined) continue;
        if (!value || !questionType.enum.includes(value))
          throw new Error(
            `${path}.exercise.${key} 请填 choice、multi、blank 或 essay，无复验时省略 retest`,
          );
      }
    if (!u.additions || typeof u.additions !== "object" || Array.isArray(u.additions))
      throw new Error(`${path}.additions 按 intro、solid、deep、advanced 写四档新增内容`);
    for (const depth of STUDY_DEPTHS) {
      const v = u.additions[depth];
      if (
        (v !== undefined && (typeof v !== "string" || !v.trim())) ||
        (input.mode === "practice" && depth === "intro" && !v)
      )
        throw new Error(
          `${path}.additions.${depth} 请写该档新增内容，专项每题从 intro 填到 advanced`,
        );
    }
  }
  const ids = input.units.flatMap((u) => u.pointIds);
  const lesson =
    input.mode === "learn" ? matchingLesson(database, subject, ids, ctx.sessionId) : undefined;
  const source = input.units.map((u) => {
    const leaves = u.leaves ?? [...new Set(u.pointIds.map((p) => POINT_BY_ID.get(p)?.leaf ?? ""))];
    // 新学单元只接受有限的相对工作量。无标记的旧数据保持原估时，个人速度在估时器中另乘一次。
    if (u.effort !== undefined && (input.mode !== "learn" || ![1, 2, 3].includes(u.effort)))
      throw new Error("effort 只用于从零学习，请填 1、2 或 3");
    const draft: StudyUnitDraft = {
      ...(u.effort === undefined
        ? {}
        : { complexity: u.effort === 1 ? 0.8 : u.effort === 3 ? 1.2 : 1 }),
      id: u.id,
      goal: u.goal,
      kind: u.kind,
      pointIds: u.pointIds,
      leaves,
      materials: u.materials,
      required: u.required,
      optional: u.optional,
      additions: u.additions,
      completion: u.completion,
      ...(u.exercise ? { exercise: u.exercise } : {}),
    };
    return draft;
  });
  const miss = input.mode === "explain" && !ids.length && missedPoints(database, ctx.sessionId);
  return {
    source: evaluatedUnits(
      database,
      validateStudyUnits(source, scope),
      ctx.now(),
      input.recommended,
      lesson,
    ),
    ...(lesson ? { previousLesson: lesson.link } : {}),
    materials,
    ...(miss ? { pointLookupMiss: true } : {}),
  };
}

function propose(
  ctx: ToolContext,
  input: Proposal,
  paper?: { gradingId: string; graded: GradedStudyQuestion[]; gradingWaitMs?: number },
) {
  const { database, sessionId: id, messageId } = ctx;
  const { setup, subject } = session(database, id);
  const previous = readArrangement(database, id);
  if (previous && (!previous.paused || !paper)) throw new Error("已有学习安排，请在原安排上修改");
  const { title, mode } = input;
  if (
    !Object.hasOwn(STUDY_MODES, mode) ||
    (setup.mode && setup.mode !== mode) ||
    !!paper !== (mode === "paper-review")
  )
    throw new Error(
      `mode 请填 ${setup.mode ?? "learn、refresh、challenge、practice 或 explain"}，批改用 log_paper`,
    );
  if (typeof title !== "string" || !title.trim()) throw new Error("title 请填非空标题");
  if (typeof input.reason !== "string" || !input.reason.trim())
    throw new Error("reason 请说明推荐这档的理由");
  if (!STUDY_DEPTHS.includes(input.recommended))
    throw new Error("recommended 请填 intro、solid、deep 或 advanced");
  const parts = openingParts(database, id, !!previous);
  const text = parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
  const { choice, direct } = openingOptions(text, mode);
  const recommended = mode === "explain" ? (choice.depth ?? "solid") : input.recommended;
  const reason =
    mode === "explain"
      ? recommended === "intro"
        ? "只讲原题，不追加练习。"
        : "先讲原题，再用一道同考法的正式题检查能否独立运用。"
      : input.reason;
  const resultOnly = paper && (setup.probeOnly || !paper.graded.some((q) => q.cause));
  if (resultOnly) choice.depth = "intro";
  if (mode === "refresh" && setup.probeOnly && setup.probe === "none")
    throw new Error("probeOnly=true 时 probe 请选 quick 或 full");
  const data = paper
    ? { ...paper, source: paperReviewUnits(paper.graded), materials: paper.graded.map((q) => q.id) }
    : confirmedSource(ctx, { ...input, recommended }, parts, subject);
  if (mode === "explain" && recommended === "solid" && data.source.length !== 1)
    throw new Error("原题及同考法检查题放在同一个 lesson，用四档增量区分，不拆成多个单元。");
  const at = ctx.now();
  const a = calculate(
    database,
    id,
    {
      ...data,
      paceFactor: taskPace(database, subject, mode),
      fixedQuantity:
        (mode === "practice" &&
          (choice.questionCount !== undefined || setup.questionCount !== undefined)) ||
        limitedWork.test(text),
      ...(paper
        ? {
            gradingWaitMs:
              paper.gradingWaitMs ??
              Math.max(
                0,
                at -
                  Number(
                    database.sqlite
                      .prepare(
                        "SELECT created_at FROM messages WHERE session_id=? AND role='user' ORDER BY seq DESC LIMIT 1",
                      )
                      .get(id)?.created_at ?? at,
                  ),
              ),
          }
        : {}),
      ...(previous ? { offsetSeconds: sessionSeconds(database, id) } : {}),
      title,
      mode,
      reason,
      recommended,
      id: newId(at),
      version: (previous?.version ?? 0) + 1,
      confirmed: false,
      ...(previous ? { previousId: previous.id } : {}),
      ...(mode === "practice" ? { questionCount: data.source.length } : {}),
      ...options(normalizeStudySetup({ ...setup, mode }, text)),
    },
    choice,
  );
  if (!a.source.some((u) => u.additions.intro) && !paper)
    throw new Error("units 至少一个单元的 additions.intro 要写基础档内容，并补全后三档");
  if ((direct || resultOnly || a.probeOnly) && ready(a)) {
    const result = atomic(database.sqlite, () => apply(database, id, a, at, messageId, true));
    ctx.emit({ type: "study_setup", sessionId: id });
    if (result.route) ctx.emit({ type: "widget", widget: result.route });
    ctx.emit({ type: "phase", phase: result.phase, reason: "按学习安排继续" });
    return { output: arrangementSummary(a) };
  }
  const widget = saveCard(database, id, a, messageId, at);
  ctx.emit({ type: "widget", widget });
  return { output: "学习安排已展示，等学生点开始学习。", terminal: true };
}

type ReviewInput = {
  no: string;
  type: string;
  result: string;
  errorType?: string;
  diagnosis?: string;
  point?: string;
  note?: string;
  pointIds?: string[];
};
function reviewRows(w: WidgetView): ReviewInput[] {
  return (w.payload.rows ?? []).map((row, i) => ({
    ...row,
    type: row.type ?? "解答",
    result: w.state?.rows?.[i]?.result ?? "partial",
  }));
}

function gradeForReview(row: ReviewInput): GradedStudyQuestion {
  const error = row.errorType ?? "";
  const kind = /计算/.test(error)
    ? "calculation"
    : /审题/.test(error)
      ? "reading"
      : /概念|知识/.test(error)
        ? "concept"
        : "method";
  const pointIds = [
    ...new Set(Array.isArray(row.pointIds) ? row.pointIds.filter((p) => POINT_BY_ID.has(p)) : []),
  ];
  return {
    id: String(row.no).trim(),
    type:
      row.type === "单选"
        ? "choice"
        : row.type === "多选"
          ? "multi"
          : row.type === "填空"
            ? "blank"
            : "essay",
    cause:
      row.result === "correct"
        ? null
        : { id: `${kind}:${String(row.diagnosis ?? "").trim() || row.note || row.no}`, kind },
    pointIds,
    leaves: [...new Set(pointIds.map((p) => POINT_BY_ID.get(p)?.leaf ?? ""))],
  };
}

export function arrangeGrading(ctx: ToolContext, grading: WidgetView, rows = reviewRows(grading)) {
  const graded = rows.map(gradeForReview);
  const created = ctx.database.sqlite
    .prepare("SELECT created_at FROM widgets WHERE id=?")
    .get(grading.id)?.created_at;
  const timing =
    grading.payload.paper && created != null
      ? { gradingWaitMs: Math.max(0, Number(created) - grading.payload.paper.submittedAt) }
      : {};
  const wrong = graded.some((q) => q.cause);
  return propose(
    ctx,
    {
      title: grading.payload.stem,
      mode: "paper-review",
      units: [],
      recommended: wrong ? "solid" : "intro",
      reason: wrong ? "同一错因合在一起讲，先改错题。" : "这次全对，保留批改结果。",
    },
    { gradingId: grading.id, graded, ...timing },
  );
}

/** 改判只替换该行。已经开讲的组沿用开始时的快照，未开始的组按新错因重排。 */
export function reviseReview(
  database: Database,
  id: string,
  w: WidgetView,
  index: number,
  at: number,
) {
  const a = readArrangement(database, id);
  const row = reviewRows(w)[index];
  if (!row || !a?.graded || a.gradingId !== w.id || a.paused) return;
  const before = a.graded[index];
  const after = gradeForReview(row);
  if (!before || before.cause?.id === after.cause?.id) return;
  const started = a.units.filter((u) => a.done.includes(u.id) || a.active === u.id);
  if (started.some((u) => u.review?.questionIds.includes(row.no))) return;
  // 新错因若已有进行中或结束的组，不重复讲同一组。
  if (after.cause && started.some((u) => u.id === `cause:${after.cause?.id}`)) return;
  a.graded[index] = after;
  const prior = a.source;
  a.source = paperReviewUnits(a.graded);
  if (a.unitIds) {
    // 组消失后只保留原选题号，不能退回全选。
    a.questionNos = prior
      .filter((u) => a.unitIds?.includes(u.id))
      .flatMap((u) => u.review?.questionIds ?? []);
    delete a.unitIds;
  }
  const next = calculate(database, id, a, {});
  if (!next.confirmed && !next.graded?.some((q) => q.cause)) {
    const end = calculate(database, id, next, { depth: "intro" });
    apply(database, id, end, at, w.messageId, true);
    return;
  }
  next.version++;
  if (next.confirmed && hasPlan(database, next)) writePlan(database, id, next, at, false, false);
  if (next.routeId) writeRoute(database, id, next, w.messageId, at, false);
  saveProgress(database, next);
}

export function pauseForPaper(
  database: Database,
  id: string,
  text: string,
  messageId: string,
  at: number,
) {
  if (
    spokenMode(text) === "explain" ||
    /不(?:要|用|想)?(?:批改|判卷|打分)/.test(text) ||
    (spokenMode(text) !== "paper-review" && !/(?:新|这)(?:一)?(?:张|份)?试卷/.test(text))
  )
    return false;
  return atomic(database.sqlite, () => {
    const a = readArrangement(database, id);
    if (!a?.confirmed || a.paused) return false;
    if (
      a.mode === "paper-review" &&
      !/(?:新|另)(?:一)?(?:张|份|套)?(?:试卷|卷子|练习)/.test(text) &&
      text !== "批改"
    )
      return false;
    const { setup, phase, timer } = session(database, id);
    a.paused = { setup, phase: phase ?? "teach", timer, atSeconds: sessionSeconds(database, id) };
    a.version++;
    saveProgress(database, a);
    database.sqlite.prepare("UPDATE plans SET active=0 WHERE session_id=?").run(id);
    setSession(
      database,
      id,
      { version: 2, mode: "paper-review", scope: "paper", probe: "none" },
      "review",
      at,
      messageId,
    );
    return true;
  });
}

function restore(database: Database, id: string, current: Arrangement, at: number) {
  const db = database.sqlite;
  const row = db
    .prepare("SELECT state FROM widgets WHERE id=? AND session_id=? AND kind='arrangement'")
    .get(current.paused ? current.id : (current.previousId ?? ""), id);
  const a = JSON.parse(String(row?.state ?? "{}")).arrangement as Arrangement | undefined;
  if (!a?.paused) throw new Error("没有暂存的学习安排");
  const { setup, phase, timer } = a.paused;
  if (a.paused.atSeconds !== undefined)
    a.offsetSeconds = (a.offsetSeconds ?? 0) + sessionSeconds(database, id) - a.paused.atSeconds;
  delete a.paused;
  a.version = current.version + 1;
  const messageId = studentCommand(database, id, "【学习安排】批改结束，接回原进度。", at);
  if (!current.paused) db.prepare("UPDATE widgets SET status='expired' WHERE id=?").run(current.id);
  db.prepare("UPDATE plans SET active=(id=?) WHERE session_id=?").run(a.planId ?? "", id);
  if (a.routeId && current.routeId && !current.paused) {
    // 最新路线按创建顺序读取。接回时沿用原来的诊断、改判和重测状态。
    const prior = db
      .prepare("SELECT payload,state FROM widgets WHERE id=? AND session_id=?")
      .get(a.routeId, id);
    a.routeId = newId(at);
    const route = scopeWidget(a, messageId);
    if (prior) {
      route.payload = { ...JSON.parse(String(prior.payload)), arrangementVersion: a.version };
      route.state = JSON.parse(String(prior.state));
    }
    saveWidget(database, id, route, at);
  } else if (a.routeId) {
    db.prepare(
      "UPDATE widgets SET payload=json_set(payload,'$.arrangementVersion',?) WHERE id=?",
    ).run(a.version, a.routeId);
  }
  saveProgress(database, a);
  setSession(database, id, setup, phase, at, messageId, timer);
  const waiting = db
    .prepare(
      "SELECT 1 FROM widgets WHERE session_id=? AND question_id IS NOT NULL AND status='open' AND (payload->>'$.arrangementId' IS NULL OR payload->>'$.arrangementId'=?) LIMIT 1",
    )
    .get(id, a.id);
  return { applied: true, continueTurn: !waiting, arrangement: a };
}

export function challengeLevel(depth: StudyDepth = "solid", unit?: StudyUnitDraft) {
  return unit?.exercise?.difficulty ?? (depth === "advanced" ? 5 : 4);
}

/** 进行中的单元保留原快照，但讲评范围要遵从最新改判。 */
export function reviewNos(nos: string[], depth: StudyDepth, grading?: WidgetView) {
  if (!grading || depth === "deep") return nos;
  const correct = new Set(
    grading.payload.rows
      ?.filter((_, i) => grading.state?.rows?.[i]?.result === "correct")
      .map((r) => r.no),
  );
  return nos.filter((no) => !correct.has(no));
}

export function arrangementSummary(a: Arrangement, grading?: WidgetView) {
  const level = a.levels[a.selected];
  const key = a.active || level.now[0];
  const unit = a.units.find((u) => u.id === key);
  const action =
    a.mode === "challenge"
      ? `目标难度 ${challengeLevel(a.selected, unit)}。`
      : a.mode === "practice"
        ? unit
          ? `本次剩 ${level.now.length} 个单元，本题 ${unit.exercise?.type}，${unit.exercise?.retest ? `另有一次 ${unit.exercise.retest} 复验` : "不另加复验"}。`
          : "本次题量已满，停止出题并收尾。"
        : a.mode === "refresh"
          ? a.probeOnly
            ? "只测不讲，收尾只报告。"
            : level.probe.count
              ? ""
              : "直接复习，不测底。"
          : "";
  const nos = reviewNos(unit?.review?.questionIds ?? [], a.selected, grading);
  const explained = new Set(
    grading?.payload.rows?.filter((_, i) => grading.state?.rows?.[i]?.explained).map((r) => r.no),
  );
  const unspoken = nos.filter((no) => !explained.has(no));
  const review =
    a.mode === "paper-review"
      ? [
          unit?.review
            ? unspoken.length
              ? `本组仅讲第 ${unspoken.join("、")} 题，细点 ${unit.pointIds.join("、") || "见批改表"}。`
              : nos.length
                ? "本组已经讲过，不重复。按档位巩固或结束该组。"
                : "本组已改判为全对，直接结束该组。"
            : "",
          a.previousId ? "批改或讲评结束提醒可从学习安排接回原进度。" : "",
        ].join("")
      : "";
  const next = unit
    ? `${a.active ? "进行中" : "下一项"} ${key}${unit.review ? "" : `（${studyGoal(unit, a)}）`}。`
    : "";
  // 混合范围已跳过 known。全会时仍保留原始证据，教学与估时同按 likely。
  const tier =
    unit && a.mode === "refresh" && !a.probeOnly
      ? `本单元${unit.tier === "known" ? "已会，本次按大概会复习" : unit.tier === "likely" ? "大概会" : unit.tier === "weak" ? "已知薄弱" : "尚无掌握证据"}。`
      : "";
  const points = a.pointLookupMiss
    ? "原题已查，未匹配到考纲细点。沿用原题讲解，出题省略 pointIds，不再查考点。"
    : "";
  const depth = (unit && a.startedDepths?.[unit.id]) || a.selected;
  const plan =
    unit && a.mode === "learn"
      ? `当前单元按${depth}，${unit.levels[depth].content.slice(0, 360)}。达标判断（限本档）${unit.completion.slice(0, 120)}。`
      : "";
  const carry =
    a.previousLesson && a.mode === "learn"
      ? `接着${new Date(a.previousLesson.at).toLocaleDateString("zh-CN")}的${a.previousLesson.depth}课。${JSON.stringify(
          historyBrief(
            a.active && unit ? [unit] : a.units.filter((u) => level.now.includes(u.id)),
            depth,
          ),
        )}`
      : "";
  return `学习安排已确认，${STUDY_MODES[a.mode]}，${a.selected}，本次约 ${a.targetMinutes ?? displayStudyMinutes(level.nowMinutes)} 分钟${level.probe.count ? `，测底 ${level.probe.count} 题` : ""}。${next}${points}${tier}${action}${review}${plan}${carry}`;
}

export function unfinishedArrangement(database: Database, id: string) {
  const a = readArrangement(database, id);
  return a?.confirmed && !a.paused && a.levels[a.selected].now.some((key) => !a.done.includes(key));
}

// 只试排，不写进度。测底结束时不再给下一题留时间。
function reflowPlan(
  database: Database,
  id: string,
  current: Arrangement,
  target: number | null,
  afterProbe = false,
  at = Date.now(),
) {
  const same = target === current.targetMinutes;
  const fixed =
    current.fixedQuantity ||
    (current.mode === "explain" && current.selected === "intro") ||
    timerDisabled(database);
  const keepQuick = same && current.mode === "refresh" && current.probe === "quick";
  return calculate(database, id, current, keepQuick ? {} : { minutes: target }, {
    afterProbe,
    at,
    ...(keepQuick && target !== null ? { targetMinutes: target } : {}),
    ...(same && fixed ? { allowedNow: current.levels[current.selected].now } : {}),
  });
}

export function firstUnitAfterProbe(database: Database, id: string, a: Arrangement) {
  const next = reflowPlan(database, id, a, a.targetMinutes, true);
  return next.levels[next.selected].now[0];
}

/** 重排只替换待学单元，不代替模型开启下一项，不改已确认的目标。 */
export function reflowArrangement(
  database: Database,
  id: string,
  current: Arrangement,
  at: number,
  target = current.targetMinutes,
) {
  const db = database.sqlite;
  return atomic(db, () => {
    const row = db.prepare("SELECT message_id FROM widgets WHERE id=?").get(current.id);
    if (!row || !current.confirmed || current.paused) throw new Error("还没有确认学习安排");
    const extending = target !== current.targetMinutes;
    const a = reflowPlan(database, id, current, target, false, at);
    a.targetMinutes = target;
    a.version++;
    const { phase, setup, timer } = session(database, id);
    const diagnosing = phase === "diagnose";
    if (
      diagnosing &&
      quickReview(a) &&
      !a.levels[a.selected].probe.count &&
      !unfinishedQuestion(database, id)
    ) {
      setSession(
        database,
        id,
        setup,
        a.levels[a.selected].now.length ? "teach" : "settle",
        at,
        String(row.message_id),
        timer,
      );
    }
    if (hasPlan(database, current)) writePlan(database, id, a, at, diagnosing, false);
    if (a.routeId) writeRoute(database, id, a, String(row.message_id), at, false);
    if (extending)
      db.prepare(
        "UPDATE sessions SET setup=json_set(setup,'$.minutes',?),timer=NULL WHERE id=?",
      ).run(target, id);
    saveProgress(database, a);
    return a;
  });
}

/** 当前安排里没答完或漏判的题，优先取漏判的。插卷前的题不算。 */
export function unfinishedQuestion(database: Database, sessionId: string, pendingOnly = false) {
  const a = readArrangement(database, sessionId);
  const row = database.sqlite
    .prepare(`SELECT id,status,payload->>'$.stem' stem,state->>'$.text' text FROM widgets
      WHERE session_id=? AND question_id IS NOT NULL
      AND (state->>'$.pending'=1 OR (?=0 AND status='open'))
      AND (payload->>'$.arrangementId' IS NULL OR payload->>'$.arrangementId'=?)
      ORDER BY status='open',created_at LIMIT 1`)
    .get(sessionId, Number(pendingOnly), a && !a.paused ? a.id : null);
  if (!row) return;
  if (row.status === "open") return `当前题还没作答，先等学生作答。题卡是控件 ${row.id}。`;
  // 早期对话可能已被整理掉，附上题面和作答才能补判。
  const clip = (v: unknown, n: number) => String(v ?? "").slice(0, n);
  return `有题已作答但漏判。先用 grade_answer 判控件 ${row.id}，再继续。题面「${clip(row.stem, 300)}」，学生答「${clip(row.text, 300) || "手写，见作答图片"}」。`;
}

/** 模型用短 id 推进同一份安排。无章节计划时直接维护安排进度。 */
export function advanceUnit(ctx: ToolContext, key: string, status: string, detail?: string) {
  const { database, sessionId: id } = ctx;
  const db = database.sqlite;
  return atomic(db, () => {
    const current = readArrangement(database, id);
    if (!current?.confirmed || current.paused) throw new Error("请先确认学习安排");
    const at = ctx.now();
    const progress = progression(database, id, current);
    if (!["doing", "done", "weak"].includes(status)) throw new Error("只能开始或结束当前单元");
    if (progress.done.includes(key)) return "这个单元已结束，不重复记录。";
    if (progress.active && progress.active !== key)
      throw new Error(
        `单元编号不对，当前单元是 ${progress.active}。请用这个 nodeId 结束它，再开始下一个。`,
      );
    if (status === "doing" && progress.active === key) return "当前单元已在进行。";
    if (status !== "doing" && progress.active !== key) {
      const next = current.levels[current.selected].now[0];
      throw new Error(
        `该单元还没开始，现在没有进行中的单元。${next ? `请用 plan_update 把 ${next} 标为 doing。` : "本次单元已学完，请收尾。"}`,
      );
    }
    const unfinished = unfinishedQuestion(database, id);
    if (unfinished) throw new Error(unfinished);
    const start = status === "doing";
    const a = start ? reflowArrangement(database, id, current, at) : current;
    const level = a.levels[a.selected];
    if (start && session(database, id).phase === "diagnose")
      throw new Error("先结束测底，再开始单元。");
    if (start && level.now[0] !== key)
      throw new Error(
        level.now.length ? `请按顺序开始 ${level.now[0]}。` : "剩余时间不够完整单元，请收尾。",
      );
    const skipped =
      !start && tasksFor(database, a.id).some((t) => t.unitId === key && t.excluded === "skip");
    if (skipped) a.skipped = [...(a.skipped ?? []), key];
    if (hasPlan(database, a)) {
      db.prepare(
        "UPDATE plan_nodes SET status=?, message_id=?, detail=coalesce(?,detail),done_at=? WHERE id=?",
      ).run(
        skipped ? "weak" : status,
        ctx.messageId,
        detail || null,
        !skipped && status === "done" ? at : null,
        `${a.planId}:${key}`,
      );
      db.prepare("UPDATE plans SET updated_at=? WHERE id=?").run(at, a.planId ?? "");
    }
    if (start) {
      a.active = key;
      a.startedDepths = { ...a.startedDepths, [key]: a.selected };
      saveProgress(database, a);
      startTask(database, id, a);
      const unit = a.units.find((u) => u.id === key);
      return `已开始 ${key}。${a.mode === "learn" && unit ? unit.levels[a.selected].content.slice(0, 360) : ""}`;
    }
    updateTask(database, a, (t) => {
      t.status = t.excluded === "skip" ? "skipped" : status === "done" ? "done" : "weak";
      t.finishedAt = at;
    });
    a.done = [...progress.done, key];
    a.active = "";
    const next = reflowArrangement(database, id, a, at);
    const pending = next.levels[next.selected].now;
    if (a.mode === "practice") {
      const c = practiceCounts(database, a);
      return (
        `已出 ${c.issued} 道正式题，作答 ${c.answered} 道，答对 ${c.correct} 道，另复验 ${c.retests} 道。` +
        (pending.length
          ? `本次还剩 ${pending.length} 道，用 plan_update 开始 ${pending[0]}。`
          : "本次题量已满，停止出题并收尾。")
      );
    }
    return pending.length
      ? `已更新。重估后本次剩 ${pending.length} 个完整单元，接下来用 plan_update 开始 ${pending[0]}。`
      : "本次没有能再开始的完整单元。请收尾，到点等学生选择。";
  });
}

/** 从同一份安排构造入口与提交结果。保留原会话，便于接回题卡、附件、批改行、未判作答。 */
function continuationDraft(database: Database, id: string, a: Arrangement, minutes = a.minutes) {
  if (
    !a.confirmed ||
    a.paused ||
    a.probeOnly ||
    (a.mode === "paper-review" && a.selected === "intro")
  )
    return;
  const { subject } = session(database, id);
  const tasks = tasksFor(database, a.id);
  const progress = progression(database, id, a);
  const skipped = new Set([
    ...(a.skipped ?? []),
    ...tasks.filter((t) => t.status === "skipped" || t.excluded === "skip").map((t) => t.unitId),
  ]);
  const done = progress.done.filter((k) => !skipped.has(k));
  const active = skipped.has(progress.active) ? "" : progress.active;
  const offsetSeconds = sessionSeconds(database, id);
  const next = calculate(
    database,
    id,
    {
      ...a,
      skipped: [],
      reopened: [...new Set([...(a.reopened ?? []), ...skipped])],
      offsetSeconds,
      previousSeconds: (a.previousSeconds ?? 0) + progress.spent * 60,
      paceFactor: taskPace(database, subject, a.mode),
    },
    { depth: a.selected, probe: "none", ...(minutes !== undefined ? { minutes } : {}) },
    undefined,
    { done, active, spent: 0, used: active ? progress.used : 0 },
  );
  const level = next.levels[next.selected];
  const pending = [...level.now, ...level.later];
  const unitId = pending[0];
  if (!unitId) return;
  const answers = database.sqlite
    .prepare(`SELECT id,payload->>'$.unitId' unit,state->>'$.result' result FROM widgets
    WHERE session_id=? AND payload->>'$.arrangementId'=? AND status='answered' AND event_id IS NOT NULL AND payload->>'$.priorAttempt' IS NOT 1 ORDER BY rowid`)
    .all(id, a.id);
  const weak = tasks.filter((t) => t.status === "weak").map((t) => t.unitId);
  const completed = done.filter((k) => !weak.includes(k));
  const independent = completed.filter((key) =>
    answers.some((r) => r.unit === key && r.result === "correct"),
  );
  const reviewed = a.gradingId
    ? database.sqlite
        .prepare(
          `SELECT r.value->>'$.no' no, json_extract(w.state,'$.rows['||r.key||'].explained') explained,json_extract(w.state,'$.rows['||r.key||'].result') result FROM widgets w,json_each(w.payload,'$.rows') r WHERE w.id=?`,
        )
        .all(a.gradingId)
    : [];
  const byId = new Map(next.units.map((u) => [u.id, u]));
  const byTask = new Map(tasks.map((t) => [t.unitId, t]));
  const units = pending.map((key) => {
    const u = byId.get(key);
    const t = byTask.get(key);
    const taught = skipped.has(key) ? [] : (t?.taught ?? []);
    return {
      unitId: key,
      goal: u ? studyGoal(u, next) : undefined,
      answered: answers
        .filter((r) => r.unit === key)
        .map((r) => ({ widgetId: String(r.id), result: String(r.result) })),
      questionNos: u?.review?.questionIds.filter(
        (no) =>
          !reviewed.some(
            (r) =>
              r.no === no && (r.explained || (a.selected !== "deep" && r.result === "correct")),
          ),
      ),
      status: skipped.has(key)
        ? "skipped"
        : key !== active
          ? "todo"
          : t?.resumeMessageId
            ? taught.length && u?.pointIds.every((p) => taught.includes(p))
              ? "unverified"
              : "partial"
            : "doing",
      taught,
      remainingPoints: u?.pointIds.filter((p) => !taught.includes(p)),
      resumeMessageId: skipped.has(key) ? undefined : t?.resumeMessageId,
    };
  });
  const open = database.sqlite
    .prepare(`SELECT id,status,state->>'$.pending' pending,payload->>'$.phase' phase FROM widgets
    WHERE session_id=? AND (question_id IS NOT NULL OR kind='confirm') AND (status='open' OR state->>'$.pending'=1)
    AND payload->>'$.continueStudy' IS NOT 1 AND (payload->>'$.arrangementId' IS NULL OR payload->>'$.arrangementId'=?) ORDER BY rowid DESC LIMIT 1`)
    .get(id, a.id);
  const entry = {
    sessionId: id,
    arrangementId: a.id,
    version: a.version,
    mode: a.mode,
    depth: a.selected,
    unitId,
    completed,
    independent,
    weak,
    units,
    remainingMinutes: displayStudyMinutes(level.minutes),
    ...(open ? { widgetId: String(open.id), pendingGrade: !!open.pending } : {}),
  };
  return { next, entry, skipped, open };
}

export function studyContinuation(database: Database, id: string) {
  const a = readArrangement(database, id);
  return a ? continuationDraft(database, id, a)?.entry : undefined;
}

function prepareContinuation(
  database: Database,
  id: string,
  a: Arrangement,
  change: ArrangementChange,
) {
  const draft = continuationDraft(database, id, a, change.minutes);
  if (
    !draft ||
    change.resume?.arrangementId !== a.id ||
    change.resume.unitId !== draft.entry.unitId
  )
    throw new Error("续学位置已变化，请刷新学习安排");
  if (!draft.next.levels[a.selected].now.length) throw new Error("时间不足，请调整本次可用时间");
  return draft;
}

function resumeStudy(
  database: Database,
  id: string,
  a: Arrangement,
  change: ArrangementChange,
  at: number,
) {
  const { next, entry, skipped, open } = prepareContinuation(database, id, a, change);
  const db = database.sqlite;
  const unit = entry.units[0];
  db.prepare(
    "UPDATE widgets SET status='expired' WHERE session_id=? AND status='open' AND kind='confirm' AND payload->>'$.continueStudy'=1",
  ).run(id);
  const resumeText = unit?.resumeMessageId
    ? "接着已展示的讲解继续，已讲细点不重复。已讲完就直接检查或推进。"
    : "从未完成的部分继续。";
  const tail = unit?.resumeMessageId
    ? database.sqlite
        .prepare(`SELECT group_concat(p.value->>'$.text','') body FROM messages m,json_each(m.parts) p
   WHERE m.session_id=? AND m.id=? AND p.value->>'$.type'='text'`)
        .get(id, unit.resumeMessageId)?.body
    : null;
  const messageId = studentCommand(
    database,
    id,
    `【续学】沿用原安排，从单元 ${entry.unitId} 继续。不重新摸底或热身。${resumeText}进度 ${JSON.stringify(unit)}。${tail ? `上次已讲到「${String(tail).slice(-500)}」，只接着讲未完成的部分，不重复已答题。` : ""}${open?.pending ? `先批改控件 ${open.id} 已提交的作答。` : ""}`,
    at,
  );
  const tasks = tasksFor(database, a.id);
  for (const key of skipped) {
    db.prepare("UPDATE plan_nodes SET status='todo',done_at=NULL WHERE id=?").run(
      `${a.planId}:${key}`,
    );
    db.prepare(
      `UPDATE widgets SET payload=json_set(payload,'$.priorAttempt',1) WHERE session_id=? AND payload->>'$.unitId'=? AND coalesce(payload->>'$.arrangementId',payload->>'$.practiceId')=?`,
    ).run(id, key, a.id);
    const task = tasks.find((t) => t.unitId === key);
    if (task) {
      task.status = "todo";
      task.priorSeconds = Number(
        db
          .prepare("SELECT sum(seconds) s FROM study_time WHERE session_id=? AND node_id=?")
          .get(id, `${a.planId ?? a.id}:${key}`)?.s ?? 0,
      );
      task.actualSeconds = 0;
      delete task.finishedAt;
      delete task.excluded;
      delete task.overrun;
      delete task.taught;
      delete task.teachingIds;
      delete task.responses;
      delete task.resumeMessageId;
    }
  }
  if (skipped.size) saveTasks(database, a.id, tasks);
  // 已发的题卡保留原 phase 和作答归属。即便是测底题也只答原题，不再开启测底。
  apply(database, id, next, at, messageId, false, true);
  return {
    applied: true,
    continueTurn: open?.status !== "open",
    arrangement: next,
  };
}

/** 直接用上节课的四档目标建可编辑草稿。新会话不继承旧题卡、附件、计时或笔记权限。 */
export function startFollowingLesson(
  database: Database,
  from: string,
  review: boolean,
  at = Date.now(),
) {
  return atomic(database.sqlite, () => {
    const lesson = lessonForStart(database, from);
    const { link } = lesson;
    const mode = review ? "refresh" : link.next ? "learn" : "challenge";
    const selected = review ? link.depth : (link.next ?? "advanced");
    const title =
      link.title.replace(/(?:入门|扎实|深入|综合)(?:[：:].*)?$/, "").trim() || link.title;
    const text = `${review ? "复习查漏" : link.next ? "接着提高" : "综合训练"} · ${title}`;
    const id = newId(at),
      messageId = newId(at);
    const probe = review ? "quick" : "none";
    const setup: StudySetupV2 = { version: 2, mode, depth: selected, probe };
    database.sqlite
      .prepare(
        "INSERT INTO sessions(id,title,subject,setup,created_at,updated_at) VALUES(?,?,?,?,?,?)",
      )
      .run(id, text, link.subject, JSON.stringify(setup), at, at);
    database.sqlite
      .prepare(
        "INSERT INTO messages(id,session_id,seq,role,parts,created_at) VALUES(?,?,0,'user',?,?)",
      )
      .run(
        messageId,
        id,
        JSON.stringify([
          { type: "text", text },
          {
            type: "command",
            name: arrangementCommand,
            text: "【学习安排】沿用上次范围，按新安排继续。",
          },
        ]),
        at,
      );
    const drafts = lesson.a.units.map(({ levels: _levels, ...u }) => ({
      ...u,
      materials: ["原话"],
    }));
    const source = evaluatedUnits(database, drafts, at, selected, lesson);
    const a = calculate(
      database,
      id,
      {
        id: newId(at),
        version: 1,
        confirmed: false,
        title,
        reason: review
          ? "从上次学过的内容里查漏。"
          : link.next
            ? "用上学过的方法，接着学新内容。"
            : "把学过的方法放在一起练。",
        previousLesson: link,
        mode,
        recommended: selected,
        source,
        materials: ["原话"],
        paceFactor: taskPace(database, link.subject, mode),
      },
      { depth: selected, probe },
    );
    saveCard(database, id, a, messageId, at);
    return { sessionId: id };
  });
}
