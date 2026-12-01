/**
 * 今日页（移植自插件 stats.cjs 的 todaySummary 和 vault.cjs 的 dayPlan / toggleTask）：
 * 倒计时和备考阶段、当天任务（读笔记库「计划/」里覆盖今天的周计划）、到期错题、墨墨进度、拾星、继续上次、建议先学。
 */
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { createScoreEngine, guessPoints, localDay, SYLLABUS_LEAVES } from "@vesper/core";
import { resolveLocalChild } from "@vesper/core/platform-paths";
import { loadScoreInputs } from "@vesper/db";

/* ───────── 备考阶段 ───────── */

/** 考研初试在 12 月：阶段按考试那年排（和插件里的一样） */
export function stagesFor(examDate: string) {
  const y = Number(examDate.slice(0, 4)) || new Date().getFullYear();
  return [
    { name: "基础奠基", from: `${y - 1}-09-01`, to: `${y - 1}-12-31` },
    { name: "基础精讲", from: `${y}-01-01`, to: `${y}-06-30` },
    { name: "强化提升", from: `${y}-07-01`, to: `${y}-09-30` },
    { name: "冲刺实战", from: `${y}-10-01`, to: `${y}-11-30` },
    { name: "终极冲刺", from: `${y}-12-01`, to: examDate },
  ];
}

/* ───────── 周计划 ───────── */

export interface PlanTask {
  /** 周计划文件里的行号（dated / matched / next 才有，勾选时改文件） */
  line?: number;
  raw?: string;
  text: string;
  done: boolean;
  /** dated：写了日期的；matched：和每日安排表对上的；next：没有安排表时的下一项；daily：每天都做的（勾选只记在库里） */
  kind: "dated" | "matched" | "next" | "daily";
  key?: string;
  mmdd?: string;
  subject?: string;
  /** 「做题」：按文字猜到的考点或章 */
  practice?: { subject: string; point?: { id: string; name: string }; types?: string[] } | null;
}
export interface DayPlan {
  found: boolean;
  path?: string;
  title?: string;
  weekday?: string;
  inTable?: boolean;
  subjects?: {
    subject: string;
    group: string;
    rest: boolean;
    arrange: string | null;
    tasks: PlanTask[];
  }[];
  overdue?: PlanTask[];
}

const pad = (n: number) => String(n).padStart(2, "0");

function weekFile(root: string, date: Date) {
  const cands: string[] = [];
  for (const off of [-1, 0, 1]) {
    const d = new Date(date.getFullYear(), date.getMonth() + off, 1);
    const dir = join(root, "计划", `${d.getFullYear()}-${pad(d.getMonth() + 1)}`);
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir)) if (/周计划\.md$/i.test(f)) cands.push(join(dir, f));
  }
  const t = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  for (const file of cands) {
    const head =
      readFileSync(file, "utf8")
        .replace(/^\uFEFF/, "")
        .split(/\r?\n/)
        .find((l) => l.startsWith("# ")) ?? "";
    const ym = basename(dirname(file)).split("-").map(Number) as [number, number];
    // 「11/23–11/29」或只有一天「11/30」
    const m =
      /(\d{1,2})\/(\d{1,2})\s*[–\-~—]\s*(\d{1,2})\/(\d{1,2})/.exec(head) ??
      /(\d{1,2})\/(\d{1,2})()()/.exec(head);
    if (!m) continue;
    const [m1, d1] = [Number(m[1]), Number(m[2])];
    const [m2, d2] = m[3] ? [Number(m[3]), Number(m[4])] : [m1, d1];
    let sy = ym[0];
    let ey = ym[0];
    if (m1 === 12 && ym[1] === 1) sy -= 1;
    if (m2 === 1 && ym[1] === 12) ey += 1;
    const start = new Date(sy, m1 - 1, d1).getTime();
    const end = new Date(ey, m2 - 1, d2).getTime();
    if (t >= start && t <= end) return { file, title: head.replace(/^#\s*/, "") };
  }
  return null;
}

const subjectOf = (s: string) =>
  /数学|高数|线代|概率/.test(s)
    ? "数学"
    : /408|C\s*语言|数据结构|计组|操作系统|计网/i.test(s)
      ? "408"
      : /英语/.test(s)
        ? "英语"
        : /政治/.test(s)
          ? "政治"
          : "";
const norm = (s: string) => s.replace(/\*\*|[\s:：，,·]/g, "");
const isRest = (s: string) => !norm(s) || /^[—\-–]+$/.test(norm(s)) || /休息/.test(s);
function lcs(a: string, b: string) {
  let best = 0;
  const prev = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    let diag = 0;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j] as number;
      prev[j] = a[i - 1] === b[j - 1] ? diag + 1 : 0;
      if ((prev[j] as number) > best) best = prev[j] as number;
      diag = tmp;
    }
  }
  return best;
}

/** 做题入口：任务文字里提到的考点或章 */
export function practiceOf(
  subject: string,
  text: string,
): NonNullable<PlanTask["practice"]> | null {
  if (subject === "英语") {
    const types = ["完形", "阅读", "新题型", "翻译", "作文"].filter((t) => text.includes(t));
    return types.length
      ? { subject, types: types.flatMap((t) => (t === "作文" ? ["小作文", "大作文"] : [t])) }
      : null;
  }
  if (subject !== "数学" && subject !== "408") return null;
  const leaf = SYLLABUS_LEAVES.find((l) => l.subject === subject && text.includes(l.name));
  if (leaf) return { subject, point: { id: leaf.id, name: leaf.name } };
  const p = guessPoints(subject, text)[0];
  if (p) {
    const l = SYLLABUS_LEAVES.find((x) => x.id === p.leaf);
    return { subject, point: { id: p.leaf, name: l?.name ?? p.name } };
  }
  // 提到章名：按整章出题（章 id 是考点 id 的前缀）
  for (const l of SYLLABUS_LEAVES) {
    if (l.subject !== subject) continue;
    const chapter = l.path.at(-1);
    if (chapter && chapter.length >= 3 && text.includes(chapter)) {
      const id = [l.subject, ...l.path].join("/");
      return { subject, point: { id, name: chapter } };
    }
  }
  return null;
}

export function dayPlan(root: string, date = new Date()): DayPlan {
  const wf = weekFile(root, date);
  if (!wf) return { found: false };
  const lines = readFileSync(wf.file, "utf8").split(/\r?\n/);
  const M = date.getMonth() + 1;
  const D = date.getDate();
  const dayRe = new RegExp(`(?<!\\d)${M}/${D}(?!\\d)`);
  const tAbs = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const dateOf = (m: number, d: number) => {
    let y = date.getFullYear();
    if (m - M > 6) y -= 1;
    else if (M - m > 6) y += 1;
    return new Date(y, m - 1, d).getTime();
  };
  interface Raw {
    line: number;
    raw: string;
    group: string;
    subject: string;
    done: boolean;
    text: string;
    date: number | null;
    mmdd: string;
  }
  const tasks: Raw[] = [];
  let section = "";
  let sectionDate: { date: number; mmdd: string } | null = null;
  let group = "";
  let header: string[] | null = null;
  let row: string[] | null = null;
  lines.forEach((line, i) => {
    if (/^##\s/.test(line)) {
      section = line;
      // 「## 今日任务（11/30 周一）」：这一节的任务都算那一天的
      const sd = /今日任务[^\d]*(\d{1,2})\/(\d{1,2})/.exec(line);
      sectionDate = sd
        ? { date: dateOf(Number(sd[1]), Number(sd[2])), mmdd: `${Number(sd[1])}/${Number(sd[2])}` }
        : null;
      return;
    }
    if (/本周任务|今日任务/.test(section)) {
      if (/^###\s/.test(line)) {
        group = line.replace(/^###\s*/, "");
        return;
      }
      const m = /^- \[( |x|X)\] (.*)$/.exec(line);
      if (!m) return;
      const text = (m[2] as string).replace(/\s*✅\s*\d{4}-\d{2}-\d{2}\s*$/, "");
      const dm = /^(\d{1,2})\/(\d{1,2})\s+/.exec(text);
      const sd = sectionDate as { date: number; mmdd: string } | null;
      tasks.push({
        line: i,
        raw: line,
        group,
        subject: subjectOf(group),
        done: m[1] !== " ",
        text: dm ? text.slice(dm[0].length) : text,
        date: dm ? dateOf(Number(dm[1]), Number(dm[2])) : (sd?.date ?? null),
        mmdd: dm ? `${Number(dm[1])}/${Number(dm[2])}` : (sd?.mmdd ?? ""),
      });
    } else if (/每日安排/.test(section) && line.trim().startsWith("|")) {
      const cells = line
        .trim()
        .replace(/^\||\|$/g, "")
        .split("|")
        .map((c) => c.trim());
      if (!header && cells.some((c) => /日期/.test(c))) header = cells;
      else if (header && !row && dayRe.test(cells[0] ?? "")) row = cells;
    }
  });

  const arrange: Record<string, string> = {};
  let weekday = "";
  const hdr = header as string[] | null;
  const rw = row as string[] | null;
  if (hdr && rw) {
    weekday = (/周[一二三四五六日天]/.exec(rw[0] ?? "") ?? [""])[0] as string;
    hdr.forEach((h, k) => {
      const s = subjectOf(h);
      if (k > 0 && s) arrange[s] = rw[k] ?? "";
    });
  }
  const order: string[] = [];
  type Bucket = NonNullable<DayPlan["subjects"]>[number];
  const bySubject = new Map<string, Bucket>();
  const bucket = (subject: string, g: string) => {
    const key = subject || g;
    let b = bySubject.get(key);
    if (!b) {
      b = {
        subject: subject || "其他",
        group: g,
        arrange: arrange[subject] ?? null,
        rest: false,
        tasks: [],
      };
      bySubject.set(key, b);
      order.push(key);
    }
    return b;
  };
  const task = (t: Raw, kind: PlanTask["kind"]): PlanTask => ({
    line: t.line,
    raw: t.raw,
    text: t.text,
    done: t.done,
    kind,
    ...(t.mmdd ? { mmdd: t.mmdd } : {}),
    subject: t.subject || "其他",
  });
  const overdue: PlanTask[] = [];
  for (const g of [...new Set(tasks.map((t) => t.group))]) {
    const list = tasks.filter((t) => t.group === g);
    const b = bucket(list[0]?.subject ?? "", g);
    if (b.arrange !== null && isRest(b.arrange)) {
      b.rest = true;
      continue;
    }
    for (const t of list) {
      if (t.date === null) continue;
      if (t.date === tAbs) b.tasks.push(task(t, "dated"));
      else if (t.date < tAbs && !t.done) overdue.push(task(t, "dated"));
    }
    for (const t of list)
      if (t.date === null && /每日|每天/.test(t.text))
        b.tasks.push({
          text: t.text,
          done: t.done,
          kind: "daily",
          key: `${b.subject}|${t.text}`,
          subject: b.subject,
        });
    const rest = list.filter((t) => t.date === null && !/每日|每天/.test(t.text));
    if (b.arrange) {
      const cell = norm(b.arrange);
      const scored = rest.map((t) => ({ t, s: lcs(cell, norm(t.text)) }));
      const top = Math.max(0, ...scored.map((x) => x.s));
      if (top >= 4) for (const x of scored) if (x.s === top) b.tasks.push(task(x.t, "matched"));
    } else if (!hdr) {
      const next = rest.find((t) => !t.done);
      if (next) b.tasks.push(task(next, "next"));
    }
    if (!b.tasks.length && b.arrange)
      b.tasks.push({
        kind: "daily",
        text: b.arrange.replace(/\*\*/g, ""),
        key: `${b.subject}|安排|${b.arrange}`,
        done: false,
        subject: b.subject,
      });
  }
  for (const [s, cell] of Object.entries(arrange)) {
    if (bySubject.has(s)) continue;
    const b = bucket(s, s);
    if (isRest(cell)) b.rest = true;
    else
      b.tasks.push({
        kind: "daily",
        text: cell.replace(/\*\*/g, ""),
        key: `${s}|安排|${cell}`,
        done: false,
        subject: s,
      });
  }
  // 每日型任务的 line / raw 去掉（JSON 里不留 undefined 键）
  const clean = (t: PlanTask): PlanTask => {
    const { line, raw, ...rest } = t;
    const practice = practiceOf(t.subject ?? "", t.text);
    return {
      ...rest,
      ...(line !== undefined ? { line } : {}),
      ...(raw !== undefined ? { raw } : {}),
      practice,
    };
  };
  return {
    found: true,
    path: relative(root, wf.file).split(sep).join("/"),
    title: wf.title,
    weekday,
    inTable: !!rw,
    subjects: order.map((k) => {
      const b = bySubject.get(k) as Bucket;
      return { ...b, tasks: b.tasks.map(clean) };
    }),
    overdue: overdue.map(clean),
  };
}

/** 勾选周计划里的任务：改文件那一行（加上 ✅ 日期），文件被改过就不动 */
export function toggleTask(
  root: string,
  relPath: string,
  line: number,
  raw: string,
  done: boolean,
  now = new Date(),
) {
  const abs = resolveLocalChild(root, relPath);
  if (!abs || !/\.md$/i.test(abs)) throw new Error("不在笔记库里");
  const src = readFileSync(abs, "utf8");
  const eol = src.includes("\r\n") ? "\r\n" : "\n";
  const lines = src.split(/\r?\n/);
  if (lines[line] !== raw) throw new Error("周计划文件改过了，刷新一下再勾");
  let next = raw.replace(/\s*✅\s*\d{4}-\d{2}-\d{2}\s*$/, "");
  next = done
    ? `${next.replace("- [ ] ", "- [x] ")} ✅ ${localDay(now)}`
    : next.replace(/- \[[xX]\] /, "- [ ] ");
  lines[line] = next;
  const tmp = `${abs}.${process.pid}.tmp`;
  writeFileSync(tmp, lines.join(eol));
  renameSync(tmp, abs);
  return { raw: next };
}

/** 每日型任务的勾选只记在库里（daily_done），不改周计划 */
export function toggleDaily(sqlite: DatabaseSync, key: string, done: boolean, now = new Date()) {
  const d = localDay(now);
  if (done)
    sqlite
      .prepare("INSERT OR REPLACE INTO daily_done (date, task_key, at) VALUES (?,?,?)")
      .run(d, key, now.getTime());
  else sqlite.prepare("DELETE FROM daily_done WHERE date = ? AND task_key = ?").run(d, key);
}

/* ───────── 今日汇总 ───────── */

export interface TodaySummary {
  date: string;
  examDate: string;
  daysLeft: number;
  stages: { name: string; from: string; to: string }[];
  /** 今天在整个备考期里的位置 0–1 */
  progress: number;
  plan: DayPlan;
  planError: string;
  mistakes: { due: number; total: number; overdueDays: number };
  momo: { finished: number; total: number; at: number; error: string } | null;
  vocab: { effective: number; target: number } | null;
  score: {
    total: number;
    max: number;
    projection: { value: number; low: number; high: number } | null;
    reviewCount: number;
  } | null;
  last: { id: string; title: string; phase: string | null; updatedAt: number } | null;
  /** 今天在会话里学了多少秒（计时器） */
  studySeconds: number;
  suggest: {
    id: string;
    name: string;
    subject: string;
    chapter: string;
    points: number;
    score: number;
    gain: number;
  }[];
}

const DAY = 86_400_000;

export function todaySummary(
  sqlite: DatabaseSync,
  o: { vaultPath: string | undefined; examDate: string | undefined; momo: unknown; now?: Date },
): TodaySummary {
  const now = o.now ?? new Date();
  const date = localDay(now);
  const examDate = o.examDate || `${now.getFullYear() + (now.getMonth() >= 11 ? 1 : 0)}-12-20`;
  const daysLeft = Math.ceil(
    (Date.parse(`${examDate}T00:00:00`) - Date.parse(`${date}T00:00:00`)) / DAY,
  );
  const stages = stagesFor(examDate);
  const t0 = Date.parse(`${stages[0]?.from}T00:00:00`);
  const t1 = Date.parse(`${examDate}T00:00:00`);
  const progress = Math.max(0, Math.min(1, (now.getTime() - t0) / (t1 - t0)));

  let plan: DayPlan = { found: false };
  let planError = "";
  if (o.vaultPath) {
    try {
      plan = dayPlan(o.vaultPath, now);
      const done = new Set(
        (
          sqlite.prepare("SELECT task_key FROM daily_done WHERE date = ?").all(date) as {
            task_key: string;
          }[]
        ).map((r) => r.task_key),
      );
      for (const s of plan.subjects ?? [])
        for (const t of s.tasks) if (t.kind === "daily" && t.key) t.done = done.has(t.key);
    } catch (err) {
      planError = (err as Error).message;
    }
  } else planError = "还没设笔记库";

  const ms = sqlite.prepare("SELECT due FROM mistakes WHERE archived = 0").all() as {
    due: number;
  }[];
  const due = ms.filter((m) => m.due <= now.getTime());
  const oldest = Math.min(...due.map((m) => m.due));
  const mistakes = {
    due: due.length,
    total: ms.length,
    overdueDays: due.length ? Math.floor((now.getTime() - oldest) / DAY) : 0,
  };

  const mm = o.momo as
    | { at?: number; progress?: { finished?: number; total?: number }; error?: string }
    | undefined;
  const momo =
    mm?.progress && localDay(new Date(mm.at ?? 0)) === date
      ? {
          finished: mm.progress.finished ?? 0,
          total: mm.progress.total ?? 0,
          at: mm.at ?? 0,
          error: mm.error ?? "",
        }
      : mm?.at
        ? { finished: 0, total: 0, at: mm.at, error: mm.error ?? "" }
        : null;

  let score: TodaySummary["score"] = null;
  let vocab: TodaySummary["vocab"] = null;
  let suggest: TodaySummary["suggest"] = [];
  try {
    const inputs = loadScoreInputs(sqlite);
    const engine = createScoreEngine(inputs, { now: () => now.getTime() });
    const ov = engine.overview();
    score = {
      total: ov.total,
      max: ov.max,
      projection: ov.projection
        ? { value: ov.projection.value, low: ov.projection.low, high: ov.projection.high }
        : null,
      reviewCount: ov.reviewCount,
    };
    // 不用墨墨时拾星不计词汇分，今日也不显示有效词汇
    if (ov.vocab && inputs.settings.vocab !== false)
      vocab = { effective: ov.vocab.effective, target: ov.vocab.target };
    for (const s of ov.subjects)
      for (const m of s.modules)
        for (const c of m.chapters)
          for (const l of c.leaves) {
            if (l.band || l.vocab || !(l.points > 0)) continue;
            suggest.push({
              id: l.id,
              name: l.name,
              subject: s.key,
              chapter: c.name,
              points: l.points,
              score: l.score,
              gain: Math.round((l.points - l.score) * 10) / 10,
            });
          }
    // 按还能拿的分排，每科最多两个，免得一科占满
    const per = new Map<string, number>();
    suggest = suggest
      .sort((a, b) => b.gain - a.gain)
      .filter((x) => {
        const n = per.get(x.subject) ?? 0;
        per.set(x.subject, n + 1);
        return n < 2;
      })
      .slice(0, 6);
  } catch {
    score = null;
  }

  const ls = sqlite
    .prepare(
      `SELECT id, title, phase, updated_at FROM sessions WHERE parent_id IS NULL AND archived_from IS NULL
        ORDER BY updated_at DESC LIMIT 1`,
    )
    .get() as
    | { id: string; title: string | null; phase: string | null; updated_at: number }
    | undefined;
  return {
    date,
    examDate,
    daysLeft,
    stages,
    progress,
    plan,
    planError,
    mistakes,
    momo,
    vocab,
    score,
    last: ls
      ? {
          id: ls.id,
          title: ls.title ?? "未命名会话",
          phase: ls.phase,
          updatedAt: Number(ls.updated_at),
        }
      : null,
    studySeconds: Number(
      sqlite
        .prepare("SELECT coalesce(sum(seconds), 0) AS s FROM study_time WHERE started_at >= ?")
        .get(new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime())?.s,
    ),
    suggest,
  };
}
