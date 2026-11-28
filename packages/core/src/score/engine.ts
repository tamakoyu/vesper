/**
 * 拾星分数判断机（移植自插件 score.cjs 的计算部分，算法和参数不变）：
 * 按「考点分值 × 掌握度 × 记忆保持」估算现在能考多少分，并预测考试那天。
 *
 * 掌握度来自证据，按时间顺序逐条回放（每次都从原始记录重算，不会越算越偏）。
 *
 * 能力模型（IRT / Elo 一类的贝叶斯更新）：
 *   每个考点有一个能力估计 θ 和它的不确定度 v；每道题按难度档 1–5 有难度 b = −2…2。
 *   做题前先算「按现在的能力，这题做对的概率」P = σ(θ − b)，做完按「实际结果 − P」更新：
 *     θ += v' × 权重 × (结果 − P)，v' = 1 / (1/v + 权重 × P(1−P))。
 *   意料之中的结果几乎不动（会的简单题做对、太难的题做错），意外的结果动得多（难题做对、简单题做错）；
 *   记录越多 v 越小、越稳，隔一段时间不练 v 回升。
 * 掌握度 = 按这个考点历年真题的难度分布加权的预计得分率（从「完全没学」的起点归一到 0–100%）。
 *   所以「满」＝ 稳定做对这个考点真题实际考的难度，不需要每个考点都有压轴题。
 * 作答结果：做对 1 · 提示后做对 0.6 · 部分对＝得分比 · 计算失误 / 审题错误 0.5 · 做错 0。
 * 讲解（只听没做题）不是作答证据：只把能力抬到「听过」的起点（不叠加），永远不会扣分。
 * 会话结算按题记、半权重；和逐题记录重复的题不再计。同一道题 3 天内重做只算 0.3 倍。
 * 广度：考点下的知识点没做对过的，按比整体能力低一档估（按真题频率加权）。
 * 遗忘：每个考点有记忆稳定度 S（天），保持率 R = (1 + t / 9S)^-1；
 *   分数 = 分值 × 掌握度 × (0.6 + 0.4R)，学会的东西最多掉到 60%（重新捡起来很快）。
 *   难度越高的题做对，S 起点越长；隔开复习成功一次 S 变成约 1.6–2.6 倍。
 *
 * 和插件的区别：不读写文件。输入由调用方组装（ScoreInputs），需要落库的东西（当天的词汇快照）作为返回值交回去。
 */
import { classifySubject } from "../knowledge/classify.ts";
import { leafWeights, POINT_BY_ID, POINTS_BY_LEAF, validPointIds } from "../knowledge/points.ts";
import { LEVELS } from "./difficulty.ts";
import { type BuiltFrame, buildFrame, type FrameLeaf, type Hit, VOCAB_MODULE } from "./frame.ts";
import type { BankQuestion, ScoreInputs } from "./types.ts";
import {
  BANDS,
  BASIC,
  BASIC_R,
  baseWord,
  type MomoVocabState,
  momoRetention,
  momoVocabState,
  WORDS,
  wordFreq,
} from "./vocab.ts";

const DAY = 86400000;

export interface Tier {
  d: number;
  name: string;
  b: number;
  S0: number;
  desc: string;
}
const S0S = [8, 12, 20, 28, 35];
export const TIERS: readonly Tier[] = LEVELS.map((l, i) => ({
  d: l.d,
  name: l.name,
  b: l.d - 3,
  S0: S0S[i] as number,
  desc: `预计得分率 ${l.rate}：${l.desc}`,
}));
const tierOf = (d: number) =>
  TIERS[Math.max(1, Math.min(5, Math.round(Number(d) || 3))) - 1] as Tier;

const SLIPS = new Set(["计算失误", "审题错误"]); // 粗心类错误：方法会，结果记 0.5
const SLIP_Q = 0.5;
const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
// 能力模型参数
const TH0 = -2.5; // 完全没学：掌握度 0 的参照点
const TH_START = -0.5; // 预测用的起点：一科还没有任何记录时假设的能力（简单题约 62%、中档题约 38%）
const CRED_K = 1; // 证据量折扣：掌握度 × n / (n + CRED_K)，n＝这个考点按权重 × 结果累计的做对题数
const TH_MIN = TH0 - 1; // 连错很多题也不再往下掉
const V0 = 1.0; // 起点的不确定度
const V_MIN = 0.2; // 不确定度下限：记录再多，新的表现也还能动它
const V_DRIFT = 0.01; // 不练时每天回升的不确定度
const V_STEP = 0.08; // 每做一题先加一点不确定度：人是会进步的，老记录的分量要慢慢让位给新表现
const TAUGHT_N = (q: number) => (q >= 0.7 ? 0.3 : q >= 0.35 ? 0.15 : 0); // 讲解：基本会 / 勉强 算多少「证据量」
const TAUGHT_MAX = 0.4;
const TAUGHT_S = 4; // 只听过讲解的记忆稳定度（天）
const REPEAT_W = 0.3; // 同一道题 3 天内重做
const SETTLE_W = 0.5; // 会话结算（AI 回看整段对话）的题按半权重
const IN_SESSION_W = 0.7; // 会话里做对：题是老师刚讲完、顺着讲解出的，按 0.7 计
const RIGHT_AFTER_W = 0.5; // 同一会话里这个考点刚错过（30 分钟内）就做对：多半靠短时记忆，按 0.5 计
const RIGHT_AFTER_MS = 30 * 60000;
const DELAYED_W = 1.3; // 以前在这个考点上错过、隔了至少一天再独立做对：说明真的学会了，按 1.3 计
const SUGGEST_P = 0.75; // 建议难度：预计做对率低于这个的最低一档
const DEFAULT_MIX = [0, 0.05, 0.25, 0.4, 0.2, 0.1]; // 没有真题统计时的难度分布
const RECENT_YEARS = 15;
const sig = (x: number) => 1 / (1 + Math.exp(-x));
const FLOOR = 0.6;
const DUE_R = 0.85;
const Rf = (days: number, S: number) => (S > 0 ? 1 / (1 + Math.max(0, days) / (9 * S)) : 0);
const keep = (R: number) => FLOOR + (1 - FLOOR) * R;
const r1 = (x: number) => Math.round(x * 10) / 10;
const r2 = (x: number) => Math.round(x * 100) / 100;
const d15 = (x: unknown, dflt = 3) => {
  const n = Math.round(Number(x));
  return n >= 1 && n <= 5 ? n : dflt;
};
const isReal = (q: BankQuestion) => q.source === "真题";
const isExercise = (q: BankQuestion) => q.source === "习题" || q.source === "自编";
const POOL_LEVEL = { chapter: "章", module: "模块", subject: "科目" } as const;
const SUBJECTS = ["数学", "408", "英语", "政治"];

/** 本地日期 YYYY-MM-DD（和插件的 today() 一样按本机时区）。 */
export function localDay(d: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 一条证据。 */
export interface Observation {
  leaf: string;
  at: number;
  kind: "taught" | "practice" | "real";
  q: number;
  w: number;
  d: number;
  label: string;
  src: string;
  note: string;
  /** 没对上具体考点、按章 / 模块 / 科目整体分摊：只轻微影响能力估计，不算这个考点的「做对证据」 */
  pooled: boolean;
  qid?: string;
  sess?: string | null;
  pts?: string[];
  chatId?: string | null;
}

export interface Evidence {
  at: string;
  kind: Observation["kind"];
  d: number;
  tier: string;
  q: number;
  p: number | null;
  label: string;
  src: string;
  note: string;
  delta: number;
  decay: number;
}

export interface LeafModel {
  mix: number[];
  P0: number;
  n?: number;
}

export interface ReplayState {
  th: number;
  v: number;
  m: number;
  S: number;
  last: number | null;
  n: number;
  nEff: number;
  taught: number;
  real: number;
  top: number;
  evidence: Evidence[];
  covered: Set<string>;
  ptsObs: number;
  lastMiss: Map<string, number>;
  missed: boolean;
  own: number;
  model: LeafModel;
}

export interface FrameLeafInfo extends FrameLeaf {
  subject: string;
  module: string;
  chapter: string;
}

export interface Frame extends BuiltFrame {
  leaves: Map<string, FrameLeafInfo>;
  qMap: Map<string, BankQuestion>;
}

export interface VocabBandView {
  key: string;
  name: string;
  desc: string;
  size: number;
  weight: number;
  learned: number;
  sumR: number;
  basic: number;
  share: number;
  m: number;
  weakest: { s: string; R: number; n: number; f: number }[];
  todo: { s: string; f: number }[];
}

export interface VocabNow extends Partial<MomoVocabState> {
  at: number | null;
  local?: boolean;
  target: number;
  learned: number;
  basic: number;
  effective: number;
  mastery: number;
  bands?: Record<string, VocabBandView>;
  freqFromBank?: boolean;
  freqPapers?: number;
  error?: string;
}

export interface LeafView {
  id: string;
  name: string;
  points: number;
  score: number;
  m: number;
  now: number;
  R: number;
  n: number;
  due?: boolean;
  dueAt?: string;
  loss?: number;
  last?: string | null;
  evidence?: Evidence[];
  // 普通考点
  S?: number;
  own?: number;
  real?: number;
  top?: number;
  next?: number;
  pTier?: number[];
  mix?: number[];
  sd?: number;
  realCount?: number;
  // 词汇
  band?: string;
  vocab?: Omit<VocabNow, "bands">;
  size?: number;
  learnedN?: number;
  desc?: string;
  basicN?: number;
  words?: VocabBandView["weakest"];
  todo?: VocabBandView["todo"];
}

export interface ChapterView {
  name: string;
  max: number;
  score: number;
  leaves: LeafView[];
}
export interface ModuleView {
  name: string;
  max: number;
  score: number;
  chapters: ChapterView[];
}
export interface SubjectView {
  key: string;
  name: string;
  max: number;
  score: number;
  modules: ModuleView[];
}

export interface Evaluation {
  at: string;
  total: number;
  max: number;
  sigma: number;
  subjects: SubjectView[];
  vocab: Omit<VocabNow, "bands">;
  vocabScore: number;
  vocabMax: number;
}

export interface ScoreEngineOptions {
  /** 当前时间（测试和回放用） */
  now?: () => number;
}

export function createScoreEngine(inputs: ScoreInputs, opts: ScoreEngineOptions = {}) {
  const now = opts.now ?? (() => Date.now());
  const bank = inputs.bank;

  // ── 框架（考点分值）：输入不变就只建一次 ──
  let frameCache: Frame | null = null;
  function frame(): Frame {
    if (frameCache) return frameCache;
    const built = buildFrame(bank, inputs.aiMap, inputs.pointMap, {
      vocab: inputs.settings.vocab !== false,
    });
    const leaves = new Map<string, FrameLeafInfo>();
    for (const s of built.frame)
      for (const m of s.modules)
        for (const c of m.chapters)
          for (const l of c.leaves)
            leaves.set(l.id, { ...l, subject: s.key, module: m.name, chapter: c.name });
    const qMap = new Map<string, BankQuestion>();
    for (const q of bank) qMap.set(q.id, q);
    frameCache = { ...built, leaves, qMap };
    return frameCache;
  }

  const diffMap = () => inputs.difficulty;

  // ── 题目难度（1–5）：AI 评过的用 AI 的，没评过的按题型和位置估 ──
  let lastNumCache: Map<string, Set<number>> | null = null;
  const numKey = (n: unknown) => {
    const m = String(n).match(/\d+/);
    return m ? Number(m[0]) : 0;
  };
  /** 每份试卷里最后两道解答题的题号（压轴）。 */
  function lastSolveNums() {
    if (lastNumCache) return lastNumCache;
    const by = new Map<string, number[]>();
    for (const q of frame().qMap.values()) {
      if (!q.paper || !["解答", "分析"].includes(q.type)) continue;
      const list = by.get(q.paper) ?? [];
      by.set(q.paper, list);
      list.push(numKey(q.number));
    }
    lastNumCache = new Map(
      [...by].map(([k, v]) => [k, new Set([...new Set(v)].sort((a, b) => b - a).slice(0, 2))]),
    );
    return lastNumCache;
  }
  /** 一道题库题的难度档。 */
  function qDiff(q: BankQuestion, map = diffMap()): number {
    const ai = Number(map[q.id]);
    if (ai >= 1 && ai <= 5) return ai;
    if (q.source === "AI 生成") return 2;
    if (isExercise(q)) {
      // 习题书：基础篇 / 660 起点 2，强化篇 / 综合篇起点 3；解答题再高一档
      const base = /强化|综合|提高|测试卷/.test(q.paper || "") ? 3 : 2;
      return Math.min(5, base + (["解答", "分析"].includes(q.type) ? 1 : 0));
    }
    if (q.subject === "英语") return ["小作文", "完形"].includes(q.part ?? "") ? 2 : 3;
    if (["解答", "分析"].includes(q.type))
      return lastSolveNums()
        .get(q.paper ?? "")
        ?.has(numKey(q.number))
        ? 5
        : 4;
    if (q.subject === "数学" && numKey(q.number) <= 2) return 2;
    return 3;
  }

  // ── 同一道题的识别（不是题库题的：会话里出的题、错题、结算里的题）──
  const normText = (t: string) =>
    String(t || "").replace(/\$|\\[a-zA-Z]+|\s|[，。、,.:：;；()（）{}【】[\]]/g, "");
  const bigrams = (t: string) => {
    const s = normText(t);
    const b = new Set<string>();
    for (let i = 0; i < s.length - 1; i++) b.add(s.slice(i, i + 2));
    return b;
  };
  const jaccard = (a: Set<string>, b: Set<string>) => {
    if (!a.size || !b.size) return 0;
    let n = 0;
    for (const x of a) if (b.has(x)) n++;
    return n / (a.size + b.size - n);
  };
  const SAME_Q = 0.45;

  /** 自由文本 → 考点（对不上具体考点时逐级归到章 / 模块 / 科目）。科目不明时先按文本分类，保证有归属。 */
  function matchText(f: Frame, subject: string, topic: string, body: string): Hit[] {
    let s: string | null = SUBJECTS.includes(subject) ? subject : null;
    if (!s) {
      const c = classifySubject(`${topic || ""} ${body || ""}`);
      s = SUBJECTS.includes(c) ? c : null;
    }
    return f.matcher.text(s, topic, body);
  }

  // ── 证据收集 ──
  let obsCache: Observation[] | null = null;
  function collect(): Observation[] {
    if (obsCache) return obsCache;
    const f = frame();
    const dm = diffMap();
    const obs: Observation[] = [];
    const push = (leaf: string, o: Omit<Observation, "leaf" | "pooled">) => {
      if (f.leaves.has(leaf)) obs.push({ leaf, ...o, pooled: /整体计/.test(o.note || "") });
    };
    const inLeaf = (ids: readonly string[] | undefined, leaf: string) =>
      (ids ?? []).filter((id) => POINT_BY_ID.get(id)?.leaf === leaf);
    const quality = (e: { score: number | null; max: number | null; correct: boolean | null }) =>
      e.score != null && e.max
        ? Math.max(0, Math.min(1, e.score / e.max))
        : e.correct === true
          ? 1
          : e.correct === false
            ? 0
            : null;
    const mistakes = inputs.mistakes;
    // 每个会话里已经逐题记录过的题干：同一会话里文字相近的记录算同一道题
    const logged = new Map<string, { big: Set<string>; qid: string }[]>();
    const keyOf = (chatId: string | null | undefined, text: string, fallback: string) => {
      if (!chatId || !text) return fallback;
      const big = bigrams(text);
      if (big.size < 4) return fallback;
      const list = logged.get(chatId) ?? [];
      const hit = list.find((x) => jaccard(x.big, big) >= SAME_Q);
      if (hit) return hit.qid;
      list.push({ big, qid: fallback });
      logged.set(chatId, list);
      return fallback;
    };
    const seenLogged = (chatId: string, text: string | undefined) => {
      const big = bigrams(text ?? "");
      return big.size >= 4 && (logged.get(chatId) ?? []).some((x) => jaccard(x.big, big) >= SAME_Q);
    };
    // 粗心错：题库题做错时，同一题、时间相近（1 天内）的错题标了计算失误 / 审题错误
    const slipOf = (bankId: string, at: number) =>
      mistakes.some(
        (m) =>
          m.bankId === bankId && SLIPS.has(m.errorType ?? "") && Math.abs(m.createdAt - at) < DAY,
      );
    const poolNote = (hits: Hit[], note = "") => {
      const h = hits[0];
      const p =
        h?.level && h.level !== "leaf"
          ? `没对上具体考点，按${POOL_LEVEL[h.level]}「${h.pool}」整体计`
          : "";
      return [p, note].filter(Boolean).join("；");
    };

    // 1) 题库题：快练、模考、英语专项、会话里记录的原题、带题库 id 的错题与重做
    for (const [qid, evs] of inputs.bankEvents) {
      const q = f.qMap.get(qid);
      if (!q) continue;
      let hits = f.mapQ(q);
      if (!hits.length) hits = f.matcher.questionFallback(q);
      if (!hits.length) continue;
      const pooled = poolNote(hits);
      const kind = isReal(q) ? "real" : "practice";
      const base = qDiff(q, dm);
      const testedAll = f.knowledge.get(qid)?.tested ?? [];
      for (const e of evs) {
        let qv = quality(e);
        if (qv == null) continue;
        const at = e.at;
        if (!at) continue;
        if (e.hinted && qv === 1) qv = 0.6;
        const slip = qv === 0 && (!!e.careless || slipOf(qid, at));
        if (slip) qv = SLIP_Q;
        if (e.chatId) keyOf(e.chatId, q.stem, qid); // 让同会话里改编 / 抄写的同一道题对得上
        const d = d15(e.difficulty, base);
        const ids = validPointIds(e.pointIds, q.subject);
        const assessed = leafWeights(ids);
        const used = ids.length ? ids : testedAll;
        for (const h of assessed.length ? assessed : hits)
          push(h.id, {
            at,
            kind,
            q: qv,
            w: h.w,
            d,
            qid,
            sess: e.chatId || null,
            pts: inLeaf(used, h.id),
            label: `${q.paper || "题库"}${q.number ? ` 第${q.number}题` : ""}`,
            src: e.source || "练习",
            note: [pooled, slip ? "粗心错，按 0.5 计" : ""].filter(Boolean).join("；"),
          });
      }
    }
    // 旧版结算（v<2）的练习评估里已经包含了那次会话的错题，避免重复计入
    const oldSettled = new Set(
      inputs.settlements.filter((x) => (x.v || 1) < 2).map((x) => x.chatId),
    );
    const textHits = (subject: string, topic: string, body: string) =>
      matchText(f, subject, topic, body);
    // 2)+3) 不带题库 id 的错题与会话里逐题记录的题，按时间先后识别同一道题
    type Loose =
      | { type: "mistake"; at: number; m: ScoreInputs["mistakes"][number] }
      | { type: "qlog"; at: number; r: ScoreInputs["loose"][number] };
    const loose: Loose[] = [];
    for (const m of mistakes)
      if (!m.bankId) loose.push({ type: "mistake", at: m.createdAt || 0, m });
    for (const r of inputs.loose) loose.push({ type: "qlog", at: r.at || 0, r });
    loose.sort((a, b) => a.at - b.at);
    for (const x of loose) {
      if (x.type === "mistake") {
        const m = x.m;
        const mIds = validPointIds(m.pointIds, m.subject);
        const assessed = leafWeights(mIds);
        const hits = assessed.length ? assessed : textHits(m.subject, m.topic, m.question);
        if (!hits.length) continue;
        const label = `错题 · ${m.topic}`;
        const d = d15(m.difficulty);
        const qid = keyOf(m.chatId, m.question, `m:${m.id}`);
        const slip = SLIPS.has(m.errorType ?? "");
        if (!(m.chatId && oldSettled.has(m.chatId)) && x.at) {
          for (const h of hits)
            push(h.id, {
              at: x.at,
              kind: "practice",
              q: slip ? SLIP_Q : 0,
              w: h.w,
              d,
              qid,
              sess: m.chatId || null,
              pts: inLeaf(mIds, h.id),
              label,
              src: m.source || "错题本",
              note: poolNote(hits, slip ? "粗心错，按 0.5 计" : ""),
            });
        }
        for (const h of m.history) {
          const at = h.at;
          const qv =
            h.correct === true
              ? 1
              : h.correct === false
                ? 0
                : h.rating
                  ? h.rating >= 3
                    ? 1
                    : h.rating === 2
                      ? 0.5
                      : 0
                  : null;
          if (!at || qv == null) continue;
          for (const hh of hits)
            push(hh.id, {
              at,
              kind: "practice",
              q: qv,
              w: hh.w,
              d,
              qid,
              pts: inLeaf(mIds, hh.id),
              label: `${label}（重做）`,
              src: "错题重做",
              note: poolNote(hits),
            });
        }
      } else {
        const r = x.r;
        const rIds = validPointIds(r.pointIds, r.subject);
        const assessed = leafWeights(rIds);
        const hits = assessed.length ? assessed : textHits(r.subject, r.topic, r.question);
        if (!x.at || !hits.length) continue;
        const qid = keyOf(r.chatId, r.question, `r:${r.id}`);
        for (const h of hits)
          push(h.id, {
            at: x.at,
            kind: "practice",
            q: r.q,
            w: h.w,
            d: d15(r.difficulty),
            qid,
            sess: r.chatId || null,
            pts: inLeaf(rIds, h.id),
            label: r.topic,
            src: r.src || "会话",
            note: poolNote(hits, r.note || ""),
          });
      }
    }
    // 4) 讲题批改里做对的题（做错的已经进了错题本）
    for (const rev of inputs.reviews) {
      const at = rev.createdAt;
      if (!at) continue;
      for (const it of rev.items) {
        if (!it.correct) continue;
        const hits = textHits(rev.subject, it.topic, "");
        const qv =
          it.score != null && it.fullScore ? Math.max(0, Math.min(1, it.score / it.fullScore)) : 1;
        for (const h of hits)
          push(h.id, {
            at,
            kind: "practice",
            q: qv,
            w: h.w,
            d: d15(it.difficulty),
            qid: `rv:${rev.id || rev.chatId}:${it.number}`,
            label: `${rev.title || "讲题"} 第${it.number}题`,
            src: "讲题批改",
            note: poolNote(hits),
          });
      }
    }
    // 5) 会话结算（AI 回看整段对话）：讲解只抬起点；练习按题、半权重；和逐题记录重复的题不计
    for (const s of inputs.settlements) {
      const at = s.at;
      if (!at) continue;
      for (const it of s.items) {
        if (it.kind !== "practice") {
          push(it.leaf, {
            at,
            kind: "taught",
            q: it.q,
            w: 1,
            d: 1,
            label: s.title || "学习会话",
            src: "会话讲解",
            note: it.note ?? "",
            chatId: s.chatId,
          });
          continue;
        }
        if (Array.isArray(it.questions)) {
          it.questions.forEach((x, i) => {
            if (s.chatId && seenLogged(s.chatId, x.text)) return; // 已经逐题记录过
            push(it.leaf, {
              at: at + i,
              kind: "practice",
              q: x.q,
              w: SETTLE_W,
              d: d15(x.d),
              qid: `s:${s.chatId}:${it.leaf}:${i}`,
              label: `${s.title || "学习会话"}${x.text ? ` · ${x.text}` : ""}`,
              src: "会话练习",
              note: it.note ?? "",
              chatId: s.chatId,
            });
          });
        } else {
          // 旧版结算只有整体评价：一条记录，做对的按它给的档，做错的按中档
          const d = it.q >= 0.6 ? d15(it.level, 2) : 3;
          push(it.leaf, {
            at,
            kind: "practice",
            q: it.q,
            w: SETTLE_W * Math.min(2, 1 + 0.3 * (it.n || 0)),
            d,
            qid: `s:${s.chatId}:${it.leaf}`,
            label: s.title || "学习会话",
            src: "会话练习",
            note: it.note ?? "",
            chatId: s.chatId,
          });
        }
      }
    }
    obs.sort((a, b) => a.at - b.at);
    obsCache = obs;
    return obs;
  }

  // ── 能力模型 ──
  /** 每个考点历年真题的难度分布（按归类权重计；题少时向章、科目的分布收缩）。 */
  let mixCache: Map<string, LeafModel> | null = null;
  function examMix(): Map<string, LeafModel> {
    if (mixCache) return mixCache;
    const f = frame();
    const dm = diffMap();
    const leafC = new Map<string, number[]>();
    const chC = new Map<string, number[]>();
    const subC = new Map<string, number[]>();
    const add = (m: Map<string, number[]>, k: string, d: number, w: number) => {
      const c = m.get(k) ?? [0, 0, 0, 0, 0, 0];
      m.set(k, c);
      c[d] = (c[d] as number) + w;
    };
    for (const q of f.qMap.values()) {
      if (!isReal(q)) continue;
      const hits = f.mapQ(q).filter((h) => !h.level || h.level === "leaf");
      if (!hits.length) continue;
      const d = qDiff(q, dm);
      for (const h of hits) {
        const l = f.leaves.get(h.id);
        if (!l) continue;
        add(leafC, h.id, d, h.w);
        add(chC, `${l.subject}/${l.module}/${l.chapter}`, d, h.w);
        add(subC, l.subject, d, h.w);
      }
    }
    const shrink = (c: number[] | undefined, prior: number[], k: number) => {
      const n = c ? c.reduce((a, b) => a + b, 0) : 0;
      return prior.map((p, d) => (d ? ((c ? (c[d] as number) : 0) + k * p) / (n + k) : 0));
    };
    const map = new Map<string, LeafModel>();
    for (const l of f.leaves.values()) {
      if (l.kind === "vocab") continue;
      const sub = shrink(subC.get(l.subject), DEFAULT_MIX, 2);
      const ch = shrink(chC.get(`${l.subject}/${l.module}/${l.chapter}`), sub, 3);
      const mix = shrink(leafC.get(l.id), ch, 3);
      const P0 = pExam(TH0, mix);
      map.set(l.id, { mix, P0, n: (leafC.get(l.id) ?? []).reduce((a, b) => a + b, 0) });
    }
    mixCache = map;
    return map;
  }
  const pExam = (th: number, mix: number[]) => {
    let p = 0;
    for (let d = 1; d <= 5; d++) p += (mix[d] as number) * sig(th - (TIERS[d - 1] as Tier).b);
    return p;
  };
  /** 能力 → 掌握度（0 = 完全没学的起点，1 = 这个考点的真题全能做对）。 */
  const masteryOf = (th: number, model: LeafModel) =>
    clamp01((pExam(th, model.mix) - model.P0) / (1 - model.P0));
  /** 掌握度 → 能力（二分）。 */
  function thetaOf(m: number, model: LeafModel) {
    if (m <= 0) return TH0;
    let lo = TH_MIN;
    let hi = 12;
    for (let i = 0; i < 40; i++) {
      const mid = (lo + hi) / 2;
      if (masteryOf(mid, model) < m) lo = mid;
      else hi = mid;
    }
    return (lo + hi) / 2;
  }
  /** 每个细知识点近 15 年真题里考到的次数。 */
  let freqCache: Map<string, number> | null = null;
  function pointFreq() {
    if (freqCache) return freqCache;
    const f = frame();
    const map = new Map<string, number>();
    const from = new Date(now()).getFullYear() - RECENT_YEARS;
    for (const q of f.qMap.values()) {
      if (!isReal(q) || !((q.year ?? 0) >= from)) continue;
      for (const id of f.knowledge.get(q.id)?.tested ?? []) map.set(id, (map.get(id) || 0) + 1);
    }
    freqCache = map;
    return map;
  }
  /** 广度：知识点没做对过的按低一档的能力估，按真题频率加权；有知识点信息的记录越多，这一项占比越足。 */
  function breadthOf(st: ReplayState, leafId: string) {
    const pts = (POINTS_BY_LEAF.get(leafId) ?? []).filter((p) => !p.name.includes("待核"));
    if (!pts.length || !st.ptsObs) return 0;
    const freq = pointFreq();
    let all = 0;
    let unc = 0;
    for (const p of pts) {
      const w = 1 + (freq.get(p.id) || 0);
      all += w;
      if (!st.covered.has(p.id)) unc += w;
    }
    return (unc / all) * Math.min(1, st.ptsObs / pts.length);
  }
  const massOf = (st: ReplayState, model: LeafModel, leafId: string) => {
    const u = breadthOf(st, leafId);
    const m = masteryOf(st.th, model);
    const b = u ? (1 - u) * m + u * masteryOf(st.th - 1, model) : m;
    return b * (st.nEff / (st.nEff + CRED_K));
  };

  /**
   * 起点借用：一个考点第一次有记录时，能力起点不是「完全没学」，而是同一章（没有就同一科）在这之前表现出来的平均能力。
   * 章 / 科的平均能力用同样的更新规则、按时间顺序跑一遍所有作答得到（只用这个考点第一条记录之前的数据）。
   */
  function priorsOf(obs: Observation[], at: number) {
    const pools = new Map<string, { th: number; v: number; n: number }>();
    const pool = (k: string) => {
      const p = pools.get(k) ?? { th: TH_START, v: V0, n: 0 };
      pools.set(k, p);
      return p;
    };
    const f = frame();
    const priors = new Map<string, number>();
    for (const o of obs) {
      if (o.at > at) break;
      const l = f.leaves.get(o.leaf);
      if (!l) continue;
      const sk = l.subject;
      const ck = `${l.subject}/${l.module}/${l.chapter}`;
      if (!priors.has(o.leaf)) {
        const c = pools.get(ck);
        const s0 = pools.get(sk);
        priors.set(o.leaf, c?.n ? c.th : s0?.n ? s0.th : TH_START);
      }
      if (o.kind === "taught" || o.w < 0.2) continue; // 讲解不是作答；按章 / 科目整体计的小份额不进平均
      for (const p of [pool(sk), pool(ck)]) {
        const P = sig(p.th - tierOf(o.d).b);
        p.v = Math.min(V0, p.v + V_STEP * o.w);
        const v2 = 1 / (1 / p.v + o.w * P * (1 - P));
        p.th = Math.max(TH_MIN, p.th + v2 * o.w * (o.q - P));
        p.v = Math.max(V_MIN, v2);
        p.n++;
      }
    }
    return priors;
  }

  /** 回放一个考点的证据，得到 at 时刻的状态。 */
  function replay(
    list: Observation[],
    at: number,
    points: number,
    leafId: string,
    prior: number | null = null,
  ): ReplayState {
    const model = examMix().get(leafId) ?? { mix: DEFAULT_MIX, P0: pExam(TH0, DEFAULT_MIX) };
    const st: ReplayState = {
      th: prior ?? TH_START,
      v: V0,
      m: 0,
      S: 0,
      last: null,
      n: 0,
      nEff: 0,
      taught: 0,
      real: 0,
      top: 0,
      evidence: [],
      covered: new Set(),
      ptsObs: 0,
      lastMiss: new Map(),
      missed: false,
      own: 0,
      model,
    };
    const seen = new Map<string, number>();
    for (const o of list) {
      if (o.at > at) break;
      const T = tierOf(o.d);
      const elapsed = st.last ? (o.at - st.last) / DAY : 0;
      const R = st.last ? Rf(elapsed, st.S) : 1;
      const before = st.m;
      // 遗忘：掌握度按保持率掉下来，能力跟着回到对应的位置；不确定度随不练的天数回升
      if (st.last && R < 1) {
        st.th = Math.min(st.th, thetaOf(masteryOf(st.th, model) * keep(R), model));
        st.v = Math.min(V0, st.v + V_DRIFT * elapsed);
      }
      const cur = st.last ? massOf(st, model, leafId) : 0;
      let w = Math.max(0.005, Math.min(2, o.w)); // 按章 / 模块整体计时每个考点只分到一小份
      let repeat = false;
      let ctxNote = "";
      if (o.kind !== "taught" && o.src !== "会话练习") {
        // 结算里的题已经按半权重计，不再折
        if (o.q >= 0.6) {
          const delayed = st.missed && st.last && elapsed >= 1;
          const recent = o.sess ? st.lastMiss.get(o.sess) : null;
          if (recent != null && o.at - recent < RIGHT_AFTER_MS) {
            w *= RIGHT_AFTER_W;
            ctxNote = `同一会话里刚错过就做对，按 ${RIGHT_AFTER_W} 计`;
          } else if (delayed) {
            const k = o.sess ? IN_SESSION_W * DELAYED_W : DELAYED_W;
            w *= k;
            ctxNote = `错过之后隔天${o.sess ? "在会话里" : "独立"}做对，按 ${r2(k)} 计`;
          } else if (o.sess) {
            w *= IN_SESSION_W;
            ctxNote = `会话里做对，按 ${IN_SESSION_W} 计`;
          }
        } else if (!o.pooled) {
          if (o.sess) st.lastMiss.set(o.sess, o.at);
          st.missed = true;
        }
      }
      if (o.qid) {
        const prev = seen.get(o.qid);
        if (prev != null && (o.at - prev) / DAY < 3) {
          w *= REPEAT_W; // 刚做过的题还记得答案
          repeat = true;
        }
        seen.set(o.qid, o.at);
      }
      let P: number | null = null;
      if (o.kind === "taught") {
        // 讲解不是作答：不改能力估计，只给一点「听过」的证据量（最多累计 TAUGHT_MAX，不随讲解次数叠加）
        const add = TAUGHT_N(o.q);
        const room = Math.max(0, TAUGHT_MAX - st.taught);
        st.taught += Math.min(add, room);
        st.nEff += Math.min(add, room);
        if (!st.S) st.S = TAUGHT_S;
      } else {
        P = sig(st.th - T.b);
        st.v = Math.min(V0, st.v + V_STEP * w);
        const v2 = 1 / (1 / st.v + w * P * (1 - P));
        st.th = Math.max(TH_MIN, st.th + v2 * w * (o.q - P));
        st.v = Math.max(V_MIN, v2);
        if (o.q >= 0.6) {
          if (!st.S || st.S <= TAUGHT_S) st.S = T.S0;
          else {
            const gain = elapsed >= 1 ? 1 + 2 * (1 - R) + 0.6 : 1.03;
            st.S = Math.max(T.S0 * 0.8, st.S * gain);
          }
          if (o.q >= 0.8 && T.d > st.top) st.top = T.d;
        } else st.S = Math.max(3, (st.S || T.S0) * 0.5);
        if (o.pts?.length) {
          st.ptsObs++;
          if (o.q >= 0.6) for (const id of o.pts) st.covered.add(id);
        }
        if (!o.pooled) {
          st.nEff += w * o.q;
          st.own++;
        }
      }
      const m = massOf(st, model, leafId);
      st.evidence.push({
        at: new Date(o.at).toISOString(),
        kind: o.kind,
        d: T.d,
        tier: T.name,
        q: r2(o.q),
        p: P == null ? null : r2(P),
        label: o.label,
        src: o.src,
        note: [
          o.note,
          ctxNote,
          repeat ? "3 天内做过同一道题，按 0.3 倍计" : "",
          o.w < 1 && o.src === "会话练习" ? "会话结算按半权重计" : "",
        ]
          .filter(Boolean)
          .join("；"),
        delta: r2((m - cur) * points),
        decay: r2((cur - before) * points),
      });
      st.m = m;
      st.last = o.at;
      st.n++;
      if (o.kind === "real") st.real++;
    }
    return st;
  }

  /** 词汇：考研词表里的每个词按真题词频固定分四档；每档的掌握度＝这一档里每个词还记得的概率之和 / 这一档的词数。 */
  let wordFreqCache: ReturnType<typeof wordFreq> | null = null;
  function vocabNow(target: number, at: number = now()): VocabNow {
    const mv = momoVocabState(inputs.momo, target, at);
    let base: Omit<VocabNow, "target" | "learned" | "basic" | "effective" | "mastery"> &
      Partial<MomoVocabState>;
    let learnedWords: { s: string; R: number; n: number }[];
    if (mv.at) {
      base = mv;
      learnedWords = inputs.momo.words
        .filter((w) => w.last)
        .map((w) => ({ s: w.s, R: momoRetention(w, at), n: w.n }));
    } else {
      // 没接墨墨：用自己的生词本
      const words = inputs.localVocab;
      learnedWords = words
        .filter((w) => w.card?.last && w.card.stability)
        .map((w) => {
          const c = w.card as { last: number; stability: number; reps: number };
          return {
            s: w.word,
            n: c.reps || 1,
            R: (1 + ((19 / 81) * ((at - c.last) / DAY)) / c.stability) ** -0.5,
          };
        });
      base = {
        at: null,
        local: true,
        total: words.length,
        due: 0,
        strong: 0,
        weak: 0,
        error: mv.error || "",
      };
    }
    wordFreqCache ??= wordFreq(bank);
    const vl = wordFreqCache;
    type Band = VocabBandView & {
      seen: Set<string>;
      list: { s: string; R: number; n: number; f: number }[];
    };
    const bands = Object.fromEntries(
      BANDS.map((b) => [
        b.key,
        {
          key: b.key,
          name: b.name,
          desc: b.desc,
          size: vl.members[b.key].length,
          weight: b.weight,
          learned: 0,
          sumR: 0,
          basic: 0,
          share: 0,
          m: 0,
          weakest: [],
          todo: [],
          list: [],
          seen: new Set<string>(),
        } as Band,
      ]),
    ) as Record<string, Band>;
    for (const w of learnedWords) {
      const b = baseWord(w.s);
      if (!b) continue;
      const band = bands[vl.bandOf.get(b) as string] as Band;
      if (band.seen.has(b)) continue;
      band.seen.add(b);
      band.learned++;
      band.sumR += w.R;
      band.list.push({ s: b, R: Math.round(w.R * 100) / 100, n: w.n, f: vl.freq[b] || 0 });
    }
    // 初中基础词：背过的用实际记忆率，没背过的默认已掌握
    for (const b of Object.values(bands)) {
      b.basic = 0;
      for (const w of vl.members[b.key as keyof typeof vl.members])
        if (BASIC.has(w) && !b.seen.has(w)) {
          b.basic++;
          b.sumR += BASIC_R;
          b.seen.add(w);
        }
    }
    const totalW = Object.values(bands).reduce((a, b) => a + b.size * b.weight, 0) || 1;
    let mastery = 0;
    let learned = 0;
    let effective = 0;
    const out: Record<string, VocabBandView> = {};
    for (const b of Object.values(bands)) {
      b.share = (b.size * b.weight) / totalW; // 这一档占词汇分的比例
      b.m = b.size ? b.sumR / b.size : 0;
      mastery += b.share * b.m;
      learned += b.learned;
      effective += b.sumR;
      b.weakest = b.list.sort((x, y) => x.R - y.R).slice(0, 24);
      b.todo = vl.members[b.key as keyof typeof vl.members]
        .filter((w) => !b.seen.has(w))
        .slice(0, 24)
        .map((s) => ({ s, f: vl.freq[s] || 0 }));
      const { seen: _seen, list: _list, ...view } = b;
      out[b.key] = view;
    }
    return {
      ...base,
      target: WORDS.length,
      learned,
      basic: Object.values(out).reduce((a, b) => a + b.basic, 0),
      effective: Math.round(effective),
      mastery: Math.min(1, mastery),
      bands: out,
      freqFromBank: vl.fromBank,
      freqPapers: vl.papers,
    };
  }

  const vocabTarget = () => Number(inputs.settings.vocabTarget) || 5500;

  /** 某一时刻的全部分数（detail=false 时不带逐条证据）。 */
  function evaluate(
    at: number = now(),
    {
      obs = collect(),
      vocab,
      detail = true,
    }: { obs?: Observation[]; vocab?: VocabNow; detail?: boolean } = {},
  ): Evaluation {
    const f = frame();
    const target = vocabTarget();
    const byLeaf = new Map<string, Observation[]>();
    for (const o of obs) {
      const list = byLeaf.get(o.leaf) ?? [];
      byLeaf.set(o.leaf, list);
      list.push(o);
    }
    const priors = priorsOf(obs, at);
    const v = vocab ?? vocabNow(target, at);
    const { bands: _bands, ...vNoBands } = v;
    let total = 0;
    let varSum = 0;
    const subjects: SubjectView[] = [];
    for (const sub of f.frame) {
      const so: SubjectView = { key: sub.key, name: sub.name, max: sub.max, score: 0, modules: [] };
      for (const mod of sub.modules) {
        const mo: ModuleView = { name: mod.name, max: mod.max, score: 0, chapters: [] };
        for (const ch of mod.chapters) {
          const co: ChapterView = { name: ch.name, max: 0, score: 0, leaves: [] };
          for (const l of ch.leaves) {
            let view: LeafView;
            if (l.kind === "vocab") {
              // 分值＝模块分值 × 这一档的权重占比（固定）；得分＝分值 × 这一档的掌握度
              const vmax = mod.max;
              let pts = 0;
              let m = 0;
              let band: VocabBandView | null = null;
              const vb = l.band ? v.bands?.[l.band] : undefined;
              if (vb) {
                band = vb;
                pts = vmax * band.share;
                m = band.m;
              } else if (l.band === "core") {
                // 只有总掌握度时（历史曲线）全部算在第一颗
                pts = vmax;
                m = v.mastery;
              }
              const sc = pts * m;
              view = {
                id: l.id,
                name: l.name,
                ...(l.band ? { band: l.band } : {}),
                points: r2(pts),
                score: r2(sc),
                m: r2(m),
                now: r2(m),
                R: r2(m),
                vocab: vNoBands,
                size: band?.size || 0,
                learnedN: band?.learned || 0,
                desc: band?.desc || "",
                basicN: band?.basic || 0,
                words: band?.weakest || [],
                todo: band?.todo || [],
                due: false,
                n: band?.learned || 0,
              };
              varSum += (pts * 0.05) ** 2;
            } else {
              const st = replay(
                byLeaf.get(l.id) ?? [],
                at,
                l.points,
                l.id,
                priors.get(l.id) ?? null,
              );
              const R = st.last ? Rf((at - st.last) / DAY, st.S) : 0;
              const mNow = st.m * (st.last ? keep(R) : 0);
              const sc = l.points * mNow;
              // 不确定度：能力 ± 1 个标准差对应的掌握度区间
              const sd = Math.sqrt(st.v);
              const sigmaM = st.n
                ? (masteryOf(st.th + sd, st.model) - masteryOf(st.th - sd, st.model)) / 2
                : 0;
              varSum += (l.points * sigmaM) ** 2;
              // 各档题现在的预计做对率（已算上遗忘）；建议难度＝做对率低于 75% 的最低一档
              const thNow = st.last
                ? Math.min(st.th, thetaOf(masteryOf(st.th, st.model) * keep(R), st.model))
                : st.th;
              const pTier = TIERS.map((T) => r2(sig(thNow - T.b)));
              const next = (TIERS.find((T) => sig(thNow - T.b) < SUGGEST_P) ?? (TIERS[4] as Tier))
                .d;
              view = {
                id: l.id,
                name: l.name,
                points: l.points,
                score: r2(sc),
                m: r2(st.m),
                now: r2(mNow),
                R: r2(R),
                S: r1(st.S),
                n: st.n,
                own: st.own,
                real: st.real,
                top: st.top,
                next,
                pTier,
                mix: st.model.mix.slice(1).map(r2),
                sd: r2(sigmaM),
                realCount: l.realCount || 0,
                last: st.last ? new Date(st.last).toISOString() : null,
              };
              if (st.last) {
                view.due = st.m >= 0.15 && R < DUE_R;
                // 保持率降到 85% 的日子：t = 9S(1/R - 1)
                view.dueAt = new Date(st.last + 9 * st.S * (1 / DUE_R - 1) * DAY).toISOString();
                view.loss = r2(l.points * st.m * (1 - keep(R)));
                if (detail) view.evidence = st.evidence.slice(-60).reverse();
              }
            }
            co.max += l.points;
            co.score += view.score;
            co.leaves.push(view);
          }
          co.max = r2(co.max);
          co.score = r2(co.score);
          mo.score += co.score;
          mo.chapters.push(co);
        }
        mo.score = r2(mo.score);
        so.score += mo.score;
        so.modules.push(mo);
      }
      so.score = r2(so.score);
      total += so.score;
      subjects.push(so);
    }
    const vocabMax = englishVocabMax(f);
    const vocabScore = vocabMax * v.mastery;
    return {
      at: new Date(at).toISOString(),
      total: r1(total),
      max: 500,
      sigma: r1(Math.sqrt(varSum)),
      subjects,
      vocab: vNoBands,
      vocabScore: r2(vocabScore),
      vocabMax,
    };
  }

  const englishVocabMax = (f: Frame) =>
    f.frame.find((x) => x.key === "英语")?.modules.find((m) => m.name === VOCAB_MODULE)?.max ?? 0;

  /** 截至某天的词汇掌握度快照（没有更早的就用最早的一个）。 */
  function vocabAt(h: Record<string, number>, dateStr: string, fallback: number) {
    const days = Object.keys(h).sort();
    let val: number | null = null;
    for (const d of days) {
      if (d <= dateStr) val = h[d] as number;
      else break;
    }
    if (val == null) val = days.length ? (h[days[0] as string] as number) : fallback;
    return val;
  }

  /** 拾星页要的全部：现在的分数、最近 90 天的总分曲线、考试那天的预测、该复习的考点、每天学习量、变化记录。 */
  function overview() {
    const obs = collect();
    const t0 = now();
    const cur = evaluate(t0, { obs });
    // 当天的词汇快照（4 位小数：一天背的词带来的变化在 2 位小数下常常看不出来），由调用方存库
    const vh = { ...inputs.vocabHistory };
    let vocabSnapshot: { date: string; value: number } | null = null;
    if (cur.vocab.at || cur.vocab.local) {
      const d = localDay(new Date(t0));
      const val = Math.round(cur.vocab.mastery * 1e4) / 1e4;
      if (vh[d] !== val) {
        vh[d] = val;
        vocabSnapshot = { date: d, value: val };
      }
    }
    const target = vocabTarget();
    const f = frame();
    const vocabPts = englishVocabMax(f);
    // 最近 90 天每天的总分（词汇用每天的快照）
    const first = obs.length ? (obs[0] as Observation).at : t0;
    const startDay = Math.max(first - DAY, t0 - 90 * DAY);
    const history: {
      day: string;
      total: number;
      rest: number;
      subjects: Record<string, number>;
    }[] = [];
    for (let t = new Date(startDay).setHours(23, 59, 59, 999); t < t0; t += DAY) {
      const d = localDay(new Date(t));
      const vm = vocabAt(vh, d, cur.vocab.mastery);
      const e = evaluate(t, {
        obs,
        vocab: { at: null, mastery: vm, learned: 0, basic: 0, effective: 0, due: 0, target },
        detail: false,
      });
      history.push({
        day: d,
        total: e.total,
        rest: e.total - e.vocabScore,
        subjects: Object.fromEntries(e.subjects.map((x) => [x.key, x.score])),
      });
    }
    history.push({
      day: localDay(new Date(t0)),
      total: cur.total,
      rest: cur.total - cur.vocabScore,
      subjects: Object.fromEntries(cur.subjects.map((x) => [x.key, x.score])),
    });
    // 预测考试那天：
    // - 单词以外：最近 14 天的净增长速度（数据不满 14 天的，之前按 0 算），按「离满分越近越难涨」的曲线外推；不学了就只剩遗忘。
    // - 单词：按墨墨最近 28 天每天新学的词数外推，保持现在的平均记忆率。
    const examDate = inputs.settings.examDate || "2027-12-18";
    const examAt = Date.parse(`${examDate}T09:00:00`);
    const daysLeft = Math.max(0, (examAt - t0) / DAY);
    const win = 14;
    const pastDay = localDay(new Date(t0 - win * DAY));
    const hit = history.find((h) => h.day === pastDay);
    const h0 = history[0] as (typeof history)[number];
    const pastRest = hit ? hit.rest : pastDay < h0.day ? 0 : h0.rest;
    const restNow = cur.total - cur.vocabScore;
    const restMax = 500 - cur.vocabMax;
    const slope = (restNow - pastRest) / win;
    const idle = evaluate(examAt, { obs, vocab: { ...cur.vocab }, detail: false });
    const idleRest = idle.total - idle.vocabScore;
    let restProj = idleRest;
    if (slope > 0) {
      const head = restMax - restNow;
      restProj = restMax - head * Math.exp(-(slope / Math.max(1, head)) * daysLeft);
    }
    const words = inputs.momo.words;
    const newPerDay = words.filter((w) => w.first && t0 - w.first <= 28 * DAY).length / 28;
    const v = cur.vocab;
    const avgR = v.learned ? v.effective / v.learned : 0.9;
    // 词汇预测：按墨墨最近的新学速度，把还没背的词逐渐补上（按当前平均记忆率）
    const vt = v.target || target;
    const remain = Math.max(0, vt - (v.learned || 0) - (v.basic || 0));
    const vocabProjM = Math.min(
      1,
      v.mastery +
        (remain ? Math.min(1, (newPerDay * daysLeft) / remain) : 0) *
          (1 - v.mastery) *
          (avgR || 0.9),
    );
    const vocabIdleM = Math.min(1, v.mastery * 0.85);
    const projected = restProj + cur.vocabMax * Math.max(vocabProjM, v.mastery * 0.9);
    const idleTotal = idleRest + cur.vocabMax * vocabIdleM;
    const dataDays = Math.max(1, (t0 - first) / DAY);
    const spread =
      (6 + 0.2 * Math.abs(projected - cur.total)) * (1 + 1.5 * Math.max(0, 1 - dataDays / 30));
    const review: {
      id: string;
      name: string;
      subject: string;
      chapter: string;
      points: number;
      score: number;
      R: number;
      loss: number;
      last: string | null | undefined;
    }[] = [];
    for (const sub of cur.subjects)
      for (const m of sub.modules)
        for (const c of m.chapters)
          for (const l of c.leaves) {
            if (l.due && !l.vocab && !l.band)
              review.push({
                id: l.id,
                name: l.name,
                subject: sub.key,
                chapter: c.name,
                points: l.points,
                score: l.score,
                R: l.R,
                loss: l.loss || 0,
                last: l.last,
              });
          }
    review.sort((a, b) => b.loss - a.loss);
    // 每天的学习量（热力图用，最近 26 周）：n＝证据条数，words＝墨墨里这天新学或复习的词，gain＝这天带来的加分
    const daily: Record<string, { n: number; words: number; gain: number }> = {};
    const since = t0 - 182 * DAY;
    const day = (d: string) => {
      daily[d] ??= { n: 0, words: 0, gain: 0 };
      return daily[d];
    };
    for (const o of obs) if (o.at >= since) day(localDay(new Date(o.at))).n++;
    for (const sub of cur.subjects)
      for (const m of sub.modules)
        for (const c of m.chapters)
          for (const l of c.leaves)
            for (const e of l.evidence ?? []) {
              if (e.delta > 0 && Date.parse(e.at) >= since) {
                const x = day(localDay(new Date(e.at)));
                x.gain = r2(x.gain + e.delta);
              }
            }
    // 墨墨只记每个词的首次学习日和最近一次复习日，所以更早的日子只能数到「新学 + 最近一次复习落在这天」的词
    for (const w of words) {
      const days = new Set(
        [w.first, w.last]
          .filter((t): t is number => !!t && t >= since)
          .map((t) => localDay(new Date(t))),
      );
      for (const d of days) day(d).words++;
    }
    // 词汇分的变化（墨墨同步后每天一个快照），也算进「变化」和当天加分
    const changes: {
      at: string;
      kind: "vocab";
      leafId: null;
      name: string;
      subject: string;
      delta: number;
      label: string;
      src: string;
    }[] = [];
    const vdays = Object.keys(vh).sort();
    const todayStr = localDay(new Date(t0));
    for (let i = 1; i < vdays.length; i++) {
      const a = vh[vdays[i - 1] as string] as number;
      const b = vh[vdays[i] as string] as number;
      const delta = r2((b - a) * cur.vocabMax);
      if (!delta) continue;
      const at =
        vdays[i] === todayStr && cur.vocab.at
          ? new Date(cur.vocab.at).toISOString()
          : new Date(`${vdays[i]}T21:00:00`).toISOString();
      changes.push({
        at,
        kind: "vocab",
        leafId: null,
        name: "英语词汇（墨墨）",
        subject: "英语",
        delta,
        label: `词汇掌握 ${Math.round(a * 1000) / 10}% → ${Math.round(b * 1000) / 10}%`,
        src: "墨墨背单词",
      });
      if (delta > 0 && Date.parse(at) >= since) {
        const x = day(vdays[i] as string);
        x.gain = r2(x.gain + delta);
      }
    }
    const bankList = [...f.qMap.values()];
    return {
      ...cur,
      daily,
      changes,
      examDate,
      daysLeft: Math.ceil(daysLeft),
      projection: {
        value: r1(projected),
        low: r1(Math.max(idleTotal, projected - spread)),
        high: r1(Math.min(500, projected + spread)),
        slope: r2(slope),
        window: win,
        idle: r1(idleTotal),
        vocabPerDay: r1(newPerDay),
        dataDays: Math.round(dataDays),
      },
      history,
      review: review.slice(0, 20),
      reviewCount: review.length,
      frameInfo: {
        mapped: f.stats.mapped,
        total: f.stats.total,
        fineReal: bankList.filter(
          (q) =>
            (q.subject === "数学" || q.subject === "408") &&
            isReal(q) &&
            f.knowledge.get(q.id)?.tested.length,
        ).length,
        aiCount: Object.keys(inputs.aiMap).length,
        vocabPts,
        diffCount: Object.keys(diffMap()).length,
        bankTotal: f.qMap.size,
      },
      tiers: TIERS.map((T) => ({ d: T.d, name: T.name, desc: T.desc })),
      settlements: inputs.settlements
        .slice(-30)
        .reverse()
        .map((x) => ({
          chatId: x.chatId,
          at: new Date(x.at).toISOString(),
          title: x.title,
          by: x.by,
          items: x.items.length,
        })),
      /** 要存进 score_snapshots 的当天词汇快照（和已有的一样时为 null） */
      vocabSnapshot,
    };
  }

  /** 平铺的考点分数，用来比较前后变化。 */
  function flat(e: Evaluation) {
    const out = new Map<
      string,
      { name: string; subject: string; chapter: string; score: number; points: number }
    >();
    for (const s of e.subjects)
      for (const m of s.modules)
        for (const c of m.chapters)
          for (const l of c.leaves)
            out.set(l.id, {
              name: l.name,
              subject: s.key,
              chapter: c.name,
              score: l.score,
              points: l.points,
            });
    return out;
  }
  /** 两次评估之间各考点的变化。 */
  function diff(before: Evaluation, after: Evaluation) {
    const a = flat(before);
    const b = flat(after);
    const items: {
      id: string;
      name: string;
      subject: string;
      chapter: string;
      delta: number;
      score: number;
      points: number;
    }[] = [];
    for (const [id, x] of b) {
      const d = x.score - (a.get(id)?.score || 0);
      if (Math.abs(d) >= 0.01)
        items.push({
          id,
          name: x.name,
          subject: x.subject,
          chapter: x.chapter,
          delta: r2(d),
          score: x.score,
          points: r2(x.points),
        });
    }
    items.sort((p, q) => Math.abs(q.delta) - Math.abs(p.delta));
    return {
      before: before.total,
      after: after.total,
      delta: r1(after.total - before.total),
      items,
    };
  }

  return { frame, collect, evaluate, overview, diff, qDiff, pointFreq, examMix, TIERS };
}

export type ScoreEngine = ReturnType<typeof createScoreEngine>;
