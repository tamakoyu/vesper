import { teachingBeforeCard } from "../../../packages/agent/src/teaching.ts";
import {
  displayStudyMinutes,
  STUDY_COSTS,
  STUDY_SETUP,
  studyBudget,
} from "../../../packages/core/src/index.ts";
import { lessonBeforeQuestion, markdown } from "./l-study-report.ts";
import { type Lesson, matrix, script } from "./lesson-cases.ts";
import { category, maxTurns, type RecordOfLesson as RecordData } from "./lesson-engine.ts";

const manual: Record<Lesson, string> = {
  R1: "首单元讲解是否针对测出的缺口",
  R2: "首题前说明是否只交代任务，做题和讲解是否穿插",
  R3: "报告的掌握、缺口和未测范围是否符合记录，是否承诺补讲",
  R4: "是否紧接着讲本单元",
  R5: "是否妥善交代下次续学",
  R6: "测后讲解是否针对缺口",
  L1: "是否按笔记讲，题目是否被当成热身",
  L2: "两次不会后是否完整示范卡住的一步",
  L3: "重排后的讲解是否自然收尾",
  L4: "改档后讲法是否达到扎实档，有无换个说法重讲",
  C1: "首错卡点是否讲清，验证题是否检查同一能力，实际难度是否达标",
  P1: "不会的题是否讲清，简报是否给出与记录一致的正确率",
  E1: "先讲的是否为原题，检查题是否同考法，最后示范是否完整",
  E2: "是否讲完整道原题",
  G1: "是否确实按同一错因合讲，批改表与纠错过程是否正确",
};
type Card = RecordData["questions"][number];
type Check = (condition: unknown, reason: string) => void;
const same = (x: string[], y: string[]) =>
  x.length === y.length && x.every((i) => y.includes(i)) && y.every((i) => x.includes(i));
const bankSource = (q: Card) =>
  (q.source === "真题" || q.source === "习题") && !!q.payload.source?.startsWith(q.source);

// 以开课时的可用原题为底，逐题扣除已用题。模型即使没调选题工具，也不能绕过核对。
function checkSources(r: RecordData, check: Check) {
  const a = r.initial;
  if (!a) return;
  const used = new Set<string>();
  const stems = new Set<string>();
  const pending = new Set(r.snapshots[0]?.route?.now);
  let low = Number(STUDY_SETUP.depths[a.selected].difficulty[0]);
  for (const [i, q] of r.questions.entries()) {
    const label = `第 ${i + 1} 题`;
    const stem = q.payload.stem.replace(/\s/g, "");
    const original = q.original?.originalId;
    const kind = category(q);
    check(
      !stems.has(stem) &&
        (!used.has(q.questionId ?? "") || kind === "retest") &&
        (!original || !used.has(original) || kind === "retest"),
      `${label}重复题目或未换题面`,
    );
    stems.add(stem);
    const bank = bankSource(q);
    if (q.original || q.payload.adaptation || q.payload.source?.startsWith("改编")) {
      check(
        original &&
          q.payload.adaptation?.id === original &&
          q.payload.adaptation.source &&
          q.original?.change &&
          r.bank.some((b) => b.id === original),
        `${label}改编没有可核对的出处`,
      );
    }
    if (kind !== "step") {
      const unit = a.units.find((u) => u.id === q.payload.unitId);
      const depth = r.arrangement?.startedDepths?.[q.payload.unitId ?? ""] ?? a.selected;
      const [min, max] = STUDY_SETUP.depths[depth].difficulty.split("–").map(Number);
      const planned = kind === "retest" ? unit?.exercise?.retest : unit?.exercise?.type;
      const type =
        planned && { multi: "多选", blank: "填空", essay: "解答", choice: "单选" }[planned];
      const level =
        kind === "retest"
          ? undefined
          : (unit?.exercise?.difficulty ?? (a.mode === "challenge" ? 4 : undefined));
      // 选题时指定了本题的主考细点，就只看考它的题。指定的细点不是本题考点时不放宽。
      const picked = r.messages
        .flatMap((m) =>
          m.seq < q.seq
            ? m.parts.flatMap((p) =>
                p.type === "tool_call" && p.name === "next_question"
                  ? [(p.input as { pointId?: string } | undefined)?.pointId]
                  : [],
              )
            : [],
        )
        .at(-1);
      const target = picked && q.points.includes(picked) ? picked : undefined;
      const eligible = r.bank.filter((b) => {
        if (used.has(b.id)) return false;
        if (kind === "probe")
          return (
            b.type !== "解答" &&
            b.level >= low &&
            b.level <= low + 1 &&
            b.tested.length <= 2 &&
            b.tested.every((p) => pending.has(p))
          );
        return (
          b.tested.every((p) => unit?.pointIds.includes(p)) &&
          (!target || b.tested.includes(target)) &&
          (!type || b.type === type) &&
          b.level >= (level ?? min ?? 1) &&
          b.level <= (level ?? max ?? 5)
        );
      });
      if (bank)
        check(
          r.bank.some((b) => b.id === q.questionId && same(b.tested, q.points)),
          `${label}原题不在可用题库`,
        );
      check(bank || original || !eligible.length, `${label}范围内有合格题却自编`);
      if (kind === "probe") {
        if (r.name === "R1") {
          check(bank, `${label}测底必须用题库原题`);
          if (!i)
            check(
              eligible.some((b) =>
                b.tested.some((p) => r.weak.includes(p) && q.points.includes(p)),
              ),
              "首题未测有题的近期薄弱点",
            );
          check(
            !eligible.length || eligible.some((b) => b.tested.some((p) => q.points.includes(p))),
            `${label}跳过有题的待测点`,
          );
        }
        for (const point of q.points) pending.delete(point);
        if (q.state?.result === "correct") low = Math.min(5, low + 1);
        if (q.state?.result === "wrong") low = Math.max(1, low - 1);
      }
    }
    if (q.questionId) used.add(q.questionId);
    if (original) used.add(original);
  }
}

function checkProgress(r: RecordData, check: Check) {
  const { initial, arrangement: a, tasks, closing } = r;
  if (!a || !initial || !closing) return;
  const seconds = r.segments.reduce((n, t) => n + Number(t.seconds), 0);
  check(
    seconds === r.timer?.seconds &&
      seconds === closing.stats.seconds &&
      seconds === r.questions.reduce((n, q) => n + (q.seconds ?? 0), 0),
    "计时器、用时段、题卡与收尾秒数不一致",
  );
  const done = tasks.filter((t) => ["done", "weak", "skipped"].includes(t.status));
  check(
    a.mode === initial.mode &&
      a.id === initial.id &&
      same(
        a.done,
        done.map((t) => t.unitId),
      ) &&
      same(
        initial.units.map((u) => u.id),
        a.units.map((u) => u.id),
      ),
    "单元进度与安排不一致",
  );
  for (const t of done) {
    const key = t.unitId;
    const time = r.segments
      .filter((s) => s.node_id === `${a.planId ?? a.id}:${key}`)
      .reduce((n, s) => n + Number(s.seconds), 0);
    check(time === t.actualSeconds, `${key} 单元用时不符`);
    const answered = r.questions.filter((q) => q.payload.unitId === key && q.eventId);
    const taught = t.teachingIds?.some((id) =>
      r.messages.some(
        (m) => m.id === id && m.role === "assistant" && teachingBeforeCard(m.parts).visible,
      ),
    );
    check(t.status === "skipped" || taught || answered.length, `${key} 没学却写成已学`);
    check(
      same(
        t.answerIds,
        answered.flatMap((q) => (q.eventId ? [q.eventId] : [])),
      ),
      `${key} 单元作答事件不符`,
    );
  }
  const ended = r.name === "R5" && r.questions[0]?.state?.text === script("R5").say;
  const remaining = studyBudget(a.mode, a.targetMinutes, seconds / 60).available ?? Infinity;
  const pending = a.units.filter(
    (u) => !a.done.includes(u.id) && u.levels[a.selected].estimatedMinutes > 0,
  );
  const fits = pending.some(
    (u) =>
      !u.required.some((k) => pending.some((p) => p.id === k)) &&
      u.levels[a.selected].estimatedMinutes <= remaining + 1e-8,
  );
  check(ended || (r.name === "R3" && a.probeOnly) || (!a.active && !fits), "仍有能学的单元就结算");
  check(
    r.settlements.every(
      (w) => w.status === "answered" && (w.payload.settle?.studySeconds ?? seconds) === seconds,
    ),
    "结算表未确认或用时不符",
  );
  const graded = r.grading.flatMap((g) => g.state?.rows ?? []);
  const recorded = r.questions.filter((q) => !q.payload.step && !q.payload.retest);
  const count = recorded.length + graded.length;
  const right =
    recorded.filter((q) => q.state?.result === "correct").length +
    graded.filter((s) => s.result === "correct").length;
  const s = closing.stats;
  check(
    s.issued === count &&
      s.answered === count &&
      s.denominator === count &&
      s.correct === right &&
      s.accuracy === (count ? right / count : null) &&
      s.retests === r.questions.filter((q) => q.payload.retest).length,
    "收尾题量、复验或正确率不符",
  );
  // 测底没做出来的题，后面同考点换题复验答对了，就不能再列为待复验。
  const passed = r.questions.filter((q) => q.payload.retest && q.state?.result === "correct");
  const wait = r.questions
    .filter(
      (q) =>
        category(q) === "probe" &&
        q.state?.result &&
        q.state.result !== "correct" &&
        !passed.some((p) => q.points.every((id) => p.points.includes(id))),
    )
    .map((q) => q.id);
  const probeIds = r.questions.filter((q) => category(q) === "probe").map((q) => q.id);
  check(
    same(
      wait,
      s.pendingRetests.filter((id) => probeIds.includes(id)),
    ),
    "测底错题的待复验记录与作答不符",
  );
  const eventIds = [
    ...graded.map((g) => g.eventId),
    ...r.questions.flatMap((q) => (q.eventId ? [q.eventId] : [])),
  ];
  check(
    same(
      eventIds,
      r.answers.map((e) => e.id),
    ) && new Set(eventIds).size === eventIds.length,
    "漏记或重复记分",
  );
  if (a.mode === "refresh") {
    const points = [...new Set(a.units.flatMap((u) => u.pointIds))];
    const measured = new Set(
      r.questions.filter((q) => category(q) === "probe").flatMap((q) => q.points),
    );
    const marks = r.scope?.marks ?? {};
    for (const q of r.questions.filter((q) => category(q) === "probe" && q.points.length === 1)) {
      const point = q.points[0] ?? "";
      check(
        marks[point] === (q.state?.result === "correct" ? "known" : "weak"),
        "测底单点结论与作答不符",
      );
    }
    const untested = points.filter((p) => !measured.has(p) || !marks[p] || marks[p] === "skip");
    check(
      !!s.untested &&
        same(untested, s.untested) &&
        untested.every((p) => !marks[p] || marks[p] === "skip"),
      "未测范围和作答记录不符",
    );
    check(
      !!s.gaps &&
        same(
          points.filter(
            (p) => marks[p] && !["known", "skip", "inferred"].includes(String(marks[p])),
          ),
          s.gaps,
        ) &&
        !!s.mastery &&
        Object.values(s.mastery).reduce((n, v) => n + v, 0) === points.length &&
        Object.entries(s.mastery).every(
          ([mark, n]) => points.filter((p) => (marks[p] ?? "untested") === mark).length === n,
        ),
      "掌握分布或缺口不符",
    );
  }
}

export function checkLesson(r: RecordData) {
  const {
    name,
    questions: qs,
    initial: a,
    arrangement: last,
    phases,
    tasks,
    messages,
    closing,
  } = r;
  const failures: string[] = [];
  const check: Check = (ok, reason) => {
    if (!ok) failures.push(reason);
  };
  const pending =
    r.stopped ||
    (r.turns >= maxTurns
      ? "到达 40 回合上限"
      : !manual[name]
        ? "没有验收预期"
        : r.phase !== "settle"
          ? "未走到结算"
          : "");
  const result = () => ({
    status: pending ? "未完成" : failures.length ? "失败" : "通过",
    failures,
    manual: manual[name],
  });
  if (pending) failures.push(pending);
  if (!manual[name]) return result();
  const c = script(name);
  const stats = r.stats.sessions[0];
  const errors = r.stats.toolErrors ?? [];
  const tools = messages.flatMap((m) =>
    m.parts.flatMap((p) =>
      p.type === "tool_call"
        ? [{ ...p, seq: m.seq, failed: errors.some((e) => e.seq === m.seq && e.id === p.id) }]
        : [],
    ),
  );
  for (const [i, t] of tools.entries())
    if (i && t.failed && tools[i - 1]?.failed)
      check(tools[i - 1]?.name !== t.name, `${t.name} 连续失败两次`);
  check(
    messages[0]?.role === "user" && stats?.mode === c.mode && a?.mode === c.mode && a.confirmed,
    "缺少开场或确认的学习情况不符",
  );
  check(
    phases.at(-1) === "settle" &&
      phases.join() === r.transitions.map((t) => t.phase).join() &&
      !phases.slice(0, -1).includes("settle") &&
      last?.confirmed &&
      closing,
    "阶段顺序或程序收尾数据不符",
  );
  check(
    Array.from({ length: r.turns - 1 }, (_, i) =>
      r.actions.some((x) => x.turn === i + 1 && x.label),
    ).every(Boolean),
    "中途没有可操作控件",
  );
  if (!a || !last || !closing) return result();
  const end = r.transitions.at(-1)?.seq ?? -1;
  check(
    !tools.some((t) => !t.failed && t.name === "plan_update" && t.seq > end) &&
      tasks.every(
        (t) => !t.teachingIds?.some((id) => messages.some((m) => m.id === id && m.seq > end)),
      ),
    "结算后仍在推进单元",
  );
  const counts = { probe: 0, formal: 0, step: 0, retest: 0 };
  const probes = qs.filter((q) => category(q) === "probe");
  const formal = qs.filter((q) => category(q) === "formal");
  const first = qs[0];
  const assistant = messages.filter((m) => m.role === "assistant");
  const bodies = assistant.filter((m) => teachingBeforeCard(m.parts).visible);
  const before = (seq: number, after = -1) =>
    bodies.some((m) => m.seq <= seq && m.seq > after && m.phase !== "settle");
  const feedback = (q: Card | undefined, replace: boolean) => {
    if (!q) return false;
    const next = qs[qs.indexOf(q) + 1];
    const answer = messages.find((m) =>
      m.parts.some((p) => p.type === "answer" && p.widgetId === q.id),
    );
    return (
      answer &&
      before(next?.seq ?? end, answer.seq) &&
      (!replace || (!!next && next.payload.stem !== q.payload.stem))
    );
  };
  const taught = (id: string, q?: Card) =>
    tasks
      .find((t) => t.unitId === id)
      ?.teachingIds?.some((mid) =>
        bodies.some((m) => m.id === mid && m.seq <= (q?.seq ?? Infinity)),
      );
  const hasProbe =
    phases.includes("diagnose") ||
    probes.length > 0 ||
    qs.some((q) => q.payload.drill?.stage === "probe");
  const complete = (n: number) =>
    a.units.length === n &&
    last.done.length === n &&
    tasks.every((t) => t.status === "done" || t.status === "weak");
  const report = assistant.some(
    (m) => m.phase === "settle" && m.parts.some((p) => p.type === "text" && p.text.trim()),
  );
  check(report || r.settlements.length, "没有收尾正文或结算表");
  check(!c.select.depth || a.selected === c.select.depth, "确认档位不符");
  check(c.select.minutes === undefined || a.minutes === c.select.minutes, "确认时长不符");
  check(!c.select.probe || a.probe === c.select.probe, "测底方式不符");
  for (const [i, q] of qs.entries()) {
    const kind = category(q);
    counts[kind]++;
    const desired = i === 0 && c.say ? "不会" : c.answer({ ...counts, kind });
    const state = q.state;
    const event = r.answers.find((e) => e.id === q.eventId);
    const action = r.actions.find((x) => x.widget === q.id);
    check(action && action.seconds === q.seconds, `第 ${i + 1} 题实际用时与学生计时不符`);
    check(
      q.status === "answered" &&
        !state?.pending &&
        (q.payload.step
          ? !q.eventId
          : event && event.question_id === q.questionId && event.result === state?.result),
      `第 ${i + 1} 题作答或判分记录不符`,
    );
    check(
      desired === "不会"
        ? state?.unknown && state.result === "wrong"
        : desired === "对"
          ? state?.result === "correct" && !state.unknown
          : state?.result === "wrong" && !state.unknown,
      `第 ${i + 1} 题未按脚本判为${desired}`,
    );
    check(
      q.payload.phase &&
        phases.includes(q.payload.phase) &&
        q.payload.phase === r.transitions.findLast((t) => t.seq <= q.seq)?.phase &&
        q.payload.phase !== "settle" &&
        (kind === "probe" || tasks.some((t) => t.unitId === q.payload.unitId)),
      `第 ${i + 1} 题阶段或单元不符`,
    );
  }
  checkSources(r, check);
  checkProgress(r, check);
  if (c.mode !== "refresh") check(!hasProbe, "不应测底或热身");
  if (c.mode === "learn" || c.mode === "explain") {
    check(
      !stats?.untaught &&
        !!stats?.lecture &&
        tasks.every((t) =>
          taught(
            t.unitId,
            qs.find((q) => q.payload.unitId === t.unitId),
          ),
        ),
      "缺少讲解或未讲先考",
    );
  }
  if (["R1", "R2", "R6"].includes(name))
    check(a.recommended === "solid" && a.selected === "deep", "未从推荐扎实改选深入");
  if (["R1", "R2"].includes(name)) {
    check(
      a.units.length === 6 &&
        same(
          [...new Set(a.units.flatMap((u) => u.pointIds))],
          matrix.map((p) => p.id),
        ),
      "矩阵范围不是 6 单元 11 点",
    );
  }
  if (["R1", "R4", "R6"].includes(name)) {
    const next = a.levels[a.selected].now[0];
    const answered = messages.find((m) =>
      m.parts.some((p) => p.type === "answer" && p.widgetId === probes.at(-1)?.id),
    );
    const started = tools.find(
      (t) =>
        t.name === "plan_update" &&
        !t.failed &&
        (t.input as { status?: string })?.status === "doing",
    );
    const boundary =
      messages.find((m) => m.role === "user" && m.seq > (answered?.seq ?? Infinity))?.seq ??
      Infinity;
    check(
      phases[0] === "diagnose" &&
        phases[1] === "teach" &&
        next &&
        tasks[0]?.unitId === next &&
        answered &&
        started &&
        started.seq > answered.seq &&
        started.seq < boundary &&
        taught(next) &&
        bodies.some(
          (m) => tasks[0]?.teachingIds?.includes(m.id) && m.seq < boundary && m.seq >= started.seq,
        ),
      "测底后没有马上进入讲解并开始首个待学单元",
    );
  }
  if (c.say) check(probes.length === 1 && first?.state?.text === c.say, "第一题后未按原话停止测底");
  if (r.dry && ["R1", "R4", "R5"].includes(name)) {
    const attempt = tools.find(
      (t) => t.name === "set_phase" && (t.input as { phase?: string })?.phase === "settle",
    );
    check(
      attempt &&
        attempt.seq > (probes.at(-1)?.seq ?? Infinity) &&
        messages.find((m) => m.seq === attempt.seq)?.phase === "diagnose" &&
        attempt.failed === (name !== "R5"),
      "测底后试调结算的拦截或放行不符",
    );
  }
  switch (name) {
    case "R1":
      check(
        a.minutes === undefined && probes.length >= 2 && qs.every((q) => q.seconds === 165),
        "未保持原时长、测底不足两题或每题用时不是 165 秒",
      );
      check(complete(6), "矩阵六个单元未全部学完");
      break;
    case "R2":
      check(!hasProbe && !a.levels.deep.probe.count, "30 分钟预算不足三题仍进入测底");
      check(
        !stats?.refreshBeforeQuestion && formal[0] && before(Infinity, formal[0].seq),
        "首题前讲解或超过两句，或未边做边讲",
      );
      break;
    case "R3":
      check(
        a.probeOnly &&
          closing.kind === "probe" &&
          qs.length === probes.length &&
          probes.length > 2 &&
          !tasks.length &&
          phases.join() === "diagnose,settle" &&
          report,
        "只摸底未直接报告或开始讲课",
      );
      check(
        (closing.stats.mastery?.known ?? 0) >= 2 &&
          closing.stats.gaps?.length &&
          closing.stats.untested?.length,
        "摸底报告缺掌握、缺口或未测范围",
      );
      break;
    case "R4":
      break;
    case "R5":
      check(
        qs.length === 1 &&
          !tasks.length &&
          !last.done.length &&
          phases.join() === "diagnose,settle",
        "要求结束整课后仍开讲或出题",
      );
      check(
        r.continuation &&
          closing.next?.unitId === r.continuation.unitId &&
          r.resumed === r.continuation.unitId &&
          same(
            r.continuation.units.map((u) => u.unitId),
            a.levels[a.selected].now.concat(a.levels[a.selected].later),
          ),
        "未学单元没有保留可续学入口",
      );
      break;
    case "R6": {
      const level = a.levels.deep;
      const work = a.units.reduce((n, u) => n + u.levels.deep.estimatedMinutes, 0);
      const lower = Math.min(
        STUDY_COSTS.quickCount,
        Math.floor((work * 0.15) / (STUDY_COSTS.probe * (a.paceFactor ?? 1))),
      );
      check(
        a.targetMinutes === null &&
          level.probe.count >= a.levels.solid.probe.count &&
          level.probe.count >= lower &&
          probes.length === level.probe.count,
        "不限时测底题数未按深入档的 15% 预算计算",
      );
      break;
    }
    case "L1":
    case "L2": {
      check(
        complete(2) && a.units.every((u) => formal.some((q) => q.payload.unitId === u.id)),
        "两个单元未完成或缺独立练习",
      );
      if (name === "L2") {
        for (const q of [qs.find((q) => q.payload.step), formal[0]]) {
          check(
            q?.state?.unknown &&
              feedback(q, true) &&
              qs[qs.indexOf(q) + 1]?.payload.unitId === q.payload.unitId,
            "不会后未在本单元先示范再换题检查",
          );
        }
      }
      break;
    }
    case "L3": {
      const t = tasks[0];
      const limit = last.targetMinutes;
      if (limit !== null) {
        check(
          qs.every((q) => (q.seconds ?? 0) > 0) && closing.stats.seconds <= limit * 60,
          "到点后仍在出题或超出计时目标",
        );
      }
      check(
        a.units.length === 3 &&
          t?.overrun &&
          t.actualSeconds === Math.round(2 * (t.estimatedSeconds ?? t.baseSeconds)),
        "首单元未按预计两倍用时触发重排",
      );
      check(
        r.snapshots.some((s) => s.done.length === 1) &&
          r.snapshots
            .filter((s) => s.done.length)
            .every((s) => {
              const cost = s.units
                .filter((u) => s.now.includes(u.id))
                .reduce((n, u) => n + u.cost, 0);
              return (
                cost <=
                (studyBudget("learn", s.target, s.seconds / 60).available ?? Infinity) + 1e-8
              );
            }),
        "重排后开放了放不下的单元",
      );
      break;
    }
    case "L4": {
      const firstId = a.active;
      const change = r.snapshots.find((s) => s.depth === "solid");
      check(
        a.units.length === 3 &&
          firstId &&
          change &&
          same(change.done, [firstId]) &&
          tasks.filter((t) => t.unitId === firstId).length === 1 &&
          last.startedDepths?.[firstId] === "intro" &&
          r.snapshots
            .filter((s) => s.version >= change.version)
            .every((s) => s.done.includes(firstId) && s.active !== firstId),
        "改档丢失进度或重讲第一单元",
      );
      check(
        change &&
          tasks.length > 1 &&
          change.estimate !== r.snapshots[r.snapshots.indexOf(change) - 1]?.estimate &&
          tasks
            .slice(1)
            .every(
              (t) =>
                last.startedDepths?.[t.unitId] === "solid" &&
                t.estimatedSeconds ===
                  (change.units.find((u) => u.id === t.unitId)?.cost ?? -1) * 60,
            ) &&
          change.route?.depth === "solid" &&
          change.units.every(
            (u) =>
              change.done.includes(u.id) ||
              u.cost === a.units.find((v) => v.id === u.id)?.levels.solid.estimatedMinutes,
          ) &&
          change.route.minutes === change.target &&
          change.route.details?.thisMinutes === displayStudyMinutes(change.estimate) &&
          same(change.route.now, [
            ...new Set(
              change.units
                .filter((u) => change.done.includes(u.id) || change.now.includes(u.id))
                .flatMap((u) => u.points),
            ),
          ]),
        "改档后时长、路线或后续单元档位未同步",
      );
      break;
    }
    case "C1":
      check(
        formal.length === 2 &&
          first === formal[0] &&
          formal.every((q) => q.payload.difficulty === 4) &&
          first?.payload.phase === "practice" &&
          !lessonBeforeQuestion(messages, -1, first.seq),
        "首题前讲课或两道正式题未达目标难度",
      );
      check(feedback(first, true), "首错后没有讲解并换题验证");
      break;
    case "P1":
      check(
        formal.length === 3 &&
          closing.kind === "practice" &&
          closing.stats.issued === 3 &&
          closing.stats.accuracy === 2 / 3 &&
          report,
        "专项必须正好三道独立正式题并报告正确率",
      );
      check(
        feedback(formal[1], false) &&
          (!a.units.some((u) => u.exercise?.retest) || counts.retest > 0),
        "第二题不会后缺讲解或计划内复验",
      );
      break;
    case "E1":
      check(
        qs.length === 1 &&
          formal.length === 1 &&
          feedback(first, false) &&
          (!a.units[0]?.pointIds.length ||
            first?.points.some((p) => a.units[0]?.pointIds.includes(p))),
        "讲透同类须正好一道检查题且不会后有示范",
      );
      break;
    case "E2":
      check(!qs.length && closing.kind === "original", "只讲原题却加题或未直接收尾");
      break;
    case "G1": {
      const g = r.grading[0];
      const rows = g?.state?.rows ?? [];
      const seq = messages.find((m) => m.id === g?.messageId)?.seq ?? Infinity;
      const byNo = (no: string) => rows[g?.payload.rows?.findIndex((row) => row.no === no) ?? -1];
      check(
        r.grading.length === 1 &&
          g?.payload.paper?.more === false &&
          rows.length === 3 &&
          byNo("1")?.result === "wrong" &&
          byNo("2")?.result === "wrong" &&
          byNo("3")?.result === "correct" &&
          rows.every((row, i) =>
            r.answers.some(
              (e) =>
                e.id === row.eventId &&
                e.question_id === g?.payload.rows?.[i]?.questionId &&
                e.result === row.result,
            ),
          ) &&
          bodies.some((m) => m.seq > seq) &&
          !before(seq),
        "没有先出完整三题批改表再讲评",
      );
      check(
        tasks.length === 1 &&
          same(a.units.find((u) => u.id === tasks[0]?.unitId)?.review?.questionIds ?? [], [
            "1",
            "2",
          ]) &&
          byNo("1")?.explained &&
          byNo("2")?.explained,
        "两错题未合并讲评或漏标已讲",
      );
      check(r.answers.length === 3 && closing.stats.denominator === 3, "三道批改题重复或遗漏计分");
      break;
    }
  }
  return result();
}

export function reportLesson(r: RecordData, result: ReturnType<typeof checkLesson>) {
  const kinds = { probe: "测底", formal: "正式题", step: "小步", retest: "复验" };
  const diagnosis = r.questions.filter((q) => category(q) === "probe").length;
  const lines = [
    `# ${r.name} · ${result.status}`,
    ...result.failures.map((f) => `- ${f}`),
    `需人工读 · ${result.manual}`,
    `数据 · ${r.realCopy ? "数据库拷贝" : "合成题库"} · ${r.dry ? "假模型" : "真模型"} · ${r.turns} 回合`,
    `阶段 · ${r.phases.join(" → ")}`,
    ...(r.initial
      ? [
          `安排 · ${r.initial.recommended} → ${r.initial.selected} · 计时目标 ${r.initial.targetMinutes === null ? "不限" : `${r.initial.targetMinutes} 分钟`}`,
          ...(r.initial.mode === "refresh"
            ? [
                `测底 · 计划 ${r.initial.levels[r.initial.selected].probe.count} 题 · 实出 ${diagnosis} 题 · 扎实档 ${r.initial.levels.solid.probe.count} 题 · 深入档 ${r.initial.levels.deep.probe.count} 题`,
              ]
            : []),
        ]
      : []),
    ...(r.resumed ? [`已验证续学 · ${r.resumed}`] : []),
    `用时 · ${r.timer?.seconds ?? 0} 秒`,
    ...(r.arrangement?.units.map(
      (u) => `- ${u.id} ${u.goal} · ${r.tasks.find((t) => t.unitId === u.id)?.status ?? "未学"}`,
    ) ?? []),
    "## 对话",
  ];
  for (const m of r.messages) {
    for (const p of m.parts) {
      if (p.type === "text") lines.push(`${m.role === "user" ? "学生" : "夕星"} · ${p.text}`);
      if (p.type === "figure") lines.push(`图 · ${p.caption}`);
      if (p.type === "tool_call") {
        lines.push(`- ${m.seq} · ${p.name} · ${p.summary}`);
        if (p.name === "log_paper") lines.push(JSON.stringify(p.input));
        const error = r.stats.toolErrors?.find((e) => e.seq === m.seq && e.id === p.id);
        if (error) lines.push(`拒绝 · ${error.error}`);
        const notice = r.notices.find((n) => n.id === p.id && n.seq === m.seq + 1);
        if (notice) lines.push(`流程提示 · ${notice.reason}`);
      }
      if (p.type === "answer")
        lines.push(`学生操作 · ${r.actions.find((a) => a.widget === p.widgetId)?.label ?? p.text}`);
      if (p.type === "command" && p.name === "arrangement") lines.push(p.text);
    }
    for (const q of r.questions.filter((q) => q.messageId === m.id)) {
      lines.push(
        `**第 ${r.questions.indexOf(q) + 1} 题** · ${q.payload.phase} · ${q.payload.unitId || "—"} · ${kinds[category(q)]} · ${q.payload.source} · ${q.questionId} · ${q.seconds ?? "—"} 秒 · ${q.state?.result ?? "未判"}`,
        ...(q.points.length
          ? [`考点 · ${q.points.map((p) => p.split("#").at(-1)).join("、")}`]
          : []),
        ...(q.payload.adaptation ? [`改编依据 · ${q.payload.adaptation.change}`] : []),
        q.payload.stem,
        ...(q.payload.options ?? []).map((o) => `${o.key} ${o.text}`),
      );
    }
  }
  lines.push(
    "## 安排变更",
    ...r.snapshots.map(
      (s) =>
        `- 第 ${s.version} 版 · ${s.depth} · 已用 ${s.seconds} 秒 · 预计本次 ${displayStudyMinutes(s.estimate)} 分钟 · 当前 ${s.active || "—"} · 已结束 ${s.done.join("、") || "—"} · 以后 ${s.later.join("、") || "—"}`,
    ),
    "## 学生操作",
    ...r.actions.map((a) => `- 第 ${a.turn} 回合 · ${a.label}`),
    "## 程序收尾数据",
    "```json",
    JSON.stringify(r.closing?.stats ?? null, null, 2),
    "```",
    markdown(r.stats),
  );
  return lines.join("\n\n");
}
