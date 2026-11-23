/**
 * 直接从 LearnHarness 的 JSON 组装计分输入（不经过数据库）。
 * 用来单独验证计分引擎的移植：这个输入 + 新引擎 应该和插件原引擎算出一样的分。
 */
import type { BankQuestion, ScoreInputs } from "@vesper/core";
import { legacyBankEvents } from "./progress.ts";
import { type LhData, type LhQuestion, ms } from "./read.ts";

const SLIPS = new Set(["计算失误", "审题错误"]);

/** 插件里写作「AI生成」，新应用统一写作「AI 生成」。 */
export const mapSource = (s: string) => (s === "AI生成" ? "AI 生成" : s);

export function toBankQuestion(q: LhQuestion): BankQuestion {
  return {
    id: q.id,
    subject: q.subject,
    source: mapSource(q.source),
    paper: q.paper || null,
    year: q.year ?? null,
    number: q.number ?? null,
    type: q.type,
    part: q.part || null,
    score: q.score ?? null,
    topics: q.topics ?? [],
    stem: q.stem ?? "",
    options: q.options?.length ? q.options : null,
    material: q.material || null,
    materialKey: q.materialKey || null,
  };
}

export function legacyScoreInputs(data: LhData): ScoreInputs {
  const { map } = legacyBankEvents(data);
  const bankEvents: ScoreInputs["bankEvents"] = new Map();
  for (const [qid, evs] of map)
    bankEvents.set(
      qid,
      evs.map((e) => ({
        at: ms(e.at),
        correct: e.correct,
        score: e.score,
        max: e.max,
        source: e.source,
        chatId: e.chatId ?? null,
        difficulty: e.difficulty ?? null,
        pointIds: e.pointIds,
        hinted: !!e.hinted,
        careless: SLIPS.has(e.errorType ?? ""),
      })),
    );
  return {
    bank: data.bank.map(toBankQuestion),
    aiMap: data.scoreMap.map ?? {},
    pointMap: data.scoreMap.points ?? {},
    difficulty: data.difficulty.map ?? {},
    bankEvents,
    mistakes: data.mistakes.map((m) => ({
      id: m.id,
      bankId: m.bankId,
      subject: m.subject,
      topic: m.topic,
      question: m.question,
      errorType: m.errorType || null,
      createdAt: ms(m.createdAt),
      difficulty: m.difficulty ?? null,
      chatId: m.chatId,
      source: m.source,
      pointIds: m.pointIds,
      history: (m.history ?? []).map((h) => ({
        at: ms(h.at),
        correct: h.correct ?? null,
        rating: h.rating ?? null,
      })),
    })),
    loose: data.qlog.map((r) => ({
      id: r.id,
      at: ms(r.at),
      chatId: r.chatId,
      subject: r.subject,
      topic: r.topic,
      question: r.question,
      difficulty: r.difficulty,
      q: r.q,
      note: r.note,
      src: r.src,
      pointIds: r.pointIds,
    })),
    reviews: data.reviews.map((r) => ({
      id: r.id ?? "",
      chatId: r.chatId ?? null,
      createdAt: ms(r.createdAt),
      subject: r.subject,
      title: r.title ?? "",
      items: r.items ?? [],
    })),
    settlements: data.settlements.map((s) => ({
      id: s.id,
      chatId: s.chatId,
      at: ms(s.at),
      title: s.title,
      by: s.by,
      v: s.v ?? 1,
      items: s.items,
    })),
    momo: {
      at: ms(data.momo.at) || null,
      error: data.momo.error ?? "",
      words: data.momo.words.map((w) => ({
        s: w.s,
        first: ms(w.first) || null,
        last: ms(w.last) || null,
        next: ms(w.next) || null,
        resp: w.resp,
        n: w.n,
      })),
    },
    localVocab: data.vocab.map((w) => ({
      word: w.word,
      card: w.card
        ? { last: ms(w.card.last) || null, stability: w.card.stability, reps: w.card.reps }
        : null,
    })),
    vocabHistory: data.scoreHistory.vocab ?? {},
    settings: {
      ...(data.settings.vocabTarget != null
        ? { vocabTarget: Number(data.settings.vocabTarget) }
        : {}),
      ...(data.settings.examDate ? { examDate: data.settings.examDate } : {}),
    },
  };
}
