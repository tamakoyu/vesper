import type { DatabaseSync } from "node:sqlite";
import { POINTS, type SettlementItem, SYLLABUS_LEAVES } from "@vesper/core";
import { readQuestionKnowledge } from "@vesper/db";
import { dayOffset, midnight } from "./study-days.ts";
import { dayPlan } from "./today.ts";

export const leafId = (id: string) => id.split("#")[0] ?? id;
export const pointName = (id: string) => id.split("/").at(-1) ?? id;
const chapters = new Map<string, string[]>();
const terms = new Map<string, { text: string; id: string; rank: number }[]>();
function term(text: string, id: string, rank: number) {
  const key = text.charAt(0);
  const entries = terms.get(key) ?? [];
  if (!entries.some((e) => e.id === id && e.text === text)) entries.push({ text, id, rank });
  terms.set(key, entries);
}
for (const l of SYLLABUS_LEAVES) {
  const chapter = [l.subject, ...l.path].join("/");
  chapters.set(chapter, [...(chapters.get(chapter) ?? []), l.id]);
  term(pointName(chapter), chapter, 0);
  term(l.name, l.id, 1);
  for (const kw of l.kw) if (kw.length >= 2) term(kw, l.id, 3);
}
for (const p of POINTS)
  for (const name of [p.name, ...p.aliases]) if (name.length >= 2) term(name, p.leaf, 2);
term("循环队列的判空和判满", "408/数据结构/栈、队列和数组/队列", 1);
// 课表里的节名和考纲叫法不一样，不另外写会落到整章上
term("矩阵的概念及其运算", "数学/线性代数/矩阵/矩阵运算", 1);
term("矩阵的概念与运算", "数学/线性代数/矩阵/矩阵运算", 1);
term("矩阵的初等变换", "数学/线性代数/矩阵/初等变换与初等矩阵", 1);
term("绪论", "408/数据结构/基本概念与算法分析", 0);
for (const entries of terms.values())
  entries.sort((a, b) => b.text.length - a.text.length || a.rank - b.rank);

/** 按出现顺序最长匹配，完整章名优于同名关键词。返回章、考点路径和未匹配的片段。 */
export function scopeOf(text: string, subject?: string) {
  const ids = new Set<string>();
  const unmatched = new Set<string>();
  const clean = text
    .replace(/[^\S\n]|\*\*/g, "")
    .replace(/周[日天]小测[:：]?/g, "")
    .replace(/第[0-9一二三四五六七八九十百]+[章节讲][-—]?/g, "")
    .replace(/[（(](?:视频)?\d+(?:min|分钟)?[)）]/gi, "");
  for (const part of clean.split(/[＋+，,；;\n]/)) {
    if (/^(英语|单词|阅读|词汇|政治)/.test(part)) continue;
    const sub =
      subject ??
      (/^(数学|线代|高数|高等数学|线性代数)/.test(part)
        ? "数学"
        : /^(408|数据结构|计组|计网|操作系统|计算机)/.test(part)
          ? "408"
          : "");
    const line = part
      .replace(/^(数学|408)/, "")
      .replace(
        /^(高数|线代|高等数学|线性代数|数据结构(?!基本概念)|计算机组成原理|计组|计网|计算机网络(?!体系结构)|操作系统(?!概述))(?=.)/,
        "",
      );
    let rest = "";
    const flush = () => {
      const s = rest.replace(/课后题|习题|复习|视频|练习|学习|做题|补弱|^和$|^与$|^的$/g, "");
      if (s) unmatched.add(s);
      rest = "";
    };
    // 「线性表：顺序表的插入、删除、查找」冒号后面只在这一章里找，「查找」不是另一章
    let chapter = "";
    let within = "";
    for (let i = 0; i < line.length; ) {
      if (/[:：]/.test(line.charAt(i))) within = chapter;
      const entry = terms
        .get(line.charAt(i))
        ?.find(
          (e) =>
            (!sub || e.id.startsWith(`${sub}/`)) &&
            (!within || e.id.startsWith(`${within}/`)) &&
            line.startsWith(e.text, i),
        );
      if (entry) {
        flush();
        if (chapters.has(entry.id)) chapter = entry.id;
        ids.add(entry.id);
        i += entry.text.length;
      } else {
        const c = line.charAt(i++);
        if (/[、:：/（）()·—-]/.test(c)) flush();
        else rest += c;
      }
    }
    flush();
  }
  return {
    chapters: [...ids].filter((id) => chapters.has(id)),
    points: [...ids].filter((id) => !chapters.has(id)),
    unmatched: [...unmatched],
  };
}

export function expand(ids: Iterable<string>) {
  return new Set([...ids].flatMap((id) => chapters.get(id) ?? [leafId(id)]));
}

export function textPoints(text: string, subject?: string) {
  const scope = scopeOf(text, subject);
  // 「线性表：顺序表课后题」以冒号后的具体任务为准。
  return expand([
    ...scope.points,
    ...scope.chapters.filter((c) => !scope.points.some((p) => p.startsWith(`${c}/`))),
  ]);
}

export function planPoints(texts: string[]) {
  const planned = new Set<string>(),
    quiz = new Set<string>();
  for (const t of texts)
    for (const p of textPoints(t)) (/周[日天]小测/.test(t) ? quiz : planned).add(p);
  return { planned, quiz };
}

export function planTextsFor(root: string, start: string, days = 7) {
  const texts = new Set<string>();
  for (let i = 0; i < days; i++) {
    const plan = dayPlan(root, new Date(midnight(dayOffset(start, i))));
    for (const group of plan.subjects ?? [])
      for (const { text } of group.tasks) {
        if (/周[日天]小测/.test(text)) texts.add(text);
        else if (
          ["数学", "408"].includes(group.subject) ||
          (days === 1 && group.subject === "英语")
        )
          texts.add(group.subject + text);
      }
  }
  return [...texts];
}

/** 与练习页共用有效标注。旧库只有计分考点时才用 scored 兜底。 */
export function knowledge(sqlite: DatabaseSync, questionIds: string[]) {
  const rows = readQuestionKnowledge(sqlite, { questionIds });
  const map = new Map(
    rows.map((k) => [
      k.id,
      {
        points: expand(k.tested),
        patterns: k.parts.flatMap((p) =>
          p.status !== "需复核" && p.patternId ? [p.patternId] : [],
        ),
      },
    ]),
  );
  const legacy = rows.filter((k) => k.status === "待核对" && !k.tested.length).map((k) => k.id);
  if (legacy.length)
    for (const r of sqlite
      .prepare(
        "SELECT question_id, point_id FROM question_points WHERE relation='scored' AND question_id IN (SELECT value FROM json_each(?))",
      )
      .all(JSON.stringify(legacy)))
      map.get(String(r.question_id))?.points.add(leafId(String(r.point_id)));
  return map;
}

export function evidence(sqlite: DatabaseSync, start: number, end: number, week?: string) {
  const taught = new Set<string>();
  for (const row of sqlite
    .prepare("SELECT point_id FROM coverage WHERE at>=? AND at<? AND status!='skipped'")
    .all(start, end))
    taught.add(String(row.point_id));
  for (const row of sqlite
    .prepare("SELECT items FROM settlements WHERE settled_at>=? AND settled_at<?")
    .all(start, end))
    for (const item of JSON.parse(String(row.items)) as SettlementItem[])
      if (item.leaf) taught.add(item.leaf);
  // 周一补测归上周，避免同一条记录也出现在本周复盘。
  const events = sqlite
    .prepare(`SELECT a.at,a.result,a.question_id,a.point_ids,q.subject
    FROM answer_events a JOIN questions q ON q.id=a.question_id LEFT JOIN weekly_reviews w ON w.set_id=a.set_id
    WHERE (a.at>=? AND a.at<? AND (w.week_start IS NULL OR ? IS NULL)) OR w.week_start=?
    ORDER BY a.at,a.rowid`)
    .all(start, end, week ?? null, week ?? null);
  const map = knowledge(sqlite, [...new Set(events.map((e) => String(e.question_id)))]);
  const answers = events.map((e) => {
    const id = String(e.question_id);
    const k = map.get(id);
    const explicit = JSON.parse(String(e.point_ids ?? "[]")) as string[] | null;
    return {
      id,
      at: Number(e.at),
      subject: String(e.subject),
      result: String(e.result),
      points: explicit?.length ? expand(explicit) : (k?.points ?? new Set<string>()),
      patterns: k?.patterns ?? [],
    };
  });
  return { answers, points: expand([...taught, ...answers.flatMap((a) => [...a.points])]) };
}
