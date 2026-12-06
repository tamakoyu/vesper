import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { TypoSelection } from "@vesper/agent";
import { bankQuestionTitle } from "@vesper/core";

type Field = TypoSelection["field"];
type Status = "active" | "undone" | "changed" | "deleted";
type Change = { field: Field; before: string | null; after: string | null };
type Fix = Change & { fixId: string; questionId: string; at: number; reason: string };
export type AiFixEntry = Fix & { title: string; status: Status };

type TextField = "stem" | "answer" | "analysis";
type Snapshot = Record<TextField | "options", string | null>;
type CurrentQuestion = Snapshot & Parameters<typeof bankQuestionTitle>[0];
const TEXT_FIELDS = ["stem", "answer", "analysis"] as const;
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const nullableText = (value: unknown): value is string | null =>
  value === null || typeof value === "string";
const snapshot = (value: unknown): value is Snapshot =>
  record(value) &&
  typeof value.stem === "string" &&
  nullableText(value.answer) &&
  nullableText(value.analysis) &&
  nullableText(value.options);

function optionTexts(value: string | null) {
  if (value === null) return new Map<string, string>();
  try {
    const options: unknown = JSON.parse(value);
    if (!Array.isArray(options)) return null;
    const texts = new Map<string, string>();
    for (const option of options as unknown[]) {
      if (
        !record(option) ||
        typeof option.key !== "string" ||
        !option.key ||
        typeof option.text !== "string" ||
        texts.has(option.key)
      )
        return null;
      texts.set(option.key, option.text);
    }
    return texts;
  } catch {
    return null;
  }
}

function findChange(before: Snapshot, after: Snapshot): Change | undefined {
  const changes: Change[] = [];
  for (const field of TEXT_FIELDS) {
    if (before[field] !== after[field])
      changes.push({ field, before: before[field], after: after[field] });
  }
  // fixTypo 保存的是整组选项的 JSON 字符串，H9d 一次只改其中一项的正文。
  if (before.options !== after.options) {
    const oldOptions = optionTexts(before.options);
    const newOptions = optionTexts(after.options);
    if (!oldOptions || !newOptions || oldOptions.size !== newOptions.size) return;
    for (const [key, text] of oldOptions) {
      const fixed = newOptions.get(key);
      if (fixed === undefined) return;
      if (fixed !== text) changes.push({ field: `options.${key}`, before: text, after: fixed });
    }
  }
  if (changes.length === 1) return changes[0];
}

function parseFix(line: string): Fix | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return;
  }
  if (
    !record(value) ||
    value.source !== "ai" ||
    typeof value.fixId !== "string" ||
    !value.fixId ||
    typeof value.questionId !== "string" ||
    !value.questionId ||
    typeof value.at !== "number" ||
    !Number.isFinite(new Date(value.at).getTime()) ||
    typeof value.reason !== "string" ||
    !snapshot(value.before) ||
    !snapshot(value.after)
  )
    return;

  const change = findChange(value.before, value.after);
  if (change) {
    const { fixId, questionId, at, reason } = value;
    return { fixId, questionId, at, reason, ...change };
  }
}

function statusOf(question: CurrentQuestion | null, fix: Fix): Status {
  if (!question) return "deleted";
  const { field } = fix;
  const current =
    field === "stem" || field === "answer" || field === "analysis"
      ? question[field]
      : optionTexts(question.options)?.get(field.slice("options.".length));
  if (current === fix.after) return "active";
  if (current === fix.before) return "undone";
  return "changed";
}

export async function readAiFixes(sqlite: DatabaseSync, dataDir: string | undefined) {
  if (!dataDir) return [];
  let raw: string;
  try {
    raw = await readFile(join(dataDir, "relabel", "typo-fixes.jsonl"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }

  const readQuestion = sqlite.prepare(
    "SELECT id, source, paper, book, number, stem, answer, analysis, options FROM questions WHERE id = ?",
  );
  const questions = new Map<string, CurrentQuestion | null>();
  const fixes: AiFixEntry[] = [];
  // 同一毫秒的记录按写入顺序倒排。
  for (const line of raw.split("\n").reverse()) {
    if (!line.trim()) continue;
    const fix = parseFix(line);
    if (!fix) continue;
    const { questionId } = fix;
    let question = questions.get(questionId);
    if (question === undefined) {
      question = (readQuestion.get(questionId) as CurrentQuestion | undefined) ?? null;
      questions.set(questionId, question);
    }
    fixes.push({
      ...fix,
      title: question ? bankQuestionTitle(question) : questionId,
      status: statusOf(question, fix),
    });
  }
  return fixes.sort((a, b) => b.at - a.at);
}
