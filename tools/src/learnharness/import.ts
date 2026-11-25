/**
 * 从 LearnHarness 导入（plan.md 第 8 节、schema.md 第 4 节）。只读原数据，不改原文件。
 *
 * - 可以重复执行：迁移来的行沿用原 id（没有 id 的按内容拼一个稳定的 id），重复导入时按 id 更新。
 * - 「做过一道题」统一写进 answer_events：快练 / 模考的作答、bankLog、qlog、错题本身、错题重做。
 *   写入顺序和插件 progress.events() 的顺序一致，这样迁移后拾星分数和插件里一样。
 * - 会话里 AI 出的题、不在题库里的错题也建成 questions（source = 会话）。
 * - 墨墨 token 交给 saveSecret 存进钥匙串，不进库；模型配置不迁，需要重新登录。
 */
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { classifySubject, newId, RESULT_Q, resultFromLabel, resultOf } from "@vesper/core";
import {
  activity,
  answerEvents,
  coverage,
  type Database,
  dailyDone,
  importedGradingReports,
  importRuns,
  materials,
  messages,
  mistakeReviews,
  mistakes,
  modelUsage,
  momoWords,
  planEdges,
  planNodes,
  plans,
  practiceSetItems,
  practiceSets,
  questionAssets,
  questionDifficulty,
  questionPoints,
  questions,
  questionTags,
  SCORE_SETTING_KEYS,
  SettingsRepo,
  scoreSnapshots,
  sessions,
  settlements,
  TYPO_SETTING,
  vocab,
  widgets,
} from "@vesper/db";
import { getTableColumns, inArray, sql } from "drizzle-orm";
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import { convertChat, convertTree, readChats } from "./chats.ts";
import { mapSource } from "./legacy-inputs.ts";
import { restoreMistakeVariants } from "./mistake-variants.ts";
import { legacyBankEvents } from "./progress.ts";
import { type LhCard, ms, pluginDataDir, readLhData } from "./read.ts";

export interface ImportOptions {
  /** LearnHarness 的数据目录（含 chats/ 和 plugins/kaoyan/data/） */
  root: string;
  /** 夕星数据目录下的 files/；为空时不复制图片（只写路径） */
  filesDir: string | null;
  /** 存密钥（墨墨 token）。不给就跳过 token */
  saveSecret?: (key: string, value: string) => Promise<void>;
  log?: (msg: string) => void;
}

export type ImportCounts = Record<string, { added: number; updated: number; skipped: number }>;

export interface ImportResult {
  runId: string;
  counts: ImportCounts;
  /** 跳过的原因（同一原因只记一次，带次数） */
  notes: string[];
}

const SLIPS = new Set(["计算失误", "审题错误"]);
const CONTEXT_BY_MODE = {
  quick: "quick",
  full: "exam",
  section: "drill",
  english: "drill",
} as const;
const SOURCE_BY_MODE: Record<string, string> = {
  quick: "快练",
  section: "专项",
  full: "模考",
  english: "英语专项",
};
/** 来源说明 → 作答场景。 */
function contextOf(label: string): (typeof answerEvents.$inferInsert)["context"] {
  if (label === "快练") return "quick";
  if (label === "模考") return "exam";
  if (label === "专项" || label === "英语专项") return "drill";
  if (label === "错题重做") return "redo";
  if (label === "讲题" || label === "讲题批改") return "review";
  return "session";
}
const FSRS_STATES = new Set(["new", "learning", "review", "relearning"]);
const fsrsCols = (card: LhCard | null, fallbackDue: number) => ({
  state: (card && FSRS_STATES.has(card.state) ? card.state : "new") as
    | "new"
    | "learning"
    | "review"
    | "relearning",
  due: new Date(ms(card?.due) || fallbackDue),
  stability: card?.stability ?? 0,
  fsrsDifficulty: card?.difficulty ?? 0,
  reps: card?.reps ?? 0,
  lapses: card?.lapses ?? 0,
  lastReview: card?.last ? new Date(ms(card.last)) : null,
  lastRating: card?.lastRating ?? null,
});
const d = (v: number) => new Date(v);
const dOrNull = (iso: string | null | undefined) => (iso && ms(iso) ? new Date(ms(iso)) : null);

/** 读出 LearnHarness 的数据，写进夕星的库。整个过程在一个事务里，出错就全部回滚。 */
export async function importLearnHarness(
  database: Database,
  opts: ImportOptions,
): Promise<ImportResult> {
  const { db, sqlite } = database;
  const log = opts.log ?? (() => {});
  const dataDir = pluginDataDir(opts.root);
  const data = readLhData(dataDir);
  const chats = readChats(join(opts.root, "chats"));
  const counts: ImportCounts = {};
  const noteCount = new Map<string, number>();
  const note = (msg: string) => noteCount.set(msg, (noteCount.get(msg) ?? 0) + 1);
  const count = (table: string, kind: "added" | "updated" | "skipped", n = 1) => {
    counts[table] ??= { added: 0, updated: 0, skipped: 0 };
    counts[table][kind] += n;
  };
  const skip = (table: string, why: string) => {
    count(table, "skipped");
    note(`${table}：${why}`);
  };

  /** 按主键批量写入，已有的更新。返回新增 / 更新数。 */
  async function upsert<T extends SQLiteTable>(
    name: string,
    table: T,
    rows: T["$inferInsert"][],
    target: SQLiteColumn | SQLiteColumn[],
    existing?: Set<string>,
    keyOf?: (r: T["$inferInsert"]) => string,
  ) {
    if (!rows.length) return;
    const cols = getTableColumns(table) as Record<string, SQLiteColumn>;
    const first = rows[0] as Record<string, unknown>;
    const targets = new Set((Array.isArray(target) ? target : [target]).map((c) => c.name));
    const set = Object.fromEntries(
      Object.keys(first)
        .filter((k) => cols[k] && !targets.has((cols[k] as SQLiteColumn).name))
        .map((k) => [k, sql.raw(`excluded."${(cols[k] as SQLiteColumn).name}"`)]),
    );
    for (let i = 0; i < rows.length; i += 200) {
      const chunk = rows.slice(i, i + 200);
      // biome-ignore lint/suspicious/noExplicitAny: Drizzle 的泛型表类型在这里推不出来
      const q = (db.insert(table) as any).values(chunk);
      await (Object.keys(set).length
        ? q.onConflictDoUpdate({ target, set })
        : q.onConflictDoNothing()
      ).run();
    }
    if (existing && keyOf) {
      let updated = 0;
      for (const r of rows) if (existing.has(keyOf(r))) updated++;
      count(name, "added", rows.length - updated);
      count(name, "updated", updated);
    } else count(name, "added", rows.length);
  }
  const ids = (table: string) =>
    new Set((sqlite.prepare(`SELECT id FROM ${table}`).all() as { id: string }[]).map((r) => r.id));
  const byId = (r: { id?: string }) => r.id as string;

  const startedAt = Date.now();
  const runId = newId(startedAt);
  sqlite.exec("BEGIN");
  try {
    /* ── 1. 会话（只读存档）。作答、错题、结算都可能指向会话，先建；文件已经删了的会话建一个空壳 ── */
    log(`会话 ${chats.length} 个`);
    const sessionIds = ids("sessions");
    const chatRows: (typeof sessions.$inferInsert)[] = [];
    const known = new Set<string>();
    for (const c of chats) {
      known.add(c.id);
      const firstUser = c.messages.find((m) => m.role === "user");
      const subject = classifySubject(
        `${c.title} ${typeof firstUser?.content === "string" ? firstUser.content.slice(0, 500) : ""}`,
      );
      chatRows.push({
        id: c.id,
        title: c.title || "未命名会话",
        subject: subject === "其他" ? null : subject,
        phase: null,
        archivedFrom: "learnharness",
        createdAt: d(ms(c.createdAt)),
        updatedAt: d(ms(c.updatedAt) || ms(c.createdAt)),
        origin: "chats",
        originId: c.id,
      });
    }
    // 别处引用到、但会话文件已经不在的
    const refs = new Map<string, { at: number; title: string }>();
    const ref = (chatId: string | null | undefined, at: number, title = "") => {
      if (!chatId || known.has(chatId)) return;
      const r = refs.get(chatId);
      if (!r) refs.set(chatId, { at, title });
      else {
        r.at = Math.min(r.at, at);
        r.title ||= title;
      }
    };
    for (const e of data.bankLog) ref(e.chatId, ms(e.at));
    for (const r of data.qlog) ref(r.chatId, ms(r.at));
    for (const m of data.mistakes) ref(m.chatId, ms(m.createdAt));
    for (const s of data.settlements) ref(s.chatId, ms(s.at), s.title);
    for (const r of data.reviews) ref(r.chatId, ms(r.createdAt), r.title);
    for (const c of data.coverage) ref(c.chatId, ms(c.at));
    for (const [id, r] of refs)
      chatRows.push({
        id,
        title: r.title || "（LearnHarness 里已删除的会话）",
        subject: null,
        phase: null,
        archivedFrom: "learnharness",
        createdAt: d(r.at),
        updatedAt: d(r.at),
        origin: "chats",
        originId: id,
      });
    await upsert("sessions", sessions, chatRows, sessions.id, sessionIds, byId);
    if (refs.size)
      note(`sessions：${refs.size} 个会话文件已不在，只建了空壳（保留作答和结算的归属）`);

    // 消息、控件、计划图：整组替换
    const chatIds = chats.map((c) => c.id);
    if (chatIds.length) {
      await db.delete(widgets).where(inArray(widgets.sessionId, chatIds)).run();
      await db.delete(messages).where(inArray(messages.sessionId, chatIds)).run();
      await db.delete(plans).where(inArray(plans.sessionId, chatIds)).run();
    }
    for (const c of chats) {
      const conv = convertChat(c, opts.filesDir);
      await upsert(
        "messages",
        messages,
        conv.messages.map((m) => ({
          ...m,
          sessionId: c.id,
          phase: null,
          createdAt: d(m.createdAt),
        })),
        messages.id,
      );
      await upsert(
        "widgets",
        widgets,
        conv.widgets.map((w) => ({
          id: w.id,
          sessionId: c.id,
          messageId: w.messageId,
          kind: w.kind,
          questionId: null,
          payload: w.payload,
          state: w.state,
          status: "expired" as const,
          eventId: null,
          createdAt: d(w.createdAt),
          answeredAt: null,
        })),
        widgets.id,
      );
      const tree = convertTree(c);
      if (tree) {
        const planId = `${c.id}:plan`;
        const at = d(ms(c.updatedAt) || ms(c.createdAt));
        await upsert(
          "plans",
          plans,
          [
            {
              id: planId,
              sessionId: c.id,
              title: c.title,
              active: true,
              createdAt: at,
              updatedAt: at,
            },
          ],
          plans.id,
        );
        await upsert(
          "plan_nodes",
          planNodes,
          tree.nodes.map((n) => ({
            ...n,
            planId,
            detail: null,
            pointIds: null,
            messageId: null,
            doneAt: null,
          })),
          planNodes.id,
        );
        await upsert(
          "plan_edges",
          planEdges,
          tree.edges.map((e) => ({ ...e, planId })),
          [planEdges.planId, planEdges.fromId, planEdges.toId],
        );
      }
    }

    /* ── 2. 材料：英语文章 / 完形原文（bank 的 material + engUnits） ── */
    const units = new Map(data.engUnits.map((u) => [u.id, u]));
    const matRows = new Map<string, typeof materials.$inferInsert>();
    const kindOfPart = (part: string | undefined) =>
      part?.startsWith("Text") ? "阅读" : part || "综合题";
    for (const q of data.bank) {
      if (!q.materialKey) continue;
      const hit = matRows.get(q.materialKey);
      if (hit) {
        if (!hit.body && q.material) hit.body = q.material;
        continue;
      }
      const u = units.get(q.materialKey);
      matRows.set(q.materialKey, {
        id: q.materialKey,
        subject: q.subject,
        key: q.materialKey,
        paper: q.paper || null,
        year: q.year ?? null,
        kind: kindOfPart(q.part),
        body: q.material || "",
        directions: u?.directions || null,
        translation: u?.translation || null,
        vocab: u?.bookVocab ?? null,
        origin: "bank.json",
        originId: q.materialKey,
      });
    }
    for (const u of data.engUnits) {
      if (matRows.has(u.id)) continue;
      matRows.set(u.id, {
        id: u.id,
        subject: "英语",
        key: u.id,
        paper: u.paper || null,
        year: u.year ?? null,
        kind: kindOfPart(u.key),
        body: "",
        directions: u.directions || null,
        translation: u.translation || null,
        vocab: u.bookVocab ?? null,
        origin: "engUnits.json",
        originId: u.id,
      });
    }
    await upsert(
      "materials",
      materials,
      [...matRows.values()],
      materials.id,
      ids("materials"),
      byId,
    );

    /* ── 3. 题库 + 图片 + 归类 + 难度 ── */
    log(`题库 ${data.bank.length} 题`);
    const sm = data.scoreMap;
    const matOrd = new Map<string, number>();
    const bankRows = data.bank.map((q) => {
      let ord: number | null = null;
      if (q.materialKey) {
        ord = matOrd.get(q.materialKey) ?? 0;
        matOrd.set(q.materialKey, ord + 1);
      }
      return {
        id: q.id,
        subject: q.subject,
        source: mapSource(q.source) as (typeof questions.$inferInsert)["source"],
        paper: q.paper || null,
        year: q.year ?? null,
        number: q.number || null,
        part: q.part || null,
        book: q.book || null,
        type: q.type,
        stem: q.stem ?? "",
        options: q.options?.length ? q.options : null,
        answer: q.answer || null,
        analysis: q.analysis || null,
        answerSource: q.answerSource || null,
        analysisSource: q.analysisSource || null,
        score: q.score ?? null,
        materialId: q.materialKey || null,
        materialOrd: ord,
        hasFigure: !!q.hasFigure,
        figureMissing: !!q.figureMissing,
        topics: q.topics ?? [],
        pointsEmpty: !!sm.points[q.id]?.empty,
        sessionId: null,
        packId: null,
        createdAt: d(ms(q.createdAt) || startedAt),
        updatedAt: null,
        origin: "bank.json",
        originId: q.id,
      };
    });
    await upsert("questions", questions, bankRows, questions.id, ids("questions"), byId);
    const bankIds = new Set(data.bank.map((q) => q.id));

    // 图片：复制到 files/questions/（APFS 上是写时复制，不额外占空间）
    const assetRows: (typeof questionAssets.$inferInsert)[] = [];
    let copied = 0;
    const imgDir = join(dataDir, "images");
    if (opts.filesDir) mkdirSync(join(opts.filesDir, "questions"), { recursive: true });
    for (const q of data.bank) {
      const add = (img: string, kind: "page" | "figure", ord: number) => {
        const src = join(imgDir, `${img}.jpg`);
        if (!existsSync(src)) return skip("question_assets", "图片文件不在");
        const rel = `questions/${img}.jpg`;
        if (opts.filesDir) {
          const dst = join(opts.filesDir, rel);
          if (!existsSync(dst) || statSync(dst).size !== statSync(src).size) {
            copyFileSync(src, dst, constants.COPYFILE_FICLONE);
            copied++;
          }
        }
        assetRows.push({
          id: `${q.id}:${img}`,
          questionId: q.id,
          kind,
          path: rel,
          ord,
          width: null,
          height: null,
        });
      };
      q.images?.forEach((img, i) => {
        add(img, "page", i);
      });
      q.figures?.forEach((img, i) => {
        add(img, "figure", i);
      });
    }
    await db
      .delete(questionAssets)
      .where(inArray(questionAssets.questionId, [...bankIds]))
      .run();
    await upsert("question_assets", questionAssets, assetRows, questionAssets.id);
    log(`图片 ${assetRows.length} 张（新复制 ${copied}）`);

    // 归类：计分考点（scoreMap.map → scored）、细知识点（points.tested → tested）、方法（methods → tags）
    const pointRows: (typeof questionPoints.$inferInsert)[] = [];
    const tagRows: (typeof questionTags.$inferInsert)[] = [];
    const smAt = d(ms(sm.at) || startedAt);
    for (const q of data.bank) {
      for (const leaf of new Set(sm.map[q.id] ?? []))
        pointRows.push({ questionId: q.id, pointId: leaf, relation: "scored", at: smAt, by: "ai" });
      const p = sm.points[q.id];
      if (!p) continue;
      const at = d(ms(p.at) || ms(sm.at) || startedAt);
      for (const id of new Set(p.tested ?? []))
        pointRows.push({ questionId: q.id, pointId: id, relation: "tested", at, by: "ai" });
      for (const id of new Set(p.methods ?? []))
        tagRows.push({ questionId: q.id, kind: "method", value: id });
    }
    // 只替换 AI 归的，自己改过的（by = user）保留
    await db
      .delete(questionPoints)
      .where(
        sql`${questionPoints.by} = 'ai' AND ${inArray(questionPoints.questionId, [...bankIds])}`,
      )
      .run();
    await db
      .delete(questionTags)
      .where(
        sql`${questionTags.kind} = 'method' AND ${inArray(questionTags.questionId, [...bankIds])}`,
      )
      .run();
    await upsert("question_points", questionPoints, pointRows, [
      questionPoints.questionId,
      questionPoints.pointId,
      questionPoints.relation,
    ]);
    await upsert("question_tags", questionTags, tagRows, [
      questionTags.questionId,
      questionTags.kind,
      questionTags.value,
    ]);
    const diffAt = d(ms(data.difficulty.at) || startedAt);
    await upsert(
      "question_difficulty",
      questionDifficulty,
      Object.entries(data.difficulty.map ?? {})
        .filter(([qid, level]) => bankIds.has(qid) && level >= 1 && level <= 5)
        .map(([qid, level]) => ({
          questionId: qid,
          level,
          standard: data.difficulty.ver?.[qid] || 1,
          by: "ai" as const,
          at: diffAt,
        })),
      questionDifficulty.questionId,
    );

    /* ── 4. 快练 / 模考（attempts） ── */
    const setRows = data.attempts.map((a) => ({
      id: a.id,
      mode: (CONTEXT_BY_MODE[a.mode as keyof typeof CONTEXT_BY_MODE] ?? "quick") as
        | "quick"
        | "exam"
        | "drill",
      subject: a.subject,
      paper: a.paper || null,
      title: a.title,
      rule: null,
      minutes: a.minutes ?? null,
      inkId: null,
      status: (a.status === "done" ? "submitted" : a.status === "doing" ? "doing" : "abandoned") as
        | "submitted"
        | "doing"
        | "abandoned",
      startedAt: d(ms(a.startedAt)),
      submittedAt: dOrNull(a.finishedAt),
      result:
        a.status === "done"
          ? {
              total: a.total,
              got: a.got,
              elapsedSec: a.elapsedSec,
              unitTimes: a.unitTimes,
              review: a.review,
            }
          : null,
      origin: "attempts.json",
      originId: a.id,
    }));
    await upsert(
      "practice_sets",
      practiceSets,
      setRows,
      practiceSets.id,
      ids("practice_sets"),
      byId,
    );
    await db
      .delete(practiceSetItems)
      .where(
        inArray(
          practiceSetItems.setId,
          data.attempts.map((a) => a.id),
        ),
      )
      .run();
    const itemRows: (typeof practiceSetItems.$inferInsert)[] = [];
    for (const a of data.attempts)
      a.questionIds.forEach((qid, ord) => {
        if (bankIds.has(qid)) itemRows.push({ setId: a.id, ord, questionId: qid });
        else skip("practice_set_items", "题目已不在题库");
      });
    await upsert("practice_set_items", practiceSetItems, itemRows, [
      practiceSetItems.setId,
      practiceSetItems.ord,
    ]);

    /* ── 5. 会话里出的题、不在题库里的错题 → questions（source = 会话） ── */
    const looseQ: (typeof questions.$inferInsert)[] = [];
    const loosePoints: (typeof questionPoints.$inferInsert)[] = [];
    const looseDiff: (typeof questionDifficulty.$inferInsert)[] = [];
    const looseQuestion = (
      id: string,
      origin: string,
      originId: string,
      x: {
        subject: string;
        topic: string;
        question: string;
        options?: { key: string; text: string }[];
        answer?: string;
        chatId: string | null;
        at: number;
        pointIds?: string[];
      },
    ) => {
      looseQ.push({
        id,
        subject: x.subject || "其他",
        source: "会话",
        paper: null,
        year: null,
        number: null,
        part: null,
        book: null,
        type: x.options?.length ? "单选" : "解答",
        stem: x.question ?? "",
        options: x.options?.length ? x.options : null,
        answer: x.answer || null,
        analysis: null,
        answerSource: null,
        analysisSource: null,
        score: null,
        materialId: null,
        materialOrd: null,
        hasFigure: false,
        figureMissing: false,
        topics: x.topic ? [x.topic] : [],
        pointsEmpty: false,
        sessionId: x.chatId,
        packId: null,
        createdAt: d(x.at),
        updatedAt: null,
        origin,
        originId,
      });
      for (const p of new Set(x.pointIds ?? []))
        loosePoints.push({ questionId: id, pointId: p, relation: "tested", at: d(x.at), by: "ai" });
    };
    for (const r of data.qlog)
      looseQuestion(`lh-qlog:${r.id}`, "qlog.json", r.id, {
        ...r,
        at: ms(r.at),
        ...(r.pointIds ? { pointIds: r.pointIds } : {}),
      });
    for (const m of data.mistakes) {
      if (m.bankId && bankIds.has(m.bankId)) continue;
      if (m.bankId) note("mistakes：原题已不在题库，按会话题导入");
      const qid = `lh-mistake:${m.id}`;
      looseQuestion(qid, "mistakes.json", m.id, {
        subject: m.subject,
        topic: m.topic,
        question: m.question,
        options: m.options,
        answer: m.correctAnswer,
        chatId: m.chatId,
        at: ms(m.createdAt),
        ...(m.pointIds ? { pointIds: m.pointIds } : {}),
      });
      if (m.difficulty)
        looseDiff.push({
          questionId: qid,
          level: m.difficulty,
          standard: 1,
          by: "ai",
          at: d(ms(m.createdAt)),
        });
    }
    const corrected = await new SettingsRepo(db).get<Record<string, { status: string }>>(
      TYPO_SETTING,
      {},
    );
    const knownQuestions = ids("questions");
    const incomingLoose = looseQ.filter(
      (q) => !knownQuestions.has(q.id as string) || corrected[q.id as string]?.status !== "fixed",
    );
    await upsert("questions", questions, incomingLoose, questions.id, knownQuestions, byId);
    const looseIds = looseQ.map((q) => q.id as string);
    await db
      .delete(questionPoints)
      .where(sql`${questionPoints.by} = 'ai' AND ${inArray(questionPoints.questionId, looseIds)}`)
      .run();
    await upsert("question_points", questionPoints, loosePoints, [
      questionPoints.questionId,
      questionPoints.pointId,
      questionPoints.relation,
    ]);
    await upsert(
      "question_difficulty",
      questionDifficulty,
      looseDiff,
      questionDifficulty.questionId,
    );

    /* ── 6. 作答事件：先按插件 progress.events() 的顺序写题库题，再写会话题 ── */
    const eventIds = ids("answer_events");
    const evRows: (typeof answerEvents.$inferInsert)[] = [];
    const base = {
      score: null,
      maxScore: null,
      answerText: null,
      answerChoice: null,
      inkId: null,
      photoPath: null,
      feedback: null,
      setId: null,
      sessionId: null,
      messageId: null,
      mistakeId: null,
      durationMs: null,
      difficulty: null,
      pointIds: null,
      note: null,
    };
    const attemptsById = new Map(data.attempts.map((a) => [a.id, a]));
    const bankLogById = new Map(data.bankLog.map((e) => [e.id, e]));
    const mistakeById = new Map(data.mistakes.map((m) => [m.id, m]));
    /** 错题 id → 它那次做错对应的作答事件 */
    const firstEvent = new Map<string, string>();
    const { map } = legacyBankEvents(data);
    for (const [qid, evs] of map) {
      if (!bankIds.has(qid)) {
        for (const _ of evs) skip("answer_events", "题目已不在题库");
        continue;
      }
      for (const e of evs) {
        const f = e.from;
        if (f.kind === "attempt") {
          const a = attemptsById.get(f.attemptId);
          const r = a?.results?.[qid];
          const ans = a?.answers?.[qid];
          const result = resultOf({ correct: e.correct, score: e.score, max: e.max });
          if (!result) {
            skip("answer_events", "快练 / 模考里没判分的题");
            continue;
          }
          evRows.push({
            ...base,
            id: `${f.attemptId}:${qid}`,
            questionId: qid,
            at: d(ms(e.at)),
            result,
            score: e.score,
            maxScore: e.max,
            answerChoice: ans?.choice || null,
            answerText: ans?.text || null,
            feedback: r?.feedback || null,
            note: r?.errorType ? `${r.errorType}：${r.diagnosis ?? ""}` : null,
            context: CONTEXT_BY_MODE[f.mode as keyof typeof CONTEXT_BY_MODE] ?? "quick",
            sourceLabel: SOURCE_BY_MODE[f.mode] ?? "练习",
            setId: f.attemptId,
            origin: "attempts.json",
            originId: `${f.attemptId}:${qid}`,
          });
        } else if (f.kind === "bankLog") {
          const raw = bankLogById.get(f.id);
          const result = resultOf({
            correct: e.correct,
            score: e.score,
            max: e.max,
            hinted: !!e.hinted,
          });
          if (!result) {
            skip("answer_events", "会话里记录的原题没有对错");
            continue;
          }
          evRows.push({
            ...base,
            id: f.id,
            questionId: qid,
            at: d(ms(e.at)),
            result,
            score: e.score,
            maxScore: e.max,
            answerText: raw?.answer || null,
            context: "session",
            sourceLabel: e.source,
            sessionId: e.chatId ?? null,
            difficulty: e.difficulty ?? null,
            pointIds: e.pointIds ?? null,
            origin: "bankLog.json",
            originId: f.id,
          });
        } else if (f.kind === "redo") {
          const m = mistakeById.get(f.mistakeId);
          const h = m?.history[f.index];
          const id = `lh-redo:${f.mistakeId}:${f.index}`;
          evRows.push({
            ...base,
            id,
            questionId: qid,
            at: d(ms(e.at)),
            result: e.correct ? "correct" : "wrong",
            answerText: h?.answer || null,
            feedback: h?.feedback || null,
            context: "redo",
            sourceLabel: "错题重做",
            mistakeId: f.mistakeId,
            origin: "mistakes.json",
            originId: id,
          });
        } else {
          const m = mistakeById.get(f.mistakeId);
          const id = `lh-mistake:${f.mistakeId}`;
          firstEvent.set(f.mistakeId, id);
          evRows.push({
            ...base,
            id,
            questionId: qid,
            at: d(ms(e.at)),
            result: SLIPS.has(e.errorType ?? "") ? "careless" : "wrong",
            answerText: m?.learnerAnswer || null,
            feedback: m?.diagnosis || null,
            context: contextOf(e.source),
            sourceLabel: e.source,
            sessionId: e.chatId ?? null,
            origin: "mistakes.json",
            originId: id,
          });
        }
      }
    }
    // 带题库 id、但这次做错已经有记录（同一会话的 bankLog / 快练交卷时顺带进错题本）的错题：指向那条记录
    for (const m of data.mistakes) {
      if (!m.bankId || !bankIds.has(m.bankId) || firstEvent.has(m.id)) continue;
      const t = ms(m.createdAt);
      const same = (map.get(m.bankId) ?? []).find(
        (e) =>
          e.source !== "错题重做" &&
          e.from.kind !== "mistake" &&
          ((m.chatId && e.chatId === m.chatId) || (t && Math.abs(ms(e.at) - t) < 30 * 60000)),
      );
      const f = same?.from;
      if (f?.kind === "attempt") firstEvent.set(m.id, `${f.attemptId}:${m.bankId}`);
      else if (f?.kind === "bankLog") firstEvent.set(m.id, f.id);
    }
    // 会话里逐题记录的题（qlog）
    for (const r of data.qlog) {
      const result = resultFromLabel(r.result);
      if (!result) {
        skip("answer_events", `会话记录的结果「${r.result}」认不出`);
        continue;
      }
      const exact = Math.abs(RESULT_Q[result] - r.q) < 1e-9;
      evRows.push({
        ...base,
        id: r.id,
        questionId: `lh-qlog:${r.id}`,
        at: d(ms(r.at)),
        result,
        ...(exact ? {} : { score: r.q, maxScore: 1 }),
        context: "session",
        sourceLabel: r.src || "会话",
        sessionId: r.chatId,
        difficulty: r.difficulty ?? null,
        pointIds: r.pointIds ?? null,
        note: r.note || null,
        origin: "qlog.json",
        originId: r.id,
      });
    }
    // 不在题库里的错题：那次做错 + 重做
    for (const m of data.mistakes) {
      if (m.bankId && bankIds.has(m.bankId)) continue;
      const qid = `lh-mistake:${m.id}`;
      const id = `lh-mistake:${m.id}`;
      firstEvent.set(m.id, id);
      evRows.push({
        ...base,
        id,
        questionId: qid,
        at: d(ms(m.createdAt)),
        result: SLIPS.has(m.errorType) ? "careless" : "wrong",
        answerText: m.learnerAnswer || null,
        feedback: m.diagnosis || null,
        context: contextOf(m.source),
        sourceLabel: m.source || "错题本",
        sessionId: m.chatId,
        difficulty: m.difficulty ?? null,
        origin: "mistakes.json",
        originId: id,
      });
      m.history.forEach((h, i) => {
        const ok =
          h.correct === true || h.correct === false
            ? h.correct
            : h.rating
              ? h.rating >= 3
                ? true
                : h.rating === 2
                  ? null
                  : false
              : undefined;
        if (ok === undefined) return;
        const rid = `lh-redo:${m.id}:${i}`;
        evRows.push({
          ...base,
          id: rid,
          questionId: qid,
          at: d(ms(h.at)),
          result: ok === true ? "correct" : ok === false ? "wrong" : "partial",
          ...(ok === null ? { score: 0.5, maxScore: 1 } : {}),
          answerText: h.answer || null,
          feedback: h.feedback || null,
          context: "redo",
          sourceLabel: "错题重做",
          mistakeId: m.id,
          origin: "mistakes.json",
          originId: rid,
        });
      });
    }
    await upsert("answer_events", answerEvents, evRows, answerEvents.id, eventIds, byId);
    log(`作答事件 ${evRows.length} 条`);

    /* ── 7. 错题 + 复习记录 ── */
    const mistakeRows = data.mistakes.map((m) => ({
      id: m.id,
      questionId: m.bankId && bankIds.has(m.bankId) ? m.bankId : `lh-mistake:${m.id}`,
      firstEventId: firstEvent.get(m.id) ?? null,
      topic: m.topic || null,
      learnerAnswer: m.learnerAnswer || null,
      errorType: m.errorType || null,
      source: m.source || null,
      diagnosis: m.diagnosis || null,
      ...fsrsCols(m.card, ms(m.createdAt)),
      archived: !!m.archived,
      stemChecked: !!m.stemChecked,
      optionsChecked: !!m.optionsChecked,
      createdAt: d(ms(m.createdAt)),
      origin: "mistakes.json",
      originId: m.id,
    }));
    // 同一道题只能有一条错题：重复的留最早那条
    const seenQ = new Set<string>();
    const uniqueMistakes = mistakeRows.filter((m) => {
      if (seenQ.has(m.questionId)) {
        skip("mistakes", "同一道题已经有错题");
        return false;
      }
      seenQ.add(m.questionId);
      return true;
    });
    await upsert("mistakes", mistakes, uniqueMistakes, mistakes.id, ids("mistakes"), byId);
    const restoredVariants = restoreMistakeVariants(sqlite, data.mistakes);
    if (restoredVariants) note(`错题：保留 ${restoredVariants} 道题的选择版`);
    const keptMistakes = new Set(uniqueMistakes.map((m) => m.id));
    const writtenEvents = new Set(evRows.map((e) => e.id as string));
    await db
      .delete(mistakeReviews)
      .where(inArray(mistakeReviews.mistakeId, [...keptMistakes]))
      .run();
    const reviewRows: (typeof mistakeReviews.$inferInsert)[] = [];
    for (const m of data.mistakes) {
      if (!keptMistakes.has(m.id)) continue;
      m.history.forEach((h, i) => {
        if (!h.rating) return;
        const ev = `lh-redo:${m.id}:${i}`;
        reviewRows.push({
          id: `lh-review:${m.id}:${i}`,
          mistakeId: m.id,
          eventId: writtenEvents.has(ev) ? ev : null,
          rating: h.rating,
          at: d(ms(h.at)),
        });
      });
    }
    await upsert("mistake_reviews", mistakeReviews, reviewRows, mistakeReviews.id);

    /* ── 8. 结算、覆盖、分数快照 ── */
    await upsert(
      "settlements",
      settlements,
      data.settlements.map((s) => ({
        id: s.id,
        sessionId: s.chatId,
        title: s.title || null,
        subject: s.subject || null,
        by: (s.by === "ai" ? "ai" : "user") as "ai" | "user",
        items: s.items,
        summary: s.summary || null,
        version: s.v ?? 1,
        coversUpTo: d(ms(s.at)),
        settledAt: d(ms(s.settledAt) || ms(s.at)),
        origin: "settlements.json",
        originId: s.id,
      })),
      settlements.id,
      ids("settlements"),
      byId,
    );
    await upsert(
      "coverage",
      coverage,
      data.coverage.map((c) => ({
        id: `lh-cov:${c.pointId}|${c.at}|${c.chatId ?? ""}|${c.bankId ?? ""}`,
        pointId: c.pointId,
        status: c.status,
        question: c.question || null,
        sessionId: c.chatId || null,
        at: d(ms(c.at)),
        origin: "coverage.json",
        originId: `${c.pointId}|${c.at}`,
      })),
      coverage.id,
      ids("coverage"),
      byId,
    );
    await upsert(
      "score_snapshots",
      scoreSnapshots,
      Object.entries(data.scoreHistory.vocab ?? {}).map(([date, value]) => ({
        date,
        scope: "vocab",
        value,
        low: null,
        high: null,
      })),
      [scoreSnapshots.date, scoreSnapshots.scope],
    );

    /* ── 9. 生词本、墨墨 ── */
    await upsert(
      "vocab",
      vocab,
      data.vocab.map((w) => {
        const f = fsrsCols(w.card, ms(w.createdAt));
        return {
          id: w.id,
          word: w.word,
          phonetic: w.phonetic || null,
          pos: w.pos || null,
          meaning: w.meaning || null,
          otherMeanings: w.otherMeanings || null,
          collocations: w.collocations || null,
          contexts: w.contexts ?? [],
          state: f.state,
          due: w.card ? f.due : null,
          stability: w.card ? f.stability : null,
          fsrsDifficulty: w.card ? f.fsrsDifficulty : null,
          reps: f.reps,
          lapses: f.lapses,
          lastReview: f.lastReview,
          lastRating: f.lastRating,
          pushedToMomoAt: null,
          createdAt: d(ms(w.createdAt)),
          origin: "vocab.json",
          originId: w.id,
        };
      }),
      vocab.id,
      ids("vocab"),
      byId,
    );
    // 墨墨的单词状态：整表替换（和每次同步一样）
    await db.delete(momoWords).run();
    await upsert(
      "momo_words",
      momoWords,
      data.momo.words.map((w) => ({
        spelling: w.s,
        firstStudy: dOrNull(w.first),
        lastStudy: dOrNull(w.last),
        nextStudy: dOrNull(w.next),
        lastResponse: w.resp ?? null,
        studyCount: w.n ?? 0,
        sticky: !!w.stick,
      })),
      momoWords.spelling,
    );

    /* ── 10. 今日勾选、学习时长、用量 ── */
    await upsert(
      "daily_done",
      dailyDone,
      Object.entries(data.dailyDone).flatMap(([date, keys]) =>
        (keys ?? []).map((taskKey) => ({ date, taskKey, at: d(Date.parse(`${date}T12:00:00`)) })),
      ),
      [dailyDone.date, dailyDone.taskKey],
    );
    await upsert(
      "activity",
      activity,
      data.activity.map((a) => ({
        id: `lh-activity:${a.at}|${a.subject}|${a.kind}`,
        at: d(ms(a.at)),
        subject: a.subject,
        minutes: a.minutes,
        kind: a.kind,
        origin: "activity.json",
        originId: `${a.at}|${a.subject}|${a.kind}`,
      })),
      activity.id,
      ids("activity"),
      byId,
    );
    const usageFile = join(dataDir, "usage.jsonl");
    if (existsSync(usageFile)) {
      const rows: (typeof modelUsage.$inferInsert)[] = [];
      readFileSync(usageFile, "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (!line.trim()) return;
          try {
            const u = JSON.parse(line) as {
              timestamp: string;
              model?: { provider?: string; id?: string };
              usage?: { input?: number; output?: number; cacheRead?: number };
            };
            rows.push({
              id: `lh-usage:${i}:${u.timestamp}`,
              at: d(ms(u.timestamp)),
              slot: "main",
              provider: u.model?.provider ?? "",
              model: u.model?.id ?? "",
              inputTokens: u.usage?.input ?? 0,
              outputTokens: u.usage?.output ?? 0,
              cachedTokens: u.usage?.cacheRead ?? null,
              sessionId: null,
              jobId: null,
            });
          } catch {
            skip("model_usage", "用量记录有一行读不了");
          }
        });
      await upsert("model_usage", modelUsage, rows, modelUsage.id, ids("model_usage"), byId);
    }
    if (Object.keys(data.exportDrafts).length) note("note_exports：未导出的笔记草稿没有迁移");
    const reviewMistakes = new Map(mistakeRows.map((m) => [m.id, m]));
    await upsert(
      "imported_grading_reports",
      importedGradingReports,
      data.reviews.map((review) => ({
        id: review.id || `lh-review:${review.chatId || review.createdAt}`,
        sessionId: review.chatId || null,
        title: review.title || "讲题",
        subject: review.subject,
        createdAt: d(ms(review.createdAt)),
        items: (review.items ?? []).map((item) => {
          const mistake = item.mistakeId ? reviewMistakes.get(item.mistakeId) : undefined;
          return {
            ...item,
            questionId: mistake?.questionId ?? null,
            note: mistake?.diagnosis || item.errorType || "",
          };
        }),
      })),
      importedGradingReports.id,
      ids("imported_grading_reports"),
      byId,
    );
    if (existsSync(join(dataDir, "pages.json")))
      note(
        "pages：整卷页图（pages.json 和它引用的图片）没有迁移，题目自己的图已经迁了（M4 题库页看原卷时补）",
      );

    /* ── 11. 设置。已经在夕星里设过的不覆盖；墨墨 token 进钥匙串 ── */
    const settingsRepo = new SettingsRepo(db);
    const s = data.settings;
    const setIfAbsent = async (key: string, value: unknown) => {
      if (value == null || value === "") return;
      if ((await settingsRepo.get(key)) !== undefined) return count("settings", "skipped");
      await settingsRepo.set(key, value);
      count("settings", "added");
    };
    await setIfAbsent(SCORE_SETTING_KEYS.examDate, s.examDate);
    await setIfAbsent(
      SCORE_SETTING_KEYS.vocabTarget,
      s.vocabTarget != null ? Number(s.vocabTarget) : null,
    );
    await setIfAbsent("notes.vaultPath", s.vaultPath);
    await setIfAbsent("papers.path", s.papersPath);
    const { momoToken, models: _models, ...rest } = s;
    await settingsRepo.set("learnharness.settings", rest);
    await settingsRepo.set(SCORE_SETTING_KEYS.momoSync, {
      at: ms(data.momo.at) || null,
      checkedAt: ms(data.momo.checkedAt) || null,
      progress: data.momo.progress ?? null,
      error: data.momo.error ?? "",
    });
    if (momoToken) {
      if (opts.saveSecret) {
        await opts.saveSecret("momo.token", String(momoToken));
        count("secrets", "added");
      } else note("secrets：墨墨 token 没有迁移（命令行导入时不碰钥匙串，在设置里重新填）");
    }

    const notes = [...noteCount].map(([m, n]) => (n > 1 ? `${m}（${n} 条）` : m));
    await db
      .insert(importRuns)
      .values({
        id: runId,
        source: "learnharness",
        path: opts.root,
        counts,
        startedAt: d(startedAt),
        finishedAt: d(Date.now()),
        error: notes.length ? notes.join("\n") : null,
      })
      .run();
    sqlite.exec("COMMIT");
    return { runId, counts, notes };
  } catch (err) {
    sqlite.exec("ROLLBACK");
    throw err;
  }
}
