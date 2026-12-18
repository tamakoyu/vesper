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
  routeKind,
  STUDY_DEPTHS,
  STUDY_MODES,
  type StudyDepth,
  type StudyMode,
  type StudySetupV2,
  type StudyUnitDraft,
  type StudyUnitScope,
  spokenMode,
  validateStudyUnits,
} from "@vesper/core";
import { type Database, type MessagePart, STUDY_SETUP_KEY } from "@vesper/db";
import { pointPriors } from "./scope-evidence.ts";
import { atomic } from "./study/study-days.ts";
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
  paused?: { phase: Phase; setup: StudySetupV2; timer: string | null };
  done: string[];
  active?: string;
  /** 已开始的单元沿用当时档位，连续调整也不能改变。 */
  startedDepths?: Record<string, StudyDepth>;
  spent: number;
}
type Proposal = {
  title: string;
  mode: StudyMode;
  recommended: StudyDepth;
  reason: string;
  units: StudyUnitDraft[];
};
const list = { type: "array", items: { type: "string" } };
const string = { type: "string" };
const questionType = { type: "string", enum: ["choice", "multi", "blank", "essay"] };
export const proposeStudy: ToolDef<Proposal> = {
  name: "propose_study",
  description:
    "按开场资料一次提交教学单元，按教学顺序给稳定短 id、目标、细点、材料、必需和可选前置、完成条件与四档新增内容。推荐一档并说明理由。程序估时、切分和建计划，不报分钟，不再确认。批卷用 log_paper。",
  parameters: {
    type: "object",
    properties: {
      title: string,
      mode: { type: "string", enum: Object.keys(STUDY_MODES).filter((m) => m !== "paper-review") },
      recommended: { type: "string", enum: STUDY_DEPTHS },
      reason: string,
      units: {
        type: "array",
        minItems: 1,
        items: {
          type: "object",
          properties: {
            id: string,
            kind: { type: "string", enum: ["lesson", "question"] },
            goal: string,
            pointIds: { ...list, description: "完整细点 id，从零学习每单元必填。" },
            leaves: { ...list, description: "对应考点 id，可省略自动推导。" },
            materials: {
              ...list,
              description: "原话、图片1、附件文件名或开场资料里的笔记路径。无则填空数组。",
            },
            required: list,
            optional: list,
            completion: string,
            additions: {
              type: "object",
              properties: { intro: string, solid: string, deep: string, advanced: string },
              description: "从首次纳入的一档起，逐档写具体新增内容。",
            },
            exercise: {
              type: "object",
              description: "专项每单元一道独立题，含附带的复验。",
              properties: {
                type: questionType,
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
  return row ? JSON.parse(String(row.state)).arrangement : null;
}

export function arrangementProgress(database: Database, id: string) {
  const a = readArrangement(database, id);
  return a?.confirmed ? progression(database, id, a.planId) : null;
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

function progression(database: Database, id: string, planId?: string) {
  const db = database.sqlite;
  // 学生选卡前的等候不参与这次分批。已开始的安排按已落库时间重算。
  if (!planId) return { spent: 0, done: [] as string[], active: "", used: 0 };
  const rows = db
    .prepare("SELECT id,status FROM plan_nodes WHERE plan_id=? AND status!='todo' ORDER BY ord")
    .all(planId);
  const done: string[] = [];
  let active = "";
  let used = 0;
  for (const row of rows) {
    const unit = String(row.id).slice(planId.length + 1);
    if (row.status === "doing") {
      if (active) throw new Error("有多个进行中的单元");
      active = unit;
      used =
        Number(
          db.prepare("SELECT sum(seconds) AS s FROM study_time WHERE node_id=?").get(String(row.id))
            ?.s ?? 0,
        ) / 60;
    } else done.push(unit);
  }
  const spent =
    Number(
      db.prepare("SELECT sum(seconds) AS s FROM study_time WHERE session_id=?").get(id)?.s ?? 0,
    ) / 60;
  return { spent, done, active, used };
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
      | "gradingId"
      | "graded"
      | "units"
      | "selected"
      | "startedDepths"
    >
  > &
  Options;

// 草稿只依赖已核实的材料、教学单元和已落库的进度。不读会回写的路线或计时器视图。
function calculate(database: Database, id: string, a: Base, patch: Options): Arrangement {
  const choice = { ...options(a), ...options(patch) };
  const { questionNos, unitIds, ...setup } = choice;

  if (!isStudySetup({ version: 2, mode: a.mode, ...setup })) throw new Error("学习设置无效");
  if (questionNos !== undefined && !a.graded) throw new Error("只有批改表能选题号");
  const selected = choice.depth ?? a.selected ?? a.recommended;
  const { done, spent, active, used } = progression(database, id, a.planId);
  if (choice.probeOnly && (active || done.length)) throw new Error("已经开讲，不能切回只做测底");
  let drafts = a.source;
  if (a.graded) {
    const nos = select(
      questionNos,
      a.graded.map((q) => q.id),
    );
    drafts = paperReviewUnits(a.graded.filter((q) => !nos || nos.has(q.id)));
    if (nos) for (const u of drafts) u.additions.solid ??= u.goal;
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
  const remaining = active
    ? Math.max(
        0,
        (previous.get(active)?.levels[startedDepths[active] ?? selected].estimatedMinutes ?? 0) -
          used,
      )
    : 0;
  const scope: StudyUnitScope = {
    pointIds: a.source.flatMap((u) => u.pointIds),
    leaves: a.source.flatMap((u) => u.leaves),
    materials: a.materials,
  };
  const estimated = estimateStudy({
    mode: a.mode,
    scope,
    units: drafts,
    recommended: a.recommended,
    ...setup,
    minutes: choice.minutes ?? null,
    progress: { spent, done, ...(active ? { active: { id: active, remaining } } : {}) },
  });
  const level = estimated.levels[selected];
  const targetMinutes =
    choice.minutes === null || !level.nowMinutes ? null : displayStudyMinutes(level.nowMinutes);
  return {
    ...a,
    ...choice,
    ...estimated,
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
export function previewArrangement(database: Database, id: string, change: ArrangementChange) {
  session(database, id);
  const a = readArrangement(database, id);
  if (!a) throw new Error("还没有学习安排");
  if (!checkVersion(a, change) || a.paused) return a;
  return calculate(database, id, a, change);
}

function scopeWidget(a: Arrangement, messageId: string): WidgetView {
  if (!a.routeId) throw new Error("缺少路线 id");
  const level = a.levels[a.selected];
  const byId = new Map(a.units.map((u) => [u.id, u]));
  const points = (keys: string[]) => [...new Set(keys.flatMap((k) => byId.get(k)?.pointIds ?? []))];
  const now = points(a.probeOnly ? a.units.map((u) => u.id) : [...a.done, ...level.now]);
  const later = points(level.later).filter((p) => !now.includes(p));
  const done = points(a.done).filter((p) => !points(level.now).includes(p));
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
      compressible: points(a.units.filter((u) => u.tier === "known").map((u) => u.id)),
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
    },
    state: { scope: { marks: {}, route } },
  };
}

function saveWidget(database: Database, id: string, w: WidgetView, at: number) {
  database.sqlite
    .prepare(`INSERT INTO widgets(id,session_id,message_id,kind,payload,state,status,created_at,answered_at)
 VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,state=excluded.state,status=excluded.status,answered_at=excluded.answered_at`)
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
  return w;
}

function writePlan(
  database: Database,
  id: string,
  a: Arrangement,
  at: number,
  diagnosing: boolean,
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
    const doing = !diagnosing && !a.active && u.id === level.now[0];
    insert.run(
      key,
      planId,
      u.goal.slice(0, 24),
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
  if (!diagnosing) a.active = level.now[0] ?? "";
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
) {
  if (!ready(a)) throw new Error("没有可开始的完整单元，请调整时间、范围或档位");
  const { setup, phase } = session(database, id);
  const level = a.levels[a.selected];
  const diagnosing = level.probe.count > 0;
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
  a.confirmed = true;
  a.version++;
  a.routeId ??= newId(at);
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
  writePlan(database, id, a, at, diagnosing);
  const route = scopeWidget(a, messageId);
  const prior = database.sqlite.prepare("SELECT state FROM widgets WHERE id=?").get(route.id);
  if (prior && route.state?.scope) {
    const old = JSON.parse(String(prior.state)).scope;
    route.state.scope = { ...old, route: route.state.scope.route };
  }
  saveWidget(database, id, route, at);
  setSession(database, id, updated, next, at, messageId);
  database.sqlite
    .prepare(
      "INSERT INTO settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
    )
    .run(STUDY_SETUP_KEY, JSON.stringify({ setup: updated }), at);
  saveCard(database, id, a, messageId, at, direct);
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
    session(database, id);
    const current = readArrangement(database, id);
    if (!current) throw new Error("还没有学习安排");
    if (!checkVersion(current, change))
      return { applied: false, continueTurn: false, arrangement: current };
    if (change.restore === true) return restore(database, id, current, at);
    if (current.paused) throw new Error("请先完成批改");
    const a = calculate(database, id, current, change);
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
    apply(database, id, a, at, messageId, !!direct);
    return { applied: true, continueTurn: !current.confirmed, arrangement: a };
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

export function openingOptions(text: string, mode: StudyMode) {
  const duration = text.match(/(\d+(?:\.\d+)?|[一二三四五六七八九十两]+|半)\s*个?(半?小时|分钟)/);
  const quantity = duration?.[1] ?? "";
  const amount = quantity === "半" ? 0.5 : Number(quantity) || numberOf(quantity);
  const minutes = duration
    ? Math.ceil(duration[2] === "分钟" ? amount : amount * 60 + (duration[2] === "半小时" ? 30 : 0))
    : 0;
  const count = mode === "practice" && text.match(/([一二三四五六七八九十两\d]+)\s*道/);
  const only =
    (mode === "explain" && /只讲(?:这[一]?道|原题)/.test(text)) ||
    (mode === "paper-review" && /只批改|只判卷/.test(text));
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
  if (Array.isArray(brief.笔记)) materials.push(...brief.笔记.map((n) => n.path));
  for (const r of database.sqlite
    .prepare(`SELECT part.value->>'$.output' AS output FROM messages m,json_each(m.parts) part
  WHERE m.session_id=? AND m.role='tool' AND part.value->>'$.name'='notes_search' AND part.value->>'$.isError' IS NOT 1`)
    .all(ctx.sessionId)) {
    const results = JSON.parse(String(r.output));
    if (Array.isArray(results))
      for (const note of results) if (typeof note.path === "string") materials.push(note.path);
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
  if (!Array.isArray(input.units) || !input.units.length) throw new Error("请给出教学单元");
  const ids = input.units.flatMap((u) => u.pointIds);
  const priors = pointPriors(database, ids, ctx.now(), input.recommended);
  const source = input.units.map((u) => {
    if (input.mode === "learn" && !u.pointIds.length) throw new Error("从零学习需要完整细点 id");
    if (!["lesson", "question"].includes(u.kind)) throw new Error("教学单元类型无效");
    if (
      u.exercise &&
      (!questionType.enum.includes(u.exercise.type) ||
        (u.exercise.retest !== undefined && !questionType.enum.includes(u.exercise.retest)))
    )
      throw new Error("题型无效");
    if (
      !Array.isArray(u.pointIds) ||
      !Array.isArray(u.materials) ||
      !Array.isArray(u.required) ||
      !Array.isArray(u.optional) ||
      (u.leaves !== undefined && !Array.isArray(u.leaves))
    )
      throw new Error("请用数组填写细点、考点、材料和前置");
    const leaves = u.leaves ?? [...new Set(u.pointIds.map((p) => POINT_BY_ID.get(p)?.leaf ?? ""))];
    const tiers = u.pointIds.map((p) => priors[p]?.tier ?? "none");
    const tier =
      tiers.length && tiers.every((t) => t === "known")
        ? "known"
        : tiers.includes("weak")
          ? "weak"
          : tiers.includes("none") || !tiers.length
            ? "none"
            : "likely";
    const draft: StudyUnitDraft = {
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
      tier,
      ...(u.exercise ? { exercise: u.exercise } : {}),
    };
    return draft;
  });
  return { source: validateStudyUnits(source, scope), materials };
}

function propose(
  ctx: ToolContext,
  input: Proposal,
  paper?: { gradingId: string; graded: GradedStudyQuestion[] },
) {
  const { database, sessionId: id, messageId } = ctx;
  const { setup, subject } = session(database, id);
  const previous = readArrangement(database, id);
  if (previous && (!previous.paused || !paper)) throw new Error("已有学习安排，请在原安排上修改");
  const { title, reason, mode, recommended } = input;
  if (
    !Object.hasOwn(STUDY_MODES, mode) ||
    (setup.mode && setup.mode !== mode) ||
    !!paper !== (mode === "paper-review")
  )
    throw new Error("请按已选学习情况安排，批改后才能安排讲评");
  if (!title.trim() || !reason.trim() || !STUDY_DEPTHS.includes(recommended))
    throw new Error("请写标题、推荐档和理由");
  const parts = openingParts(database, id, !!previous);
  const text = parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
  const { choice, direct } = openingOptions(text, mode);
  if (mode === "refresh" && setup.probeOnly && setup.probe === "none")
    throw new Error("只做摸底需要开启测底");
  const data = paper
    ? { ...paper, source: paperReviewUnits(paper.graded), materials: paper.graded.map((q) => q.id) }
    : confirmedSource(ctx, input, parts, subject);
  const at = ctx.now();
  const a = calculate(
    database,
    id,
    {
      ...data,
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
  if (!a.source.some((u) => u.additions.intro) && !paper) throw new Error("基础档缺少教学单元");
  if ((direct || a.probeOnly) && ready(a)) {
    const result = atomic(database.sqlite, () => apply(database, id, a, at, messageId, true));
    ctx.emit({ type: "study_setup", sessionId: id });
    ctx.emit({ type: "widget", widget: result.route });
    ctx.emit({ type: "phase", phase: result.phase, reason: "按学习安排继续" });
    return { output: arrangementSummary(a) };
  }
  const widget = saveCard(database, id, a, messageId, at);
  ctx.emit({ type: "widget", widget });
  return { output: "学习安排已展示，等学生点开始学习。", terminal: true };
}

export function arrangeGrading(
  ctx: ToolContext,
  grading: WidgetView,
  rows: {
    no: string;
    type: string;
    result: string;
    errorType?: string;
    diagnosis?: string;
    point?: string;
    pointIds?: string[];
  }[],
) {
  const graded = rows.map((row): GradedStudyQuestion => {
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
          : { id: `${kind}:${String(row.diagnosis ?? "").trim() || row.point || row.no}`, kind },
      pointIds,
      leaves: [...new Set(pointIds.map((p) => POINT_BY_ID.get(p)?.leaf ?? ""))],
    };
  });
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
    { gradingId: grading.id, graded },
  );
}

export function pauseForPaper(
  database: Database,
  id: string,
  text: string,
  messageId: string,
  at: number,
) {
  if (
    /不(?:要|用|想)?批改/.test(text) ||
    (spokenMode(text) !== "paper-review" && !/(?:新|这)(?:一)?(?:张|份)?试卷/.test(text))
  )
    return false;
  return atomic(database.sqlite, () => {
    const a = readArrangement(database, id);
    if (!a?.confirmed || a.paused || a.mode === "paper-review") return false;
    const { setup, phase, timer } = session(database, id);
    a.paused = { setup, phase: phase ?? "teach", timer };
    a.version++;
    database.sqlite
      .prepare("UPDATE widgets SET state=? WHERE id=?")
      .run(JSON.stringify({ arrangement: a }), a.id);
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
  if (!a?.paused || !a.planId) throw new Error("没有暂存的学习安排");
  const { setup, phase, timer } = a.paused;
  delete a.paused;
  a.version = current.version + 1;
  const messageId = studentCommand(database, id, "【学习安排】批改结束，接回原进度。", at);
  if (!current.paused) db.prepare("UPDATE widgets SET status='expired' WHERE id=?").run(current.id);
  db.prepare("UPDATE plans SET active=(id=?) WHERE session_id=?").run(a.planId, id);
  if (current.routeId && !current.paused) a.routeId = newId(at);
  saveWidget(database, id, scopeWidget(a, messageId), at);
  db.prepare("UPDATE widgets SET state=? WHERE id=?").run(JSON.stringify({ arrangement: a }), a.id);
  setSession(database, id, setup, phase, at, messageId, timer);
  return { applied: true, continueTurn: true, arrangement: a };
}

export function arrangementSummary(a: Arrangement) {
  const level = a.levels[a.selected];
  return `学习安排已确认，${STUDY_MODES[a.mode]}，${a.selected}，本次约 ${displayStudyMinutes(level.nowMinutes)} 分钟，测底 ${level.probe.count} 题。按当前计划继续，不再确认范围或计划。${a.probeOnly ? "只做测底。" : ""}${a.mode === "paper-review" && a.selected === "intro" ? "只批改，简短总结，不出题。" : ""}${a.mode === "explain" && a.selected === "intro" ? "只讲原题，不追加练习。" : ""}`;
}

export function unfinishedArrangement(database: Database, id: string) {
  const a = readArrangement(database, id);
  return (
    a?.confirmed &&
    !a.paused &&
    !!database.sqlite
      .prepare("SELECT 1 FROM plan_nodes WHERE plan_id=? AND status IN ('doing','todo') LIMIT 1")
      .get(a.planId ?? "")
  );
}
