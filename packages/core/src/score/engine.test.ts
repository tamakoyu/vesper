import { describe, expect, it } from "vitest";
import { SYLLABUS_LEAVES } from "../knowledge/points.ts";
import { createScoreEngine } from "./engine.ts";
import { buildFrame } from "./frame.ts";
import type { BankQuestion, ScoreInputs } from "./types.ts";

const DAY = 86400000;
const T = Date.parse("2026-11-01T02:00:00Z");
const empty = (): ScoreInputs => ({
  bank: [],
  aiMap: {},
  pointMap: {},
  difficulty: {},
  bankEvents: new Map(),
  mistakes: [],
  loose: [],
  reviews: [],
  settlements: [],
  momo: { at: null, error: "", words: [] },
  localVocab: [],
  vocabHistory: {},
  settings: {},
});
const leaf = SYLLABUS_LEAVES.find((l) => l.subject === "数学") as (typeof SYLLABUS_LEAVES)[number];
const q = (id: string, o: Partial<BankQuestion> = {}): BankQuestion => ({
  id,
  subject: "数学",
  source: "真题",
  paper: "2024 数学一",
  year: 2024,
  number: "3",
  type: "单选",
  part: null,
  score: 5,
  topics: [],
  stem: "",
  options: null,
  material: null,
  materialKey: null,
  ...o,
});
const leafScore = (e: ReturnType<ReturnType<typeof createScoreEngine>["evaluate"]>, id: string) =>
  e.subjects
    .flatMap((s) => s.modules.flatMap((m) => m.chapters.flatMap((c) => c.leaves)))
    .find((l) => l.id === id);

describe("分值框架", () => {
  it("每个模块的考点分值加起来等于模块分值，科目满分对得上", () => {
    const { frame } = buildFrame([]);
    for (const s of frame) {
      let sum = 0;
      for (const m of s.modules) {
        const ms = m.chapters.flatMap((c) => c.leaves).reduce((a, l) => a + l.points, 0);
        expect(ms).toBeCloseTo(m.max, 0);
        sum += m.max;
      }
      expect(sum).toBe(s.max);
    }
    expect(frame.reduce((a, s) => a + s.max, 0)).toBe(500);
  });

  it("不用墨墨时去掉英语词汇模块，15 分按比例分给其余模块，总分不变", () => {
    const withVocab = buildFrame([]).frame.find((s) => s.key === "英语");
    const without = buildFrame([], {}, {}, { vocab: false }).frame.find((s) => s.key === "英语");
    expect(withVocab?.modules.some((m) => m.name === "词汇")).toBe(true);
    expect(without?.modules.some((m) => m.name === "词汇")).toBe(false);
    expect(without?.modules.reduce((a, m) => a + m.max, 0)).toBeCloseTo(100, 6);
    const scale = 100 / (100 - (withVocab?.modules.find((m) => m.name === "词汇")?.max ?? 0));
    for (const m of without?.modules ?? []) {
      const before = withVocab?.modules.find((x) => x.name === m.name)?.max ?? 0;
      expect(m.max).toBeCloseTo(before * scale, 1);
      const pts = m.chapters.flatMap((c) => c.leaves).reduce((a, l) => a + l.points, 0);
      expect(pts).toBeCloseTo(m.max, 0);
    }
    expect(buildFrame([], {}, {}, { vocab: false }).frame.reduce((a, s) => a + s.max, 0)).toBe(500);
  });

  it("英语按题型归考点", () => {
    const { mapQ, frame } = buildFrame([]);
    const eng = frame.find((s) => s.key === "英语");
    const hits = mapQ(
      q("e1", { subject: "英语", part: "Text2", type: "阅读", topics: ["主旨题"] }),
    );
    expect(hits).toHaveLength(1);
    expect(
      eng?.modules
        .flatMap((m) => m.chapters.flatMap((c) => c.leaves))
        .find((l) => l.id === hits[0]?.id)?.name,
    ).toBe("主旨题");
  });
});

describe("计分引擎", () => {
  it("没有任何记录：只有初中基础词默认算掌握的那点词汇分", () => {
    const e = createScoreEngine(empty(), { now: () => T }).evaluate(T);
    const leaves = e.subjects.flatMap((s) =>
      s.modules.flatMap((m) => m.chapters.flatMap((c) => c.leaves)),
    );
    expect(leaves.filter((l) => !l.band).every((l) => l.score === 0)).toBe(true);
    expect(e.total).toBeCloseTo(e.vocabScore, 1);
    expect(e.vocab.basic).toBeGreaterThan(0);
  });

  it("不用墨墨：没有词汇分，空记录总分为 0", () => {
    const inputs = empty();
    inputs.settings = { vocab: false };
    const e = createScoreEngine(inputs, { now: () => T }).evaluate(T);
    expect(e.vocabMax).toBe(0);
    expect(e.vocabScore).toBe(0);
    expect(e.total).toBe(0);
  });

  it("做对加分、隔一段时间不练会掉但不会掉到 0", () => {
    const inputs = empty();
    inputs.bank = [q("a"), q("b", { number: "4" })];
    inputs.aiMap = { a: [leaf.id], b: [leaf.id] };
    inputs.bankEvents = new Map([
      ["a", [{ at: T, correct: true, score: 5, max: 5, source: "快练" }]],
      ["b", [{ at: T + 1000, correct: true, score: 5, max: 5, source: "快练" }]],
    ]);
    const engine = createScoreEngine(inputs, { now: () => T });
    const now = leafScore(engine.evaluate(T + DAY), leaf.id);
    const later = leafScore(engine.evaluate(T + 200 * DAY), leaf.id);
    expect(now?.score).toBeGreaterThan(0);
    expect(later?.score).toBeLessThan(now?.score ?? 0);
    expect(later?.score).toBeGreaterThan((now?.score ?? 0) * 0.55);
  });

  it("只听讲解不扣分", () => {
    const base = empty();
    base.bank = [q("a")];
    base.aiMap = { a: [leaf.id] };
    base.bankEvents = new Map([
      ["a", [{ at: T, correct: true, score: 5, max: 5, source: "快练" }]],
    ]);
    const withTaught: ScoreInputs = {
      ...base,
      settlements: [
        {
          id: "s",
          chatId: "c",
          at: T + DAY,
          title: "讲解",
          by: "ai",
          v: 2,
          items: [{ leaf: leaf.id, kind: "taught", q: 0.1 }],
        },
      ],
    };
    const at = T + 2 * DAY;
    const a =
      leafScore(createScoreEngine(base, { now: () => at }).evaluate(at), leaf.id)?.score ?? 0;
    const b =
      leafScore(createScoreEngine(withTaught, { now: () => at }).evaluate(at), leaf.id)?.score ?? 0;
    expect(b).toBeGreaterThanOrEqual(a);
  });
});
