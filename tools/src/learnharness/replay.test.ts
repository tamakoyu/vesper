/**
 * 计分回放测试（M2 完成标准）：合成的 LearnHarness 数据 → 夕星计分引擎，结果要和插件原引擎算出的标准答案
 * （__fixtures__/golden.json，由 `pnpm --filter @vesper/tools fixture` 在装着插件的机器上生成）逐个考点一致。
 * 两条路都测：直接读 JSON，和导入数据库后从库里读。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createScoreEngine, type Evaluation } from "@vesper/core";
import {
  type Database,
  loadScoreInputs,
  migrate,
  openDatabase,
  SettingsRepo,
  TYPO_SETTING,
} from "@vesper/db";
import { afterEach, describe, expect, it } from "vitest";
import { buildFixture, FIXTURE_AT, FIXTURE_ROOT, GOLDEN_FILE } from "./fixture.ts";
import { importLearnHarness } from "./import.ts";
import { legacyScoreInputs } from "./legacy-inputs.ts";
import { restoreMistakeVariants } from "./mistake-variants.ts";
import type { OriginalResult } from "./original.ts";
import { pluginDataDir, readLhData, readLhMistakes } from "./read.ts";

const golden = JSON.parse(readFileSync(GOLDEN_FILE, "utf8")) as OriginalResult & { at: string };

function expectGolden(e: Evaluation, obs: number) {
  expect(e.total).toBe(golden.total);
  expect(e.sigma).toBe(golden.sigma);
  expect(e.vocabScore).toBe(golden.vocabScore);
  expect(Object.fromEntries(e.subjects.map((s) => [s.key, s.score]))).toEqual(golden.subjects);
  const leaves = e.subjects.flatMap((s) =>
    s.modules.flatMap((m) =>
      m.chapters.flatMap((c) =>
        c.leaves.map((l) => ({ id: l.id, score: l.score, points: l.points })),
      ),
    ),
  );
  expect(leaves).toEqual(golden.leaves);
  expect(obs).toBe(golden.obs);
}

let d: Database | null = null;
afterEach(() => {
  d?.close();
  d = null;
});

describe("计分回放（合成数据，对插件原引擎的标准答案）", () => {
  it("合成数据和生成脚本一致（改了生成脚本要重新生成标准答案）", () => {
    const committed = readFileSync(join(pluginDataDir(FIXTURE_ROOT), "bank.json"), "utf8");
    expect(JSON.parse(committed).items).toEqual(buildFixture().data.bank);
    expect(golden.at).toBe(new Date(FIXTURE_AT).toISOString());
  });

  it("直接读 JSON", () => {
    const engine = createScoreEngine(legacyScoreInputs(readLhData(pluginDataDir(FIXTURE_ROOT))), {
      now: () => FIXTURE_AT,
    });
    expectGolden(engine.evaluate(FIXTURE_AT, { detail: false }), engine.collect().length);
  });

  it("导入数据库后从库里读，重复导入结果不变", async () => {
    d = openDatabase(":memory:");
    migrate(d.sqlite);
    const secrets = new Map<string, string>();
    const first = await importLearnHarness(d, {
      root: FIXTURE_ROOT,
      filesDir: null,
      saveSecret: async (k, v) => void secrets.set(k, v),
    });
    expect(secrets.get("momo.token")).toBe("fixture-token");
    expect(first.counts.questions?.added).toBeGreaterThan(100);
    const run = () => {
      const engine = createScoreEngine(loadScoreInputs((d as Database).sqlite, { legacy: true }), {
        now: () => FIXTURE_AT,
      });
      expectGolden(engine.evaluate(FIXTURE_AT, { detail: false }), engine.collect().length);
    };
    run();
    const edited = d.sqlite
      .prepare(
        "SELECT id FROM questions WHERE origin = 'mistakes.json' AND options IS NOT NULL LIMIT 1",
      )
      .get() as { id: string };
    d.sqlite
      .prepare("UPDATE questions SET answer = 'A', analysis = '复核解析' WHERE id = ?")
      .run(edited.id);
    await new SettingsRepo(d.db).set(TYPO_SETTING, { [edited.id]: { status: "fixed" } });
    const second = await importLearnHarness(d, { root: FIXTURE_ROOT, filesDir: null });
    expect(second.counts.answer_events?.added).toBe(0);
    expect(second.counts.answer_events?.updated).toBe(first.counts.answer_events?.added);
    expect(
      d.sqlite.prepare("SELECT answer, analysis FROM questions WHERE id = ?").get(edited.id),
    ).toEqual({ answer: "A", analysis: "复核解析" });
    run();
  });

  it("保留关联填空原题的错题选项，可单独补迁且不改复习进度", async () => {
    d = openDatabase(":memory:");
    migrate(d.sqlite);
    const root = mkdtempSync(join(tmpdir(), "vesper-redo-"));
    const dir = pluginDataDir(root);
    try {
      mkdirSync(dir, { recursive: true });
      const bank = {
        id: "fill",
        type: "填空",
        subject: "数学",
        source: "真题",
        stem: "填空原题",
        answer: "2",
      };
      const variant = {
        stem: "选择正确的数",
        options: [
          { key: "A", text: "1" },
          { key: "B", text: "2" },
        ],
        answer: "B。",
      };
      const mistake = {
        id: "redo",
        bankId: bank.id,
        subject: bank.subject,
        question: variant.stem,
        options: variant.options,
        correctAnswer: variant.answer,
        createdAt: "2026-01-01",
        history: [],
      };
      for (const [name, item] of [
        ["bank", bank],
        ["mistakes", mistake],
      ]) {
        writeFileSync(join(dir, `${name}.json`), JSON.stringify({ version: 1, items: [item] }));
      }
      await importLearnHarness(d, { root, filesDir: null });
      const saved = () =>
        d?.sqlite
          .prepare("SELECT question_id, reps, redo_variant FROM mistakes WHERE id = 'redo'")
          .get();
      expect(saved()).toEqual({
        question_id: bank.id,
        reps: 0,
        redo_variant: JSON.stringify(variant),
      });
      expect(
        d.sqlite.prepare("SELECT type, options, answer FROM questions WHERE id = 'fill'").get(),
      ).toEqual({ type: "填空", options: null, answer: "2" });
      d.sqlite.exec("UPDATE mistakes SET redo_variant = NULL, reps = 4 WHERE id = 'redo'");
      const items = readLhMistakes(dir);
      expect(restoreMistakeVariants(d.sqlite, items)).toBe(1);
      expect(restoreMistakeVariants(d.sqlite, items)).toBe(0);
      expect(saved()).toEqual({
        question_id: bank.id,
        reps: 4,
        redo_variant: JSON.stringify(variant),
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("整卷讲题按原 id 更新，保留缺失的会话归属和逐题得分", async () => {
    d = openDatabase(":memory:");
    migrate(d.sqlite);
    const root = mkdtempSync(join(tmpdir(), "vesper-review-"));
    const dir = pluginDataDir(root);
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "bank.json"), JSON.stringify({ version: 1, items: [] }));
      const item = { number: "1", topic: "极限", correct: true, score: 4, fullScore: 5 };
      const review = {
        id: "old-id",
        chatId: "old-chat",
        createdAt: "2026-01-01",
        subject: "数学",
        items: [item],
      };
      for (const title of ["初稿", "订正"]) {
        writeFileSync(
          join(dir, "reviews.json"),
          JSON.stringify({ version: 1, items: [{ ...review, title }] }),
        );
        await importLearnHarness(d, { root, filesDir: null });
        expect(loadScoreInputs(d.sqlite).reviews).toMatchObject([
          { id: review.id, chatId: review.chatId, title, items: [item] },
        ]);
      }
      expect(d.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      d.sqlite.exec("DROP TABLE imported_grading_reports");
      expect(loadScoreInputs(d.sqlite).reviews).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("导入后的数量和对应关系", async () => {
    d = openDatabase(":memory:");
    migrate(d.sqlite);
    await importLearnHarness(d, { root: FIXTURE_ROOT, filesDir: null });
    const one = (sql: string) =>
      (d as Database).sqlite.prepare(sql).get() as Record<string, number>;
    const { data } = buildFixture();
    expect(one("SELECT count(*) AS n FROM mistakes").n).toBe(data.mistakes.length);
    // 错题都指向一次作答
    expect(one("SELECT count(*) AS n FROM mistakes WHERE first_event_id IS NULL").n).toBe(0);
    // 会话文件不在的会话建了空壳，作答和结算仍然能归到会话
    expect(one("SELECT count(*) AS n FROM sessions WHERE archived_from = 'learnharness'").n).toBe(
      3,
    );
    // 没作答的题不算做过；没判分的不记
    expect(one("SELECT count(*) AS n FROM answer_events WHERE set_id = 'att-eng'").n).toBe(7);
    // 会话消息：工具调用、工具结果、题目控件、计划图
    expect(one("SELECT count(*) AS n FROM messages").n).toBe(4);
    expect(one("SELECT count(*) AS n FROM widgets WHERE status = 'expired'").n).toBe(1);
    expect(one("SELECT count(*) AS n FROM plan_nodes").n).toBe(2);
    // 设置：考试日期进了设置，token 没有进库
    expect(one("SELECT count(*) AS n FROM settings WHERE value LIKE '%fixture-token%'").n).toBe(0);
  });
});
