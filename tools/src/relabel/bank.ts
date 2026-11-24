/** 从正式库只读取题：题面、附图路径，以及旧归类（只用来按章分批和对照差异）。 */
import type { DatabaseSync } from "node:sqlite";
import { POINT_BY_ID, SYLLABUS_LEAVES } from "@vesper/core";
import { readQuestionKnowledge } from "@vesper/db";
import type { BankItem } from "./core.ts";

export interface LoadedItem extends BankItem {
  chapter: string;
  oldTested: string[];
  oldMethods: string[];
}

const chapterOfLeaf = new Map(SYLLABUS_LEAVES.map((l) => [l.id, [l.subject, ...l.path].join("/")]));

export function chapterOf(pointIds: readonly string[]) {
  const counts = new Map<string, number>();
  for (const id of pointIds) {
    const leaf = POINT_BY_ID.get(id)?.leaf;
    const ch = leaf ? chapterOfLeaf.get(leaf) : undefined;
    if (ch) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "未归类";
}

export function chapters(subject: string) {
  return [
    ...new Set(
      SYLLABUS_LEAVES.filter((l) => l.subject === subject).map(
        (l) => chapterOfLeaf.get(l.id) as string,
      ),
    ),
  ];
}

export function loadBank(main: DatabaseSync, subject: string): LoadedItem[] {
  const old = new Map(readQuestionKnowledge(main, { subject, legacy: true }).map((q) => [q.id, q]));
  const figures = new Map<string, string[]>();
  for (const r of main
    .prepare(
      "SELECT a.question_id, a.path FROM question_assets a JOIN questions q ON q.id = a.question_id WHERE q.subject = ? AND a.kind IN ('figure','option') ORDER BY a.question_id, a.ord",
    )
    .all(subject) as { question_id: string; path: string }[]) {
    figures.set(r.question_id, [...(figures.get(r.question_id) ?? []), r.path]);
  }
  const rows = main
    .prepare(
      "SELECT id, subject, source, paper, book, number, type, stem, options, answer, analysis FROM questions WHERE subject = ? AND source IN ('真题','习题') ORDER BY rowid",
    )
    .all(subject) as unknown as Omit<BankItem, "figures">[];
  return rows.map((r) => {
    const k = old.get(r.id);
    const oldTested = k?.tested ?? [];
    return {
      ...r,
      figures: figures.get(r.id) ?? [],
      chapter: chapterOf(oldTested.length ? oldTested : (k?.suggested ?? [])),
      oldTested,
      oldMethods: k?.methods ?? [],
    };
  });
}
