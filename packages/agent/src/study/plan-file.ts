/** 周计划只改命中的行。行号从 0 开始，和今日页的 raw、line 一致。 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { localDay } from "@vesper/core";
import {
  atomicNoteWrite,
  type NoteFile,
  NoteFileError,
  readNoteFile,
  vaultFile,
  vaultRelative,
} from "../note-files.ts";

export interface WeekTask {
  line: number;
  raw: string;
  text: string;
  done: boolean;
  date: string | null;
  daily: boolean;
  group: string;
  subject: string;
}
const labels = { done: "✅ 本周完成", stuck: "⚠️ 卡住 / 待改进", next: "📌 下周调整" };
type Field = keyof typeof labels;
const fields = Object.keys(labels) as Field[];
export interface WeekPlan {
  path: string;
  title: string;
  start: string;
  end: string;
  groups: { name: string; subject: string }[];
  tasks: WeekTask[];
  rest: { date: string; subject: string }[];
  reflection: Record<Field, string> | null;
  /** 还要保护没有 line/raw 的新增、复盘，以及依赖安排表的修改。 */
  version: string;
}
export type PlanEdit =
  | {
      op: "update";
      line: number;
      raw: string;
      text?: string;
      date?: string | null;
      subject?: string;
      done?: boolean;
    }
  | { op: "add"; text: string; date: string | null; subject: string; daily?: boolean }
  | { op: "remove"; line: number; raw: string }
  | { op: "reflect"; field: Field; text: string };

const subjects = ["数学", "408", "英语", "政治", "其他"];
const subjectOf = (name: string) =>
  /数学|高数|线代|概率/.test(name)
    ? "数学"
    : /408|C\s*语言|数据结构|计组|操作系统|计网/i.test(name)
      ? "408"
      : /英语/.test(name)
        ? "英语"
        : /政治/.test(name)
          ? "政治"
          : "其他";
const changed = () => new NoteFileError(409, "周计划文件改过了，请刷新后再试");
const pad = (n: number) => String(n).padStart(2, "0");
export function isPlanDate(s: unknown): s is string {
  return (
    typeof s === "string" &&
    /^\d{4}-\d\d-\d\d$/.test(s) &&
    Number.isFinite(Date.parse(s)) &&
    new Date(s).toISOString().slice(0, 10) === s
  );
}
const plus = (date: string, n: number) =>
  new Date(Date.parse(date) + n * 86400000).toISOString().slice(0, 10);
const md = (date: string) => `${Number(date.slice(5, 7))}/${Number(date.slice(8))}`;
function dateNear(ym: string, month: string, day: string) {
  const delta = Number(month) - Number(ym.slice(5, 7));
  const year = Number(ym.slice(0, 4)) + (delta > 6 ? -1 : delta < -6 ? 1 : 0);
  return `${year}-${pad(Number(month))}-${pad(Number(day))}`;
}
const pathPattern = /^计划\/(\d{4}-(?:0[1-9]|1[0-2]))\/[^/\\]*周计划\.md$/i;
function currentFile(root: string, path: string) {
  if (!pathPattern.test(vaultRelative(path)) || path.includes("\\"))
    throw new Error("不是周计划文件");
  const current = readNoteFile(root, path);
  if (!current) throw changed();
  return current;
}

// 保留各行自己的终止符，不能用全文件统一的换行符重新拼接。
interface Line {
  raw: string;
  eol: string;
}
function split(text: string): Line[] {
  return text.split(/(?<=\n)/).map((s) => {
    const eol = s.endsWith("\r\n") ? "\r\n" : s.endsWith("\n") ? "\n" : "";
    return { raw: s.slice(0, s.length - eol.length), eol };
  });
}
function markdown(lines: Line[]) {
  let fence = "";
  let front = false;
  return lines.map(({ raw }, i) => {
    const s = i ? raw : raw.replace(/^\uFEFF/, "");
    if (i === 0 && s.trimEnd() === "---") front = true;
    if (front) {
      if (i && /^(---|\.\.\.)\s*$/.test(s)) front = false;
      return "";
    }
    if (fence) {
      if (s.trim().startsWith(fence) && [...s.trim()].every((c) => c === fence[0])) fence = "";
      return "";
    }
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(s);
    if (open) {
      fence = open[1] as string;
      return "";
    }
    return s;
  });
}
interface Group {
  name: string;
  subject: string;
  insert: number;
  implicitDate: string | null;
}
interface Slot {
  line: number;
  end: number;
  prefix: string;
  heading: boolean;
}
interface Row {
  line: number;
  date: string;
  cells: string[];
  columns: string[];
}
const suffix = /\s*✅\s*\d{4}-\d{2}-\d{2}\s*$/;
const prefix = /^(\d{1,2})\/(\d{1,2})\s+/;
const dailyText = (text: string) => /每日|每天/.test(text);
const short = (s: string) =>
  s
    .replace(/每日|每天/g, "")
    .replace(/（[^）]*）|\([^)]*\)/g, "")
    .trim();
const tableText = (s: string) => s.replaceAll("|", "｜");
function parse(path: string, text: string) {
  const lines = split(text);
  const body = markdown(lines);
  const title =
    body
      .find((s) => s.startsWith("# "))
      ?.slice(2)
      .trim() ?? "";
  const m = /(\d{1,2})\/(\d{1,2})(?:\s*[–\-~—～]\s*(\d{1,2})\/(\d{1,2}))?/.exec(title);
  if (!m) return null;
  const ym = path.split("/")[1] as string;
  const start = dateNear(ym, m[1] as string, m[2] as string);
  const end = m[3] ? dateNear(ym, m[3], m[4] as string) : start;
  if (!isPlanDate(start) || !isPlanDate(end) || end < start) return null;
  const week: WeekPlan = {
    path,
    title,
    start,
    end,
    groups: [],
    tasks: [],
    rest: [],
    reflection: null,
    version: createHash("sha256").update(text).digest("hex"),
  };
  const groups: Group[] = [];
  const datedSection = new Set<number>();
  const rows: Row[] = [];
  const slots = new Map<Field, Slot>();
  let section = "";
  let implicitDate: string | null = null;
  let group: Group | undefined;
  let taskEnd = -1;
  let reflectionEnd = -1;
  let columns: string[] | undefined;
  for (const [i, s] of body.entries()) {
    if (/^#{1,2}\s/.test(s)) {
      section = s.startsWith("## ") ? s : "";
      const d = /今日任务[^\d]*(\d{1,2})\/(\d{1,2})/.exec(section);
      implicitDate = d ? dateNear(ym, d[1] as string, d[2] as string) : null;
      if (/本周任务/.test(section)) taskEnd = i + 1;
      if (/反思|复盘|回顾/.test(section)) {
        reflectionEnd = i + 1;
        week.reflection ??= { done: "", stuck: "", next: "" };
      }
      columns = undefined;
      group = undefined;
      continue;
    }
    if (/本周任务|今日任务/.test(section)) {
      if (!implicitDate) taskEnd = i + 1;
      if (s.startsWith("### ")) {
        const name = s.slice(4).trim();
        group = { name, subject: subjectOf(name), insert: i + 1, implicitDate };
        groups.push(group);
        week.groups.push({ name, subject: group.subject });
      }
      const task = /^- \[([ xX])\] (.*)$/.exec(s);
      if (!task) continue;
      const rest = (task[2] as string).replace(suffix, "");
      const dm = prefix.exec(rest);
      const date = dm ? dateNear(ym, dm[1] as string, dm[2] as string) : implicitDate;
      const text = rest.replace(prefix, "");
      week.tasks.push({
        line: i,
        raw: s,
        text,
        done: task[1] !== " ",
        date,
        daily: !date && dailyText(text),
        group: group?.name ?? "",
        subject: group?.subject ?? "其他",
      });
      if (implicitDate) datedSection.add(i);
      if (group) group.insert = i + 1;
    } else if (/每日安排/.test(section) && /^\s*\|/.test(s)) {
      // 双链、行内代码和转义的竖线都属于单元格。
      const cells = [""];
      for (const [part] of s.matchAll(/\[\[[^\]]*\]\]|`[^`]*`|\\.|[^|\\[`]+|./g)) {
        if (part === "|") cells.push("");
        else cells[cells.length - 1] += part;
      }
      if (cells[1]?.includes("日期")) {
        columns = cells.map((c) =>
          /其他/.test(c) ? "其他" : subjectOf(c) === "其他" ? "" : subjectOf(c),
        );
        continue;
      }
      const dm = /(\d{1,2})\/(\d{1,2})/.exec(cells[1] ?? "");
      if (!dm || !columns) continue;
      const date = dateNear(ym, dm[1] as string, dm[2] as string);
      rows.push({ line: i, date, cells, columns });
      cells.forEach((c, k) => {
        const subject = columns?.[k];
        if (subject && (/休息/.test(c) || /^[\s*—–-]*$/.test(c))) week.rest.push({ date, subject });
      });
    } else if (/反思|复盘|回顾/.test(section) && week.reflection) {
      reflectionEnd = i + 1;
      const match =
        /^(###\s+|-\s+)(✅\s*本周完成|⚠️?\s*卡住\s*\/\s*待改进|📌\s*下周调整)\s*([：:]?)(.*)$/.exec(
          s,
        );
      if (!match) continue;
      const heading = s.startsWith("###");
      if (!heading && !match[3]) continue;
      const field: Field = match[2]?.startsWith("✅")
        ? "done"
        : match[2]?.startsWith("📌")
          ? "next"
          : "stuck";
      let j = i + 1;
      if (heading) while (j < lines.length && !lines[j]?.raw.trim()) j++;
      const parts = match[4]?.trim() ? [match[4].trim()] : [];
      const first = j;
      while (j < body.length) {
        const item = (heading ? /^ {0,2}[-*] (.*)$/ : /^ {2}[-*] (.*)$/).exec(body[j] ?? "");
        if (!item || /^- (✅ 本周完成|⚠️? 卡住|📌 下周调整)/.test(body[j] ?? "")) break;
        parts.push(item[1] ?? "");
        j++;
      }
      slots.set(field, {
        // 旧格式只替换列表。小标题与它下面的空行不是用户编辑的内容。
        line: heading ? first : i,
        end: j,
        prefix: heading ? s : s.slice(0, s.length - (match[4]?.length ?? 0)),
        heading,
      });
      week.reflection[field] = parts.join("\n");
    }
  }
  return { lines, week, groups, rows, slots, taskEnd, reflectionEnd, datedSection };
}
type Document = NonNullable<ReturnType<typeof parse>>;
function requirePlan(path: string, text: string) {
  const doc = parse(path, text);
  if (!doc) throw new Error("周计划标题里找不到日期");
  return doc;
}

function paths(root: string) {
  const dir = join(root, "计划");
  // 即使计划目录还不存在，也先检查其父路径和符号链接。
  vaultFile(root, "计划/check.md");
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((month) => {
    if (!month.isDirectory() || !/^\d{4}-\d\d$/.test(month.name)) return [];
    return readdirSync(join(dir, month.name), { withFileTypes: true }).flatMap((f) => {
      const path = `计划/${month.name}/${f.name}`;
      return f.isFile() && !f.name.startsWith(".") && pathPattern.test(path) ? [path] : [];
    });
  });
}
export function listWeeks(root: string, from: string, to: string): WeekPlan[] {
  if (!isPlanDate(from) || !isPlanDate(to) || from > to) throw new Error("日期范围不对");
  const base = realpathSync(root);
  // 标题可能跨月，截断周补齐的文件也按周一归档。
  const lower = from.slice(0, 7);
  const upper = to.slice(0, 7);
  return paths(base)
    .flatMap((path) => {
      const ym = path.split("/")[1] as string;
      if (ym < lower && plus(from, -7).slice(0, 7) > ym) return [];
      if (ym > upper && plus(to, 7).slice(0, 7) < ym) return [];
      const doc = parse(path, currentFile(base, path).text);
      return doc && doc.week.start <= to && doc.week.end >= from ? [doc.week] : [];
    })
    .sort((a, b) => a.start.localeCompare(b.start));
}

type Patch = { line: number; count: number; values: string[] };
function apply(lines: Line[], patches: Patch[]) {
  const eol = lines.find((l) => l.eol)?.eol || "\n";
  const final = lines.at(-1)?.eol ?? "";
  // 同一点先替换，再插入；相邻任务删除或移科都不会使较小行号失效。
  for (const { line, count, values } of patches.sort(
    (a, b) => b.line - a.line || b.count - a.count,
  )) {
    const items = values.map((raw, i) => ({
      raw,
      eol: (i < count && lines[line + i]?.eol) || eol,
    }));
    lines.splice(line, count, ...items);
  }
  return lines
    .map(
      ({ raw, eol: ending }, i) =>
        raw + (i === lines.length - 1 ? final && (ending || final) : ending || eol),
    )
    .join("");
}
function reflect(doc: Document, changes: Map<Field, string>, patches: Patch[]) {
  if (!changes.size) return;
  const extra: string[] = [];
  if (doc.reflectionEnd < 0) extra.push("", "## 🔁 每周反思（周日晚填写）", "");
  for (const field of fields) {
    const slot = doc.slots.get(field);
    const text = changes.get(field);
    if (text === undefined && (slot || doc.reflectionEnd >= 0)) continue;
    const parts = text ? text.split(/\r\n?|\n/) : [];
    const heading = slot?.heading;
    const first = slot?.prefix ?? `- ${labels[field]}：`;
    const values = heading
      ? parts.map((s) => `- ${s}`)
      : parts.length === 1
        ? [first + parts[0]]
        : [first, ...parts.map((s) => `  - ${s}`)];
    if (slot) patches.push({ line: slot.line, count: slot.end - slot.line, values });
    else extra.push(...values);
  }
  if (extra.length)
    patches.push({
      line: doc.reflectionEnd < 0 ? doc.lines.length : doc.reflectionEnd,
      count: 0,
      values: extra,
    });
}

function cell(tasks: WeekTask[], date: string, subject: string) {
  const list = tasks.filter((t) => t.subject === subject);
  return tableText(
    [
      ...list.filter((t) => t.daily).map((t) => short(t.text)),
      ...list.filter((t) => t.date === date).map((t) => t.text),
    ]
      .filter(Boolean)
      .join(" ＋ ") || "—",
  );
}
function arrange(doc: Document, affected: Set<string>) {
  for (const { line, cells, columns, date } of doc.rows) {
    let touched = false;
    columns.forEach((subject, k) => {
      const old = cells[k];
      if (!subject || old === undefined || (k === cells.length - 1 && !old.trim())) return;
      if (!affected.has(`${date}|${subject}`) && !affected.has(`*|${subject}`)) return;
      const value = cell(doc.week.tasks, date, subject);
      cells[k] = old.trim()
        ? old.replace(/^(\s*)[\s\S]*?(\s*)$/, (_, left, right) => left + value + right)
        : ` ${value} `;
      touched = true;
    });
    const row = doc.lines[line];
    if (row && touched) row.raw = cells.join("|");
  }
  return apply(doc.lines, []);
}
function cleanText(text: string) {
  if (typeof text !== "string" || !text.trim()) throw new Error("任务文字不能为空");
  return text.replace(/\r\n?|[\n\u2028\u2029]/g, " ").trim();
}
function transform(doc: Document, edits: PlanEdit[], now: Date) {
  if (!Array.isArray(edits) || !edits.length) throw new Error("缺少修改内容");
  const tasks = new Map(doc.week.tasks.map((t) => [t.line, t]));
  const seen = new Set<number>();
  const changes = new Map<Field, string>();
  for (const e of edits) {
    if (e.op === "update" || e.op === "remove") {
      const t = tasks.get(e.line);
      if (!t || t.raw !== e.raw || seen.has(e.line)) throw changed();
      seen.add(e.line);
      if (e.op === "update" && e.done !== undefined && (typeof e.done !== "boolean" || t.daily))
        throw new Error("每日任务按天勾选");
    } else if (e.op === "reflect") {
      if (!fields.includes(e.field) || typeof e.text !== "string" || changes.has(e.field))
        throw new Error("复盘内容不对");
      changes.set(e.field, e.text);
    } else if (e.op !== "add") throw new Error("不支持这项修改");
    if (e.op === "add" || e.op === "update") {
      if ((e.op === "add" || e.subject !== undefined) && !subjects.includes(e.subject ?? ""))
        throw new Error("科目不对");
      if (
        (e.op === "add" || e.date !== undefined) &&
        e.date !== null &&
        (!isPlanDate(e.date) || e.date < doc.week.start || e.date > doc.week.end)
      )
        throw new Error("日期不在这份周计划里");
      if (
        e.op === "add" &&
        e.daily !== undefined &&
        (typeof e.daily !== "boolean" || (e.daily && e.date))
      )
        throw new Error("每日任务不能指定日期");
    }
  }
  // 写入前再用同一解析器读一遍结果，防止新增内容落进未闭合的代码块等异常结构。
  const expected = doc.week.tasks.filter((t) => !seen.has(t.line)).map((t) => t.raw);
  const patches: Patch[] = [];
  const inserts = new Map<number, string[]>();
  const newGroups = new Map<string, string[]>();
  const affected = new Set<string>();
  const affect = (date: string | null, subject: string, daily: boolean) => {
    if (daily || date) affected.add(`${daily ? "*" : date}|${subject}`);
  };
  for (const e of edits) {
    if (e.op === "reflect") continue;
    const old = e.op === "add" ? undefined : tasks.get(e.line);
    if (e.op === "remove") {
      if (old) affect(old.date, old.subject, old.daily);
      patches.push({ line: e.line, count: 1, values: [] });
      continue;
    }
    const subject = e.subject ?? old?.subject ?? "其他";
    const date = e.date === undefined ? (old?.date ?? null) : e.date;
    let text =
      e.op === "update" && e.text === undefined ? (old?.text ?? "") : cleanText(e.text as string);
    if (e.op === "add" && e.daily && !dailyText(text)) text = `每日 ${text}`;
    if ((!date && prefix.test(text)) || suffix.test(text))
      throw new Error("任务文字和日期标记冲突");
    const daily = !date && dailyText(text);
    const done = e.op === "update" ? e.done : undefined;
    if (daily && done !== undefined) throw new Error("每日任务按天勾选");
    const moved =
      !old || old.subject !== subject || (date === null && doc.datedSection.has(old.line));
    const oldPrefix = old?.raw.slice(6).match(prefix)?.[0];
    const stamp =
      done === true
        ? ` ✅ ${localDay(now)}`
        : done === false
          ? ""
          : (old?.raw.match(suffix)?.[0] ?? "");
    const mark = done === undefined ? (old?.raw[3] ?? " ") : done ? "x" : " ";
    const when = date
      ? old && old.date === date && !moved
        ? (oldPrefix ?? "")
        : `${md(date)} `
      : "";
    const raw = `- [${mark}] ${when}${text}${stamp}`;
    expected.push(raw);
    if (!old || old.date !== date || old.subject !== subject || old.text !== text) {
      if (old) affect(old.date, old.subject, old.daily);
      affect(date, subject, daily);
    }
    if (old) patches.push({ line: old.line, count: 1, values: moved ? [] : [raw] });
    if (!moved) continue;
    const target = doc.groups.find((g) => g.subject === subject && (!g.implicitDate || date));
    if (target) inserts.set(target.insert, [...(inserts.get(target.insert) ?? []), raw]);
    else newGroups.set(subject, [...(newGroups.get(subject) ?? []), raw]);
  }
  if (newGroups.size) {
    let at = doc.taskEnd;
    const extra: string[] = [];
    if (at < 0) {
      const first = markdown(doc.lines).findIndex((s) =>
        /^## .*?(每日安排|反思|复盘|回顾)/.test(s),
      );
      at = first < 0 ? doc.lines.length : first;
      extra.push("", "## 📋 本周任务");
    }
    for (const [subject, items] of newGroups) extra.push("", `### ${subject}`, ...items);
    if (at < doc.lines.length) extra.push("");
    inserts.set(at, [...(inserts.get(at) ?? []), ...extra]);
  }
  reflect(doc, changes, patches);
  for (const [line, values] of inserts) patches.push({ line, count: 0, values });
  const next = apply(doc.lines, patches);
  const parsed = requirePlan(doc.week.path, next);
  const actual = parsed.week.tasks.map((t) => t.raw).sort();
  if (actual.length !== expected.length || expected.sort().some((raw, i) => actual[i] !== raw))
    throw new Error("周计划格式异常，无法写入任务");
  for (const [field, text] of changes) {
    if (parsed.week.reflection?.[field]?.trim() !== text.replace(/\r\n?/g, "\n").trim())
      throw new Error("周计划格式异常，无法写入复盘");
  }
  return affected.size ? arrange(parsed, affected) : next;
}

/** 跨文件调整先在内存里完成所有变换，包含刚补出的半周。 */
export type PlanBatch = Map<string, { original: NoteFile | null; after: string }>;
type BeforeWrite = (original: string) => void;
export function editWeek(
  root: string,
  path: string,
  edits: PlanEdit[],
  now = new Date(),
  beforeWrite?: BeforeWrite,
  version?: string,
  batch?: PlanBatch,
) {
  const base = realpathSync(root);
  const pending = batch?.get(path);
  const original = pending ? pending.original : currentFile(base, path);
  const before = pending?.after ?? original?.text;
  if (before === undefined) throw changed();
  if (version !== undefined && version !== createHash("sha256").update(before).digest("hex"))
    throw changed();
  const after = transform(requirePlan(path, before), edits, now);
  const { week } = requirePlan(path, after);
  if (batch) batch.set(path, { original, after });
  else if (before !== after) {
    beforeWrite?.(before);
    atomicNoteWrite(base, path, after, original);
  }
  return { before, after, week };
}
export function restoreWeek(
  root: string,
  path: string,
  expected: string,
  content: string,
  beforeWrite?: BeforeWrite,
  batch?: PlanBatch,
): WeekPlan {
  const base = realpathSync(root);
  const current = currentFile(base, path);
  if (current.text !== expected) throw changed();
  const { week } = requirePlan(path, content);
  if (batch) batch.set(path, { original: current, after: content });
  else {
    beforeWrite?.(current.text);
    atomicNoteWrite(base, path, content, current);
  }
  return week;
}

export function createWeek(root: string, start: string, batch?: PlanBatch): WeekPlan {
  if (!isPlanDate(start) || new Date(start).getUTCDay() !== 1) throw new Error("请选择周一");
  const base = realpathSync(root);
  let end = plus(start, 6);
  const weeks = listWeeks(base, "1000-01-01", "9999-12-31");
  let first = start;
  for (const w of weeks) {
    if (w.end < first || w.start > end) continue;
    if (w.start > first) {
      end = plus(w.start, -1);
      break;
    }
    if (w.end >= end) throw new Error("这一周已有计划");
    first = plus(w.end, 1);
  }
  const template = weeks.findLast((w) => w.end < first) ?? weeks[0];
  const ym = start.slice(0, 7);
  const files = paths(base).filter((p) => p.startsWith(`计划/${ym}/`));
  const n =
    1 + Math.max(files.length, ...files.map((p) => Number(/第\s*(\d+)\s*周/.exec(p)?.[1] ?? 0)));
  const path = `计划/${ym}/${ym}-第${n}周-周计划.md`;
  const range = first === end ? md(first) : `${md(first)}–${md(end)}`;
  const lines = [
    "---",
    "tags:",
    "  - 考研",
    "---",
    "",
    `# 📅 ${ym} 第 ${n} 周（${range}）`,
    "",
    "## 📋 本周任务",
  ];
  const groups = template?.groups.length
    ? template.groups
    : subjects.slice(0, 3).map((name) => ({ name, subject: name }));
  const daily = template?.tasks.filter((t) => t.daily) ?? [];
  const copied = new Set<number>();
  for (const group of groups) {
    lines.push("", `### ${group.name}`);
    for (const t of daily)
      if (t.group === group.name && !copied.has(t.line)) {
        lines.push(`- [ ] ${t.text}`);
        copied.add(t.line);
      }
  }
  lines.push(
    "",
    "## 📅 每日安排",
    "",
    "| 日期 | 数学 | 408 | 英语 |",
    "| :--- | :--- | :--- | :--- |",
  );
  for (let d = first; d <= end; d = plus(d, 1)) {
    const day = "日一二三四五六"[new Date(d).getUTCDay()];
    lines.push(
      `| 周${day} ${md(d)} | ${subjects
        .slice(0, 3)
        .map((s) => cell(daily, d, s))
        .join(" | ")} |`,
    );
  }
  lines.push("", "## 🔁 每周反思（周日晚填写）", "", ...fields.map((f) => `- ${labels[f]}：`), "");
  const content = lines.join("\n");
  const { week } = requirePlan(path, content);
  if (batch) batch.set(path, { original: null, after: content });
  else atomicNoteWrite(base, path, content, null);
  return week;
}
