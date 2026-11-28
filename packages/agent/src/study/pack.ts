/**
 * 题库包：把题库（题目、材料、图片、按小问的标注、改编出处）打成一个 .vpack（zip），别人一键导入。
 * 只打包题库，不含作答记录、错题、生词、设置这些个人数据。
 *
 * 往返规则：
 * - 题目按「来源 + 卷 / 书 + 题号」对上（真题：科目|卷|部分|题号；习题：科目|书|题号；其他：原 id），已有的题不改题面。
 * - 标注：本机有已复核小问的题保留本机的；否则用包里的（包里的复核状态原样带过来）。
 * - 改编题带着改编出处（adapted_from），原题 id 换成包里的题号键，导入后再换回本机的 id。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { newId } from "@vesper/core";
import { readZip, writeZip, type ZipEntry } from "./zip.ts";

export const PACK_FORMAT = "vesper-bank-pack";
export const PACK_VERSION = 1;

type Row = Record<string, unknown>;

interface PackQuestion {
  key: string;
  subject: string;
  source: string;
  paper: string | null;
  year: number | null;
  number: string | null;
  part: string | null;
  book: string | null;
  type: string;
  stem: string;
  options: unknown;
  answer: string | null;
  analysis: string | null;
  answerSource: string | null;
  analysisSource: string | null;
  score: number | null;
  material: string | null;
  materialOrd: number | null;
  hasFigure: boolean;
  figureMissing: boolean;
  topics: unknown;
  pointsEmpty: boolean;
  adaptedFrom: { source: string; originalKey?: string; change?: string } | null;
  labels: Row[];
  points: { pointId: string; relation: string; by: string }[];
  tags: { kind: string; value: string }[];
  difficulty: { level: number; standard: number; by: string } | null;
  assets: {
    kind: string;
    file: string;
    ord: number;
    width: number | null;
    height: number | null;
  }[];
}

interface PackFile {
  format: string;
  version: number;
  name: string;
  createdAt: number;
  subjects: string[];
  counts: { questions: number; labels: number; adapted: number; images: number };
  materials: Row[];
  questions: PackQuestion[];
}

const parse = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : (v ?? null));

/** 题目在包里的键：同一道真题 / 习题在两台机器上对得上 */
export function questionKey(q: {
  id: string;
  source: string;
  subject: string;
  paper: string | null;
  part: string | null;
  number: string | null;
  book: string | null;
}) {
  if (q.source === "真题" && q.paper && q.number)
    return `真题|${q.subject}|${q.paper}|${q.part ?? ""}|${q.number}`;
  // 习题书的题号常按章重来（张宇 1000 题每章都从 1 开始），章节在 paper 里，要一起算进键
  if (q.source === "习题" && q.book && q.number)
    return `习题|${q.subject}|${q.book}|${q.paper ?? ""}|${q.number}`;
  return `id|${q.id}`;
}

export interface ExportOptions {
  subjects: string[];
  labels: boolean;
  adapted: boolean;
}

export function exportPack(sqlite: DatabaseSync, filesDir: string | undefined, o: ExportOptions) {
  if (!o.subjects.length) throw new Error("至少选一科");
  const subj = JSON.stringify(o.subjects);
  const rows = sqlite
    .prepare(
      `SELECT q.*, m.key m_key FROM questions q LEFT JOIN materials m ON m.id = q.material_id
        WHERE q.subject IN (SELECT value FROM json_each(?))
          AND (q.source IN ('真题','习题','自编','AI 生成') OR (? AND q.adapted_from IS NOT NULL))
        ORDER BY q.rowid`,
    )
    .all(subj, o.adapted ? 1 : 0) as Row[];
  const keyById = new Map<string, string>();
  const keyOf = (r: Row) =>
    questionKey({
      id: String(r.id),
      source: String(r.source),
      subject: String(r.subject),
      paper: (r.paper as string) ?? null,
      part: (r.part as string) ?? null,
      number: (r.number as string) ?? null,
      book: (r.book as string) ?? null,
    });
  for (const r of rows) keyById.set(String(r.id), keyOf(r));
  // 改编题引用的原题不在这次导出的范围里时，用库里查到的键
  const keyOfId = (id: string) => {
    const hit = keyById.get(id);
    if (hit) return hit;
    const r = sqlite.prepare("SELECT * FROM questions WHERE id = ?").get(id) as Row | undefined;
    return r ? keyOf(r) : undefined;
  };
  const entries: ZipEntry[] = [];
  const images = new Set<string>();
  let labels = 0;
  let adapted = 0;
  const questions = rows.map((r): PackQuestion => {
    const id = String(r.id);
    const ls = o.labels
      ? (sqlite
          .prepare(
            "SELECT part, ord, tested, methods, pattern, pattern_id, evidence, status, reason, version, model, at FROM question_labels WHERE question_id = ? ORDER BY ord",
          )
          .all(id) as Row[])
      : [];
    labels += ls.length;
    const af = parse(r.adapted_from) as PackQuestion["adaptedFrom"] & { originalId?: string };
    if (af) adapted++;
    const assets = (
      sqlite
        .prepare(
          "SELECT kind, path, ord, width, height FROM question_assets WHERE question_id = ? ORDER BY ord",
        )
        .all(id) as Row[]
    ).flatMap((a) => {
      const rel = String(a.path);
      const full = filesDir ? join(filesDir, rel) : "";
      if (!full || !existsSync(full)) return [];
      const file = `images/${basename(rel)}`;
      if (!images.has(file)) {
        images.add(file);
        entries.push({ name: file, data: readFileSync(full) });
      }
      return [
        {
          kind: String(a.kind),
          file,
          ord: Number(a.ord),
          width: (a.width as number) ?? null,
          height: (a.height as number) ?? null,
        },
      ];
    });
    const d = sqlite
      .prepare("SELECT level, standard, by FROM question_difficulty WHERE question_id = ?")
      .get(id) as { level: number; standard: number; by: string } | undefined;
    return {
      key: keyById.get(id) as string,
      subject: String(r.subject),
      source: String(r.source),
      paper: (r.paper as string) ?? null,
      year: (r.year as number) ?? null,
      number: (r.number as string) ?? null,
      part: (r.part as string) ?? null,
      book: (r.book as string) ?? null,
      type: String(r.type),
      stem: String(r.stem),
      options: parse(r.options),
      answer: (r.answer as string) ?? null,
      analysis: (r.analysis as string) ?? null,
      answerSource: (r.answer_source as string) ?? null,
      analysisSource: (r.analysis_source as string) ?? null,
      score: (r.score as number) ?? null,
      material: (r.m_key as string) ?? null,
      materialOrd: (r.material_ord as number) ?? null,
      hasFigure: !!r.has_figure,
      figureMissing: !!r.figure_missing,
      topics: parse(r.topics),
      pointsEmpty: !!r.points_empty,
      adaptedFrom: af
        ? {
            source: af.source,
            ...(af.originalId && keyOfId(af.originalId)
              ? { originalKey: keyOfId(af.originalId) as string }
              : {}),
            ...(af.change ? { change: af.change } : {}),
          }
        : null,
      labels: ls,
      points: o.labels
        ? (sqlite
            .prepare(
              "SELECT point_id pointId, relation, by FROM question_points WHERE question_id = ?",
            )
            .all(id) as PackQuestion["points"])
        : [],
      tags: o.labels
        ? (sqlite
            .prepare("SELECT kind, value FROM question_tags WHERE question_id = ?")
            .all(id) as PackQuestion["tags"])
        : [],
      difficulty: d ?? null,
      assets,
    };
  });
  const usedMaterials = new Set(questions.map((q) => q.material).filter(Boolean));
  const materials = (
    sqlite
      .prepare(
        "SELECT subject, key, paper, year, kind, body, directions, translation, vocab FROM materials WHERE subject IN (SELECT value FROM json_each(?))",
      )
      .all(subj) as Row[]
  ).filter((m) => usedMaterials.has(String(m.key)));
  const now = Date.now();
  const pack: PackFile = {
    format: PACK_FORMAT,
    version: PACK_VERSION,
    name: `${o.subjects.join(" + ")} 题库`,
    createdAt: now,
    subjects: o.subjects,
    counts: { questions: questions.length, labels, adapted, images: images.size },
    materials,
    questions,
  };
  entries.unshift({
    name: "pack.json",
    data: Buffer.from(JSON.stringify(pack), "utf8"),
    compress: true,
  });
  return { data: writeZip(entries, new Date(now)), counts: pack.counts };
}

function openPack(buf: Buffer) {
  const zip = readZip(buf);
  const name = [...zip.keys()].find((k) => k === "pack.json" || k.endsWith("/pack.json"));
  if (!name) throw new Error("zip 里没有 pack.json，不是题库包");
  const prefix = name.slice(0, -"pack.json".length);
  const pack = JSON.parse((zip.get(name) as () => Buffer)().toString("utf8")) as PackFile;
  if (pack.format !== PACK_FORMAT || !Array.isArray(pack.questions))
    throw new Error("不是夕星的题库包");
  if (pack.version > PACK_VERSION) throw new Error("这个题库包是更新版本的夕星导出的，先升级夕星");
  return { pack, file: (f: string) => zip.get(prefix + f)?.() ?? null };
}

/** 本机题目的键 → id */
function localKeys(sqlite: DatabaseSync, subjects: string[]) {
  const map = new Map<string, string>();
  for (const r of sqlite
    .prepare(
      "SELECT id, source, subject, paper, part, number, book, origin, origin_id FROM questions WHERE subject IN (SELECT value FROM json_each(?))",
    )
    .all(JSON.stringify(subjects)) as Row[]) {
    map.set(
      questionKey({
        id: String(r.id),
        source: String(r.source),
        subject: String(r.subject),
        paper: (r.paper as string) ?? null,
        part: (r.part as string) ?? null,
        number: (r.number as string) ?? null,
        book: (r.book as string) ?? null,
      }),
      String(r.id),
    );
    if (r.origin === "pack" && r.origin_id) map.set(String(r.origin_id), String(r.id));
  }
  return map;
}

export interface PackPreview {
  name: string;
  createdAt: number;
  subjects: string[];
  questions: number;
  subjectCounts: Record<string, number>;
  added: number;
  existing: number;
  labels: number;
  /** 本机有已复核小问、导入时保留本机标注的题 */
  keepReviewed: number;
  adapted: number;
  images: number;
}

export function previewPack(sqlite: DatabaseSync, buf: Buffer): PackPreview {
  const { pack } = openPack(buf);
  const local = localKeys(sqlite, pack.subjects);
  const reviewed = new Set(
    (
      sqlite
        .prepare("SELECT DISTINCT question_id q FROM question_labels WHERE status = '已复核'")
        .all() as { q: string }[]
    ).map((r) => r.q),
  );
  let existing = 0;
  let keep = 0;
  const subjectCounts = new Map<string, number>();
  for (const q of pack.questions) {
    subjectCounts.set(q.subject, (subjectCounts.get(q.subject) ?? 0) + 1);
    const id = local.get(q.key);
    if (id) {
      existing++;
      if (q.labels.length && reviewed.has(id)) keep++;
    }
  }
  return {
    name: pack.name,
    createdAt: pack.createdAt,
    subjects: pack.subjects,
    questions: pack.questions.length,
    subjectCounts: Object.fromEntries(subjectCounts),
    added: pack.questions.length - existing,
    existing,
    labels: pack.counts.labels,
    keepReviewed: keep,
    adapted: pack.counts.adapted,
    images: pack.counts.images,
  };
}

export function importPack(
  sqlite: DatabaseSync,
  filesDir: string | undefined,
  buf: Buffer,
  now = Date.now(),
) {
  const { pack, file } = openPack(buf);
  const local = localKeys(sqlite, pack.subjects);
  const packId = `pack-${now.toString(36)}`;
  const counts = { added: 0, existing: 0, labels: 0, keepReviewed: 0, images: 0, adapted: 0 };
  const run = (sql: string, ...args: (string | number | null)[]) =>
    sqlite.prepare(sql).run(...args);
  sqlite.exec("BEGIN IMMEDIATE");
  try {
    const materialId = new Map<string, string>();
    for (const m of pack.materials) {
      const hit = sqlite
        .prepare("SELECT id FROM materials WHERE subject = ? AND key = ?")
        .get(String(m.subject), String(m.key)) as { id: string } | undefined;
      const id = hit?.id ?? newId(now);
      if (!hit)
        run(
          "INSERT INTO materials (id, subject, key, paper, year, kind, body, directions, translation, vocab, origin, origin_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
          id,
          String(m.subject),
          String(m.key),
          (m.paper as string) ?? null,
          (m.year as number) ?? null,
          String(m.kind),
          String(m.body),
          (m.directions as string) ?? null,
          (m.translation as string) ?? null,
          m.vocab == null ? null : typeof m.vocab === "string" ? m.vocab : JSON.stringify(m.vocab),
          "pack",
          `${String(m.subject)}|${String(m.key)}`,
        );
      materialId.set(String(m.key), id);
    }
    const idOfKey = new Map<string, string>();
    const fresh = new Set<string>();
    for (const q of pack.questions) {
      let id = local.get(q.key);
      if (id) counts.existing++;
      else {
        id = newId(now);
        fresh.add(id);
        counts.added++;
        run(
          `INSERT INTO questions (id, subject, source, paper, year, number, part, book, type, stem, options, answer, analysis,
             answer_source, analysis_source, score, material_id, material_ord, has_figure, figure_missing, topics, points_empty,
             pack_id, created_at, origin, origin_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          id,
          q.subject,
          q.source,
          q.paper,
          q.year,
          q.number,
          q.part,
          q.book,
          q.type,
          q.stem,
          q.options == null ? null : JSON.stringify(q.options),
          q.answer,
          q.analysis,
          q.answerSource,
          q.analysisSource,
          q.score,
          q.material ? (materialId.get(q.material) ?? null) : null,
          q.materialOrd,
          q.hasFigure ? 1 : 0,
          q.figureMissing ? 1 : 0,
          q.topics == null ? null : JSON.stringify(q.topics),
          q.pointsEmpty ? 1 : 0,
          packId,
          now,
          "pack",
          q.key,
        );
        for (const a of q.assets) {
          const data = file(a.file);
          if (!data || !filesDir) continue;
          const rel = `questions/${newId(now)}${extname(a.file) || ".jpg"}`;
          mkdirSync(join(filesDir, "questions"), { recursive: true });
          writeFileSync(join(filesDir, rel), data);
          counts.images++;
          run(
            "INSERT INTO question_assets (id, question_id, kind, path, ord, width, height) VALUES (?,?,?,?,?,?,?)",
            newId(now),
            id,
            a.kind,
            rel,
            a.ord,
            a.width,
            a.height,
          );
        }
        if (q.difficulty)
          run(
            "INSERT OR IGNORE INTO question_difficulty (question_id, level, standard, by, at) VALUES (?,?,?,?,?)",
            id,
            q.difficulty.level,
            q.difficulty.standard,
            q.difficulty.by,
            now,
          );
      }
      idOfKey.set(q.key, id);
      // 标注：本机复核过的不动，其余换成包里的
      if (q.labels.length) {
        const reviewed = sqlite
          .prepare("SELECT 1 FROM question_labels WHERE question_id = ? AND status = '已复核'")
          .get(id);
        if (reviewed) counts.keepReviewed++;
        else {
          run("DELETE FROM question_labels WHERE question_id = ?", id);
          for (const l of q.labels) {
            run(
              "INSERT INTO question_labels (question_id, part, ord, tested, methods, pattern, pattern_id, evidence, status, reason, version, model, at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
              id,
              String(l.part),
              Number(l.ord ?? 0),
              typeof l.tested === "string" ? l.tested : JSON.stringify(l.tested ?? []),
              typeof l.methods === "string" ? l.methods : JSON.stringify(l.methods ?? []),
              (l.pattern as string) ?? null,
              (l.pattern_id as string) ?? null,
              (l.evidence as string) ?? null,
              String(l.status ?? "草稿"),
              (l.reason as string) ?? null,
              Number(l.version ?? 1),
              (l.model as string) ?? null,
              Number(l.at ?? now),
            );
            counts.labels++;
          }
        }
      }
      for (const p of q.points)
        run(
          "INSERT OR IGNORE INTO question_points (question_id, point_id, relation, at, by) VALUES (?,?,?,?,?)",
          id,
          p.pointId,
          p.relation,
          now,
          p.by === "user" ? "user" : "pack",
        );
      for (const t of q.tags)
        run(
          "INSERT OR IGNORE INTO question_tags (question_id, kind, value) VALUES (?,?,?)",
          id,
          t.kind,
          t.value,
        );
    }
    // 改编出处最后写：原题可能在包里排在后面
    for (const q of pack.questions) {
      if (!q.adaptedFrom) continue;
      const id = idOfKey.get(q.key) as string;
      const cur = sqlite.prepare("SELECT adapted_from FROM questions WHERE id = ?").get(id) as {
        adapted_from: string | null;
      };
      if (cur.adapted_from && !fresh.has(id)) continue;
      const originalId = q.adaptedFrom.originalKey
        ? (idOfKey.get(q.adaptedFrom.originalKey) ?? local.get(q.adaptedFrom.originalKey))
        : undefined;
      run(
        "UPDATE questions SET adapted_from = ? WHERE id = ?",
        JSON.stringify({
          source: q.adaptedFrom.source,
          ...(originalId ? { originalId } : {}),
          ...(q.adaptedFrom.change ? { change: q.adaptedFrom.change } : {}),
        }),
        id,
      );
      counts.adapted++;
    }
    sqlite.exec("COMMIT");
  } catch (err) {
    sqlite.exec("ROLLBACK");
    throw err;
  }
  return { packId, ...counts };
}

/** 撤销一次导入：删掉这次新加的题（已有的题、改过的标注不回滚；导入前已整库备份） */
export function removeImported(sqlite: DatabaseSync, packId: string) {
  const ids = (
    sqlite.prepare("SELECT id FROM questions WHERE pack_id = ?").all(packId) as { id: string }[]
  ).map((r) => r.id);
  const used = sqlite.prepare("SELECT 1 FROM answer_events WHERE question_id = ? LIMIT 1");
  let removed = 0;
  sqlite.exec("BEGIN IMMEDIATE");
  try {
    for (const id of ids) {
      if (used.get(id)) continue;
      sqlite.prepare("DELETE FROM questions WHERE id = ?").run(id);
      removed++;
    }
    sqlite.exec("COMMIT");
  } catch (err) {
    sqlite.exec("ROLLBACK");
    throw err;
  }
  return removed;
}
