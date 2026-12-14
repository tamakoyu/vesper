/**
 * 英语专项（移植自插件 engpractice.cjs / english.cjs）：
 * 真题按题型（完形、Text 1–4、新题型、翻译、小 / 大作文）的完成情况，交卷后按单元 AI 复盘（错因、逐题讲解、方法、生词、下一篇），
 * 针对错因出 AI 强化题，复盘里的生词进生词本。练习本身走练习页（practice_sets），英语题不进错题本。
 */
import type { DatabaseSync } from "node:sqlite";
import { type AnswerResult, fsrs, newId, RESULT_Q } from "@vesper/core";
import { askJson } from "./llm.ts";
import { answerTiers, type GradeDeps, READING_ERRORS, type SetResult } from "./practice.ts";

export const UNITS = [
  { key: "完形", part: "完形", minutes: 15, n: 20 },
  { key: "Text1", part: "阅读", minutes: 18, n: 5 },
  { key: "Text2", part: "阅读", minutes: 18, n: 5 },
  { key: "Text3", part: "阅读", minutes: 18, n: 5 },
  { key: "Text4", part: "阅读", minutes: 18, n: 5 },
  { key: "新题型", part: "新题型", minutes: 15, n: 5 },
  { key: "翻译", part: "翻译", minutes: 20, n: 5 },
  { key: "小作文", part: "小作文", minutes: 15, n: 1 },
  { key: "大作文", part: "大作文", minutes: 30, n: 1 },
] as const;

type Row = Record<string, unknown>;
const json = <T>(v: unknown, d: T): T => {
  if (typeof v !== "string") return (v as T) ?? d;
  try {
    return JSON.parse(v) as T;
  } catch {
    return d;
  }
};
const numKey = (n: unknown) => {
  const m = /\d+/.exec(String(n ?? ""));
  return m ? Number(m[0]) : 9999;
};

/* ───────── 总览：年份 × 题型 ───────── */

export interface EnglishUnit {
  key: string;
  unitId: string;
  ids: string[];
  minutes: number;
  done: number;
  total: number;
  /** 做过的题的得分 / 满分 */
  score: number;
  max: number;
  lastAt: number | null;
}

export function englishOverview(sqlite: DatabaseSync) {
  const rows = sqlite
    .prepare(
      `SELECT q.id, q.paper, q.year, q.part, q.number, q.score, m.key mkey FROM questions q
         LEFT JOIN materials m ON m.id = q.material_id
        WHERE q.subject = '英语' AND q.source = '真题' AND q.part IS NOT NULL AND q.paper LIKE '% 英语一'`,
    )
    .all() as Row[];
  const last = new Map<
    string,
    { result: AnswerResult; score: number | null; max: number | null; at: number }
  >();
  for (const e of sqlite
    .prepare(
      `SELECT e.question_id q, e.result, e.score, e.max_score, e.at FROM answer_events e
         JOIN questions q ON q.id = e.question_id WHERE q.subject = '英语' ORDER BY e.at`,
    )
    .all() as Row[])
    last.set(String(e.q), {
      result: e.result as AnswerResult,
      score: e.score == null ? null : Number(e.score),
      max: e.max_score == null ? null : Number(e.max_score),
      at: Number(e.at),
    });
  const papers = new Map<
    string,
    { paper: string; year: number; units: Record<string, EnglishUnit> }
  >();
  const sorted = rows.sort((a, b) => numKey(a.number) - numKey(b.number));
  for (const q of sorted) {
    const paper = String(q.paper);
    const p = papers.get(paper) ?? { paper, year: Number(q.year ?? 0), units: {} };
    papers.set(paper, p);
    const key = String(q.part);
    const def = UNITS.find((u) => u.key === key);
    const u: EnglishUnit = p.units[key] ?? {
      key,
      unitId: String(q.mkey ?? `${paper}#${key}`),
      ids: [],
      minutes: def?.minutes ?? 15,
      done: 0,
      total: 0,
      score: 0,
      max: 0,
      lastAt: null,
    };
    p.units[key] = u;
    u.ids.push(String(q.id));
    u.total++;
    const h = last.get(String(q.id));
    if (h) {
      u.done++;
      const full = Number(q.score ?? 1);
      u.max += h.max ?? full;
      u.score += h.score ?? RESULT_Q[h.result] * full;
      u.lastAt = Math.max(u.lastAt ?? 0, h.at);
    }
  }
  for (const p of papers.values())
    for (const u of Object.values(p.units)) {
      u.score = Math.round(u.score * 10) / 10;
      u.max = Math.round(u.max * 10) / 10;
    }
  return {
    papers: [...papers.values()].sort((a, b) => b.year - a.year),
    units: UNITS.map(({ key, part, minutes }) => ({ key, part, minutes })),
  };
}

/* ───────── 复盘 ───────── */

export interface UnitReview {
  paper: string;
  part: string;
  limitSec: number;
  usedSec: number | null;
  summary: string;
  errorCauses: { cause: string; questions: string[]; detail: string }[];
  teaching: { number: string; explain: string }[];
  method: string;
  vocab: { word: string; phonetic?: string; pos?: string; meaning?: string; sentence?: string }[];
  drillFocus: string;
  translation: string;
  drills: { unitId: string; paper: string; year: number; part: string; ids: string[] }[];
}

/** 英语练习的复盘记录（新的在前）：插件导入的和夕星里做的都在 */
export function reviewList(sqlite: DatabaseSync) {
  return (
    sqlite
      .prepare(
        `SELECT id, title, submitted_at, result FROM practice_sets
          WHERE subject = '英语' AND mode NOT IN ('weekly','check','kickoff') AND status = 'submitted' ORDER BY submitted_at DESC LIMIT 60`,
      )
      .all() as Row[]
  ).map((s) => {
    const r = json<Partial<SetResult> & { review?: Record<string, UnitReview> }>(s.result, {});
    return {
      setId: String(s.id),
      title: String(s.title),
      at: Number(s.submitted_at),
      got: r.got ?? null,
      total: r.total ?? null,
      reviewed: !!r.review && Object.keys(r.review).length > 0,
      review: r.review ?? null,
    };
  });
}

/** 推荐同部分、还没做过的真题单元；和这次错题考点相同的排前面 */
function recommend(sqlite: DatabaseSync, part: string, unitId: string, topics: Set<string>) {
  const tier = answerTiers(sqlite);
  const same = (x: string) => (x.startsWith("Text") ? "阅读" : x);
  const units = new Map<
    string,
    {
      unitId: string;
      paper: string;
      year: number;
      part: string;
      ids: string[];
      done: number;
      hits: number;
    }
  >();
  for (const q of sqlite
    .prepare(
      `SELECT q.id, q.paper, q.year, q.part, q.topics, m.key mkey FROM questions q JOIN materials m ON m.id = q.material_id
        WHERE q.subject = '英语' AND q.source = '真题' AND q.part IS NOT NULL`,
    )
    .all() as Row[]) {
    if (same(String(q.part)) !== same(part) || q.mkey === unitId) continue;
    const key = String(q.mkey);
    const u = units.get(key) ?? {
      unitId: key,
      paper: String(q.paper),
      year: Number(q.year),
      part: String(q.part),
      ids: [],
      done: 0,
      hits: 0,
    };
    u.ids.push(String(q.id));
    if (tier(String(q.id)) > 0) u.done++;
    if (json<string[]>(q.topics, []).some((t) => topics.has(t))) u.hits++;
    units.set(key, u);
  }
  return [...units.values()]
    .filter((u) => u.done === 0)
    .sort((a, b) => b.hits - a.hits || b.year - a.year)
    .slice(0, 3)
    .map(({ unitId: id, paper, year, part: p, ids }) => ({
      unitId: id,
      paper,
      year,
      part: p,
      ids,
    }));
}

export async function reviewSet(
  sqlite: DatabaseSync,
  deps: GradeDeps,
  setId: string,
  opts: {
    signal?: AbortSignal;
    progress?: (done: number, total: number, label: string) => void;
  } = {},
) {
  const s = sqlite.prepare("SELECT * FROM practice_sets WHERE id = ?").get(setId) as
    | Row
    | undefined;
  if (s && ["weekly", "check", "kickoff"].includes(String(s.mode)))
    throw new Error("这套题不属于英语专项");
  if (s?.status !== "submitted") throw new Error("这套题还没交卷");
  const result = json<SetResult & { review?: Record<string, UnitReview> }>(
    s.result,
    {} as SetResult,
  );
  if (!result.items) throw new Error("这套题没有逐题的判分，没法复盘");
  const qs = sqlite
    .prepare(
      `SELECT q.*, m.key mkey, m.body mbody, m.directions, m.translation FROM practice_set_items i
         JOIN questions q ON q.id = i.question_id LEFT JOIN materials m ON m.id = q.material_id
        WHERE i.set_id = ? ORDER BY i.ord`,
    )
    .all(setId) as Row[];
  const groups = new Map<string, Row[]>();
  for (const q of qs) {
    const k = String(q.mkey ?? q.id);
    groups.set(k, [...(groups.get(k) ?? []), q]);
  }
  const known = new Set(
    (sqlite.prepare("SELECT word FROM vocab").all() as { word: string }[]).map((w) =>
      w.word.toLowerCase(),
    ),
  );
  const out: Record<string, UnitReview> = { ...(result.review ?? {}) };
  let i = 0;
  for (const [key, list] of groups) {
    if (opts.signal?.aborted) throw new Error("已取消");
    const first = list[0] as Row;
    const part = String(first.part ?? first.type);
    opts.progress?.(i++, groups.size, `复盘 ${first.paper ?? ""} ${part}`);
    const def = UNITS.find((u) => u.key === part);
    const limit = Math.round((def?.minutes ?? 15) * 60 * (list.length / (def?.n ?? list.length)));
    const used = groups.size === 1 ? result.elapsedSec : null;
    const lines = list
      .map((q) => {
        const r = result.items[String(q.id)];
        const a = result.answers?.[String(q.id)] ?? {};
        const opts2 = json<{ key: string; text: string }[]>(q.options, []);
        return `【第 ${q.number} 题】${q.type}
题目：${q.stem}
${opts2.map((o) => `${o.key}. ${o.text}`).join("\n")}
参考答案：${q.answer || "（无）"}
解析书：${String(q.analysis ?? "（无）").slice(0, 1500)}
考生作答：${a.choice || a.text || (a.images?.length ? "（手写，见判分意见）" : "没作答")}
判分：${r?.result ? (r.result === "correct" ? "对" : r.result === "wrong" ? "错" : "部分对") : "没判"} ${r?.score ?? 0}/${r?.max ?? q.score}${r?.feedback ? `；判分意见：${r.feedback}` : ""}${r?.errorType ? `；初判错因：${r.errorType}` : ""}`;
      })
      .join("\n\n");
    const res = await askJson(deps, {
      purpose: "english_review",
      slot: "main",
      system: `你是考研英语一的一对一老师。学生刚做完一组真题，你根据题目、解析书和学生的作答，给出复盘。要具体到这篇文章和这几道题，不要空话。
阅读 / 新题型的错因从这些里选：${READING_ERRORS.join("、")}；完形可用：词义辨析不清、逻辑关系没抓住、固定搭配不熟、上下文没读、词汇量不足；翻译 / 作文可用：句子结构没拆清、词义选择不当、漏译、语序 / 中文表达、语法错误、要点缺失、用词单一。用时超过限时也要作为问题指出（比如「定位太慢」「逐词读」）。
输出 JSON：
{"summary":"两三句话的总体评价（含用时）",
 "errorCauses":[{"cause":"错因名","questions":["21","24"],"detail":"在这篇里具体表现为…"}],
 "teaching":[{"number":"21","explain":"Markdown：定位句（引原文）→ 句意 → 为什么选正确项 → 学生选的项错在哪（干扰项类型）"}],
 "method":"Markdown：针对这次暴露的问题，教一个可操作的方法，并用本文的一个句子示范",
 "vocab":[{"word":"…","phonetic":"…","pos":"…","meaning":"在本文中的意思","sentence":"本文中含这个词的原句"}],
 "drillFocus":"下一步强化什么（一句话）"}
teaching 只写做错或没作答的题；全对就写空数组并在 method 里讲一个提分技巧。vocab 从本文挑 8–12 个考研高频或影响理解的词（不要太简单的词${known.size ? `，也不要这些已在生词本里的：${[...known].slice(0, 300).join(", ")}` : ""}）；作文 / 翻译挑可积累的好词好表达。`,
      text: `试卷：${first.paper}；部分：${part}；限时：${Math.round(limit / 60)} 分钟；实际用时：${used == null ? "没记" : `${Math.floor(used / 60)} 分 ${used % 60} 秒`}
${first.directions ? `题目要求：${first.directions}\n` : ""}${first.mbody ? `文章：\n${String(first.mbody).slice(0, 9000)}\n` : ""}
${lines}`,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    const topics = new Set(list.flatMap((q) => json<string[]>(q.topics, [])));
    out[key] = {
      paper: String(first.paper ?? ""),
      part,
      limitSec: limit,
      usedSec: used,
      summary: String(res.summary ?? ""),
      errorCauses: Array.isArray(res.errorCauses)
        ? (res.errorCauses as UnitReview["errorCauses"])
        : [],
      teaching: Array.isArray(res.teaching) ? (res.teaching as UnitReview["teaching"]) : [],
      method: String(res.method ?? ""),
      vocab: (Array.isArray(res.vocab) ? (res.vocab as UnitReview["vocab"]) : []).filter(
        (w) => w?.word && !known.has(String(w.word).toLowerCase()),
      ),
      drillFocus: String(res.drillFocus ?? ""),
      translation: String(first.translation ?? ""),
      drills: recommend(sqlite, part, key, topics),
    };
  }
  opts.progress?.(groups.size, groups.size, "完成");
  sqlite
    .prepare("UPDATE practice_sets SET result = ? WHERE id = ?")
    .run(JSON.stringify({ ...result, review: out }), setId);
  return out;
}

/* ───────── AI 强化题 ───────── */

export async function aiDrill(
  sqlite: DatabaseSync,
  deps: GradeDeps,
  setId: string,
  unitId: string,
  signal?: AbortSignal,
  now = Date.now(),
) {
  const s = sqlite.prepare("SELECT result FROM practice_sets WHERE id = ?").get(setId) as
    | Row
    | undefined;
  const rv = json<{ review?: Record<string, UnitReview> }>(s?.result, {}).review?.[unitId];
  if (!rv) throw new Error("先复盘，再出强化题");
  const part = rv.part.replace(/^AI-/, "");
  const kind =
    part.startsWith("Text") || part === "阅读"
      ? "阅读"
      : part === "完形"
        ? "完形"
        : part === "新题型"
          ? "新题型"
          : part === "翻译"
            ? "翻译"
            : "阅读";
  const shape: Record<string, string> = {
    阅读: "一篇 350–450 词、考研英语一阅读风格（外刊题材：科技 / 社会 / 经济 / 文化）的原创短文，配 4 道单选题（A–D），题型要覆盖错因对应的题型。",
    完形: "一篇约 250 词的原创短文，挖 10 个空（写成 **__1__** … **__10__**），每空 4 个选项，重点考错因对应的能力。",
    新题型:
      "一篇约 400 词的原创短文，挖 3 个空（写成 **[1]** **[2]** **[3]**），给 5 个备选句 A–E（2 个干扰项），每道题的 options 都是这 5 项。",
    翻译: "一段约 150 词的原创英文短文，其中 3 个划线长难句（写成 **(1) …**），每题 stem 是那个划线句，answer 是参考译文，analysis 讲句子结构和译法。",
  };
  const res = await askJson(deps, {
    purpose: "english_drill",
    slot: "main",
    system: `你是考研英语一命题老师。根据学生这次暴露的问题出一组强化题，难度贴近真题。${shape[kind]}
每题给 answer 和 analysis（Markdown：定位句 → 解题思路 → 各干扰项为什么错，点明对应的错因）。
输出 JSON：{"material":"短文 Markdown","questions":[{"number":"1","stem":"…","options":[{"key":"A","text":"…"}],"answer":"B","analysis":"…","topics":["推理题"]}]}`,
    text: `学生的错因：${rv.errorCauses.map((c) => `${c.cause}：${c.detail}`).join("；") || "没有明显错因"}\n下一步强化：${rv.drillFocus}`,
    ...(signal ? { signal } : {}),
  });
  const questions = (res.questions as Row[] | undefined) ?? [];
  if (!questions.length) throw new Error("模型没出出题，再试一次");
  const materialId = newId(now);
  const key = `AI强化#${materialId}`;
  sqlite.exec("BEGIN IMMEDIATE");
  try {
    sqlite
      .prepare("INSERT INTO materials (id, subject, key, kind, body) VALUES (?,?,?,?,?)")
      .run(materialId, "英语", key, kind === "阅读" ? "阅读" : kind, String(res.material ?? ""));
    const ids = questions.map((q, i) => {
      const id = newId(now);
      const opts = ((q.options as Row[] | undefined) ?? [])
        .filter((o) => o?.key)
        .map((o) => ({ key: String(o.key).toUpperCase().slice(0, 1), text: String(o.text ?? "") }));
      sqlite
        .prepare(
          `INSERT INTO questions (id, subject, source, part, number, type, stem, options, answer, analysis, answer_source, analysis_source,
             score, material_id, material_ord, topics, adapted_from, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          id,
          "英语",
          "AI 生成",
          `AI-${kind}`,
          String(q.number ?? i + 1),
          kind,
          String(q.stem ?? "").trim() || (kind === "完形" ? `第 ${i + 1} 空` : ""),
          opts.length ? JSON.stringify(opts) : null,
          String(q.answer ?? ""),
          String(q.analysis ?? ""),
          "AI",
          "AI",
          kind === "完形" ? 0.5 : 2,
          materialId,
          i,
          JSON.stringify(((q.topics as string[] | undefined) ?? []).map(String).slice(0, 2)),
          JSON.stringify({ source: `${rv.paper} ${rv.part} 的强化题` }),
          now,
        );
      return id;
    });
    sqlite.exec("COMMIT");
    return { ids, title: `AI 强化 · ${kind}` };
  } catch (err) {
    sqlite.exec("ROLLBACK");
    throw err;
  }
}

/* ───────── 生词本 ───────── */

export function listVocab(sqlite: DatabaseSync) {
  return (sqlite.prepare("SELECT * FROM vocab ORDER BY created_at DESC").all() as Row[]).map(
    (w) => ({
      id: String(w.id),
      word: String(w.word),
      phonetic: (w.phonetic as string) ?? "",
      pos: (w.pos as string) ?? "",
      meaning: (w.meaning as string) ?? "",
      contexts: json<{ sentence: string; source?: string; meaning?: string; at: string }[]>(
        w.contexts,
        [],
      ),
      pushedAt: w.pushed_to_momo_at == null ? null : Number(w.pushed_to_momo_at),
      createdAt: Number(w.created_at),
    }),
  );
}

/** 复盘里挑好的词直接进生词本（释义已有）；已有的词补一条出处 */
export function addWords(
  sqlite: DatabaseSync,
  words: { word: string; phonetic?: string; pos?: string; meaning?: string; sentence?: string }[],
  source: string,
  now = Date.now(),
) {
  let added = 0;
  const card = fsrs.newCard(now);
  for (const w of words) {
    const word = String(w.word ?? "")
      .trim()
      .slice(0, 100);
    if (!word) continue;
    const ctx = {
      sentence: String(w.sentence ?? "").slice(0, 2000),
      source: source.slice(0, 200),
      meaning: String(w.meaning ?? "").slice(0, 500),
      at: new Date(now).toISOString(),
    };
    const dup = sqlite
      .prepare("SELECT id, contexts FROM vocab WHERE lower(word) = lower(?)")
      .get(word) as Row | undefined;
    if (dup) {
      const list = json<unknown[]>(dup.contexts, []);
      sqlite
        .prepare("UPDATE vocab SET contexts = ? WHERE id = ?")
        .run(JSON.stringify([...list, ctx]), String(dup.id));
      continue;
    }
    sqlite
      .prepare(
        `INSERT INTO vocab (id, word, phonetic, pos, meaning, contexts, state, due, stability, fsrs_difficulty, reps, lapses, created_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        newId(now),
        word,
        String(w.phonetic ?? "").slice(0, 100),
        String(w.pos ?? "").slice(0, 50),
        String(w.meaning ?? "").slice(0, 500),
        JSON.stringify([ctx]),
        card.state,
        card.due,
        card.stability,
        card.difficulty,
        0,
        0,
        now,
      );
    added++;
  }
  return { added };
}

export function deleteWord(sqlite: DatabaseSync, id: string) {
  sqlite.prepare("DELETE FROM vocab WHERE id = ?").run(id);
}
