/**
 * 拾星的分值框架：科目 → 模块 → 章 → 考点，每个考点值多少分（移植自插件 scoreframe.cjs，算法不变）。
 *
 * 模块分值按考试大纲（数学一 高数 90、线代 30、概率 30；408 数据结构 45、组成原理 45、操作系统 35、计网 25；
 * 英语一按题型；政治按各课程比例），数学 / 408 模块内各考点的分值按题库历年真题实际考到的分数统计（近年权重更高）。
 */
import {
  FRAME,
  type FrameLeafDef,
  SYLLABUS,
  type SyllabusLeaf,
  type SyllabusNode,
} from "@vesper/subject-packs";
import { leafWeights } from "../knowledge/points.ts";
import { type QuestionKnowledge, questionKnowledge } from "../knowledge/question-knowledge.ts";
import type { BankQuestion, PointClassification } from "./types.ts";

export interface FrameLeaf extends FrameLeafDef {
  id: string;
  /** 分值（buildFrame 之后才有） */
  points: number;
  /** 历年真题里考到的题数（按归类权重计） */
  realCount: number;
}
export interface FrameChapter {
  name: string;
  leaves: FrameLeaf[];
}
export interface FrameModule {
  name: string;
  max: number;
  chapters: FrameChapter[];
}
export interface FrameSubject {
  key: string;
  name: string;
  max: number;
  modules: FrameModule[];
}

/** 一条归属：考点 id + 权重（一道题的各条合计 1）。level 不是 leaf 时表示没对上具体考点、按章 / 模块 / 科目整体分摊。 */
export interface Hit {
  id: string;
  w: number;
  level?: "leaf" | "chapter" | "module" | "subject";
  pool?: string;
}

const isSyllabusLeaf = (n: SyllabusNode | SyllabusLeaf): n is SyllabusLeaf => "kw" in n;
const childrenOf = (n: SyllabusNode) => n.children as SyllabusNode[];

/** 当前框架（考点分值另算，先都是 0）。 */
/** 英语里墨墨词汇分所在的模块 */
export const VOCAB_MODULE = "词汇";

/**
 * vocab 为 false（用户不用墨墨背单词）时去掉英语的「词汇」模块，
 * 它的分按比例分给英语其余模块，英语总分不变。
 */
export function baseFrame({ vocab = true }: { vocab?: boolean } = {}): FrameSubject[] {
  const out: FrameSubject[] = [];
  for (const s of SYLLABUS) {
    const subject: FrameSubject = { key: s.subject, name: s.name, max: 150, modules: [] };
    for (const mod of childrenOf(s)) {
      subject.modules.push({
        name: mod.name,
        max: FRAME.moduleMax[s.subject]?.[mod.name] ?? 0,
        chapters: childrenOf(mod).map((ch) => ({
          name: ch.name,
          leaves: ch.children.filter(isSyllabusLeaf).map((l) => ({
            id: `${s.subject}/${mod.name}/${ch.name}/${l.name}`,
            name: l.name,
            kw: l.kw,
            points: 0,
            realCount: 0,
          })),
        })),
      });
    }
    out.push(subject);
  }
  for (const s of [FRAME.english, FRAME.politics]) {
    const modules = vocab ? s.modules : s.modules.filter((m) => m.name !== VOCAB_MODULE);
    const kept = modules.reduce((sum, m) => sum + m.max, 0);
    const scale = kept > 0 && kept < s.max ? s.max / kept : 1;
    // 按比例放大后保留两位小数，最后一个模块补齐差额，保证加起来正好是总分
    const maxes = modules.map((m) => Math.round(m.max * scale * 100) / 100);
    if (scale !== 1 && maxes.length) {
      const rest = s.max - maxes.slice(0, -1).reduce((a, b) => a + b, 0);
      maxes[maxes.length - 1] = Math.round(rest * 100) / 100;
    }
    out.push({
      key: s.key,
      name: s.name,
      max: s.max,
      modules: modules.map((mod, i) => ({
        name: mod.name,
        max: maxes[i] ?? mod.max,
        chapters: mod.chapters.map((ch) => ({
          name: ch.name,
          leaves: ch.leaves.map((l) => ({
            ...l,
            id: `${s.key}/${mod.name}/${ch.name}/${l.name}`,
            points: 0,
            realCount: 0,
          })),
        })),
      })),
    });
  }
  return out;
}

const READ_PARTS = new Set(["Text1", "Text2", "Text3", "Text4"]);

type MatchLeaf = FrameLeaf & { chapter: string; module: string };
interface Group {
  level: "chapter" | "module";
  name: string;
  leaves: MatchLeaf[];
  text: string[];
  profile: Set<string>;
}

export type Matcher = ReturnType<typeof keywordMatcher>;

/** 关键词匹配：题目 / 自由文本 → 考点。corpus 用来算关键词区分度（数学和 408 的题库题）。 */
export function keywordMatcher(frame: FrameSubject[], corpus: readonly BankQuestion[] = []) {
  const bySubject = new Map<string, MatchLeaf[]>();
  // 关键词区分度：在题库考点标签里出现得越普遍（如「函数」「微分方程」），权重越低
  const idf = new Map<string, number>();
  if (corpus.length) {
    const texts = corpus.map((q) => (q.topics || []).join(" "));
    const cache = new Map<string, number>();
    const df = (k: string) => {
      let v = cache.get(k);
      if (v === undefined) {
        v = texts.reduce((n, t) => n + (t.includes(k) ? 1 : 0), 0);
        cache.set(k, v);
      }
      return v;
    };
    for (const s of frame)
      for (const m of s.modules)
        for (const c of m.chapters)
          for (const l of c.leaves)
            for (const k of l.kw || []) {
              if (idf.has(k)) continue;
              const f = df(k) / texts.length;
              idf.set(k, f > 0.04 ? Math.max(0.15, 0.04 / f) : 1);
            }
  }
  const kwWeight = (k: string) => idf.get(k) ?? 1;
  const orig = new Map<string, FrameLeaf>(); // id → 框架里的考点对象（buildFrame 之后才有 points）
  for (const s of frame) {
    const leaves: MatchLeaf[] = [];
    for (const m of s.modules)
      for (const c of m.chapters)
        for (const l of c.leaves) {
          leaves.push({ ...l, chapter: c.name, module: m.name });
          orig.set(l.id, l);
        }
    bySubject.set(s.key, leaves);
  }
  const leafScore = (l: MatchLeaf, topicText: string, bodyText: string) => {
    let s = 0;
    if (topicText.includes(l.name)) s += 6 * l.name.length;
    for (const k of l.kw ?? []) {
      if (!k) continue;
      const len = Math.min(k.length, 6) * kwWeight(k);
      if (topicText.includes(k)) s += (k.length >= 2 ? 3 : 1.5) * len;
      else if (k.length >= 2 && bodyText.includes(k)) s += 0.6 * len;
    }
    return s;
  };
  /** 每个考点的关键词原始得分（不设门槛），给逐级兜底用。 */
  function rawScores(leaves: MatchLeaf[], topicText: string, bodyText: string) {
    const out = new Map<string, number>();
    for (const l of leaves) {
      if (!l.kw) continue;
      const s = leafScore(l, topicText, bodyText);
      if (s > 0) out.set(l.id, s);
    }
    return out;
  }
  // 名称的二字片段重合度：题目 / 考点名里有多少个二字片段出现在章节、模块名称（含下属考点名和关键词）里
  const grams = (t: string) => {
    const g = new Set<string>();
    const x = String(t || "").replace(/[\s\p{P}$\\{}^_0-9a-zA-Z]+/gu, " ");
    for (const w of x.split(" ")) for (let i = 0; i < w.length - 1; i++) g.add(w.slice(i, i + 2));
    return g;
  };
  const overlap = (a: Set<string>, profile: Set<string>) => {
    let n = 0;
    for (const x of a) if (profile.has(x)) n++;
    return n;
  };
  const groupCache = new Map<
    string,
    { leaves: MatchLeaf[]; chapters: Group[]; modules: Group[] }
  >();
  /** 一个科目的章节 / 模块分组。 */
  function groups(subject: string) {
    const hit = groupCache.get(subject);
    if (hit) return hit;
    const leaves = (bySubject.get(subject) ?? []).filter((l) => l.kind !== "vocab"); // 词汇分来自墨墨，不收题目证据
    const chapters = new Map<string, Group>();
    const modules = new Map<string, Group>();
    for (const l of leaves) {
      const ck = `${l.module}/${l.chapter}`;
      let c = chapters.get(ck);
      if (!c) {
        c = {
          level: "chapter",
          name: l.chapter,
          leaves: [],
          text: [l.chapter],
          profile: new Set(),
        };
        chapters.set(ck, c);
      }
      let m = modules.get(l.module);
      if (!m) {
        m = { level: "module", name: l.module, leaves: [], text: [l.module], profile: new Set() };
        modules.set(l.module, m);
      }
      c.leaves.push(l);
      c.text.push(l.name, ...(l.kw ?? []));
      m.leaves.push(l);
      if (!m.text.includes(l.chapter)) m.text.push(l.chapter);
    }
    const g = { leaves, chapters: [...chapters.values()], modules: [...modules.values()] };
    for (const x of [...g.chapters, ...g.modules]) x.profile = grams(x.text.join(" "));
    groupCache.set(subject, g);
    return g;
  }
  /** 把一份证据摊到一组考点上（按考点分值的比例；还没算分值时平均）。 */
  function spread(
    leaves: MatchLeaf[],
    level: "chapter" | "module" | "subject",
    name: string,
  ): Hit[] {
    const pts = leaves.map((l) => orig.get(l.id)?.points || 0);
    const sum = pts.reduce((a, b) => a + b, 0);
    return leaves.map((l, i) => ({
      id: l.id,
      w: sum ? (pts[i] as number) / sum : 1 / leaves.length,
      level,
      pool: name,
    }));
  }
  /**
   * 对不上具体考点时逐级往上归：章 → 模块 → 整个科目。保证（科目已知时）一定有归属。
   * 章：章内考点关键词得分之和 + 和章名 / 考点名的二字片段重合；模块：和模块名 / 章名的重合。
   */
  function fallback(subject: string, topicText: string, bodyText: string): Hit[] {
    const g = groups(subject);
    if (!g.leaves.length) return [];
    const raw = rawScores(g.leaves, topicText, bodyText);
    const tg = grams(topicText);
    const bg = grams(bodyText);
    const rank = (list: Group[], useRaw: boolean) =>
      list
        .map((x) => ({
          x,
          s:
            (useRaw ? x.leaves.reduce((a, l) => a + (raw.get(l.id) || 0), 0) : 0) +
            2 * overlap(tg, x.profile) +
            0.4 * overlap(bg, x.profile),
        }))
        .sort((a, b) => b.s - a.s);
    const ch = rank(g.chapters, true);
    // 门槛 3：只靠题目里一个二字片段（如「关系」碰上「相关系数」，得 2）不够，要再有题干里的片段或关键词佐证
    const c0 = ch[0];
    if (c0 && c0.s >= 3) return spread(c0.x.leaves, "chapter", c0.x.name);
    const md = rank(g.modules, true);
    const m0 = md[0];
    if (m0 && m0.s >= 3) return spread(m0.x.leaves, "module", m0.x.name);
    return spread(g.leaves, "subject", subject);
  }
  function scoreText(leaves: MatchLeaf[], topicText: string, bodyText: string): Hit[] {
    const scored: { id: string; s: number }[] = [];
    for (const l of leaves) {
      if (!l.kw) continue;
      const s = leafScore(l, topicText, bodyText);
      if (s > 0) scored.push({ id: l.id, s });
    }
    if (!scored.length) return [];
    scored.sort((a, b) => b.s - a.s);
    const top = (scored[0] as { s: number }).s;
    if (top < 3) return [];
    const keep = scored.filter((x) => x.s >= top * 0.6).slice(0, 3);
    const sum = keep.reduce((a, b) => a + b.s, 0);
    return keep.map((x) => ({ id: x.id, w: x.s / sum }));
  }
  /** 一道题库题。 */
  function question(q: BankQuestion): Hit[] {
    const leaves = bySubject.get(q.subject);
    if (!leaves) return [];
    if (q.subject === "英语") {
      const topics = q.topics || [];
      const hits: MatchLeaf[] = [];
      for (const l of leaves) {
        const mt = l.match;
        if (!mt) continue;
        if (mt.part && mt.part !== q.part) continue;
        if (mt.read && !READ_PARTS.has(q.part ?? "")) continue;
        if (mt.topic) {
          const re = new RegExp(`^(${mt.topic})$`);
          if (topics.some((t) => re.test(t))) return [{ id: l.id, w: 1 }];
          continue;
        }
        hits.push(l);
      }
      if (hits.length) return hits.map((l) => ({ id: l.id, w: 1 / hits.length }));
      const named = (name: string) => leaves.find((l) => l.name === name);
      if (READ_PARTS.has(q.part ?? "")) return [{ id: (named("细节题") as MatchLeaf).id, w: 1 }];
      if (q.part === "完形") return [{ id: (named("词义辨析") as MatchLeaf).id, w: 1 }];
      return [];
    }
    return scoreText(leaves, (q.topics || []).join(" "), String(q.stem || "").slice(0, 600));
  }
  /**
   * 自由文本（错题的考点名 + 题目）。subject 不确定时传 null。
   * 对不上具体考点时（fallback 默认开）逐级归到章 / 模块 / 科目；科目已知时一定有结果。
   */
  function text(
    subject: string | null,
    topic: string,
    body = "",
    opts: { fallback?: boolean } = {},
  ): Hit[] {
    const known = !!subject && bySubject.has(subject);
    const subjects = known ? [subject as string] : [...bySubject.keys()];
    const t = String(topic || "");
    const b = String(body || "").slice(0, 600);
    let best: Hit[] = [];
    let bestTop = 0;
    for (const s of subjects) {
      const r = scoreText(bySubject.get(s) ?? [], t, b);
      if (r.length) {
        const top = (r[0] as Hit).w;
        if (!best.length || top > bestTop) {
          best = r;
          bestTop = top;
        }
      }
    }
    if (best.length || opts.fallback === false || !known)
      return best.map((h) => ({ ...h, level: "leaf" as const }));
    return fallback(subject as string, t, b);
  }
  /** 题库题对不上考点时的兜底（只用于计分证据，不参与考点分值统计）。 */
  function questionFallback(q: BankQuestion): Hit[] {
    if (!bySubject.has(q.subject)) return [];
    return fallback(q.subject, (q.topics || []).join(" "), String(q.stem || "").slice(0, 600));
  }
  return { question, text, questionFallback, leavesOf: (s: string) => bySubject.get(s) ?? [] };
}

export interface BuiltFrame {
  frame: FrameSubject[];
  matcher: Matcher;
  /** 题库题 → 计分考点 */
  mapQ: (q: BankQuestion) => Hit[];
  knowledge: Map<string, QuestionKnowledge>;
  stats: { total: number; mapped: number };
}

const isReal = (q: BankQuestion) => q.source === "真题";

/** 用题库历年真题统计各考点分值。aiMap：{ 题目 id: [考点 id…] }（AI 归类的计分考点，细知识点没有时用）。 */
export function buildFrame(
  bankItems: readonly BankQuestion[],
  aiMap: Record<string, string[]> = {},
  pointMap: Record<string, PointClassification> = {},
  opts: { vocab?: boolean } = {},
): BuiltFrame {
  const frame = baseFrame(opts);
  const matcher = keywordMatcher(
    frame,
    bankItems.filter((q) => q.subject === "数学" || q.subject === "408"),
  );
  const knowledge = new Map(bankItems.map((q) => [q.id, questionKnowledge(q, pointMap)]));
  const leavesById = new Set(
    frame.flatMap((s) =>
      s.modules.flatMap((m) => m.chapters.flatMap((c) => c.leaves.map((l) => l.id))),
    ),
  );
  const mapQ = (q: BankQuestion): Hit[] => {
    const tested = knowledge.get(q.id)?.tested;
    if (tested?.length) return leafWeights(tested);
    const raw = aiMap[q.id];
    const ai = Array.isArray(raw)
      ? [...new Set(raw)].filter((id) => leavesById.has(id) && id.startsWith(`${q.subject}/`))
      : [];
    if (ai.length) return ai.map((id) => ({ id, w: 1 / ai.length }));
    return matcher.question(q);
  };
  const raw = new Map<string, number>();
  const realCount = new Map<string, number>();
  let mapped = 0;
  let total = 0;
  for (const q of bankItems) {
    if (!isReal(q) || !(q.subject === "数学" || q.subject === "408")) continue;
    total++;
    const hits = mapQ(q);
    if (!hits.length) continue;
    mapped++;
    const y = Number(q.year) || 2000;
    const yw = y >= 2009 ? 1 + (y - 2009) / 17 : 0.5;
    const pts = (Number(q.score) || 4) * yw;
    for (const h of hits) {
      raw.set(h.id, (raw.get(h.id) || 0) + pts * h.w);
      realCount.set(h.id, (realCount.get(h.id) || 0) + h.w);
    }
  }
  for (const s of frame) {
    for (const m of s.modules) {
      const leaves = m.chapters.flatMap((c) => c.leaves);
      let weights: number[];
      if (s.key === "数学" || s.key === "408") {
        const vals = leaves.map((l) => raw.get(l.id) || 0);
        const mean = vals.reduce((a, b) => a + b, 0) / Math.max(1, vals.length);
        const prior = Math.max(0.5, mean * 0.15); // 真题里几乎没考到的考点也留一点分
        weights = vals.map((v) => v + prior);
      } else weights = leaves.map((l) => l.share || 1);
      const sum = weights.reduce((a, b) => a + b, 0) || 1;
      leaves.forEach((l, i) => {
        l.points = Math.round(((m.max * (weights[i] as number)) / sum) * 100) / 100;
        l.realCount = Math.round((realCount.get(l.id) || 0) * 10) / 10;
      });
    }
  }
  return { frame, matcher, mapQ, knowledge, stats: { total, mapped } };
}
