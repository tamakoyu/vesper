/** 笔记库（plan.md 6.2「笔记」）：指向 Obsidian 仓库（设置 notes.vaultPath），读、找、取摘录。整理成笔记见 note-draft.ts。 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { expandHomePath } from "@vesper/core/platform-paths";
import { vaultFile, vaultNotes, vaultRelative } from "./note-files.ts";

export const NOTE_SUBJECTS = ["数学", "408", "英语", "政治"];

/* ───────── 文件 ───────── */

/** 笔记库里的相对路径 → 绝对路径；跑出笔记库、不是 .md 的都不行 */
export function notePath(root: string, rel: string): string {
  const path = vaultRelative(rel);
  return existsSync(root) ? vaultFile(checkVault(root), path) : join(root, path);
}

export const cleanNotePath = (p: string) =>
  `${String(p || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "")
    .replace(/\.md$/i, "")}.md`;

export function checkVault(root: string | undefined): string {
  if (!root) throw new Error("还没设置笔记库位置。去「设置 → 笔记库」选你的 Obsidian 仓库。");
  const path = expandHomePath(root);
  if (!existsSync(path) || !statSync(path).isDirectory())
    throw new Error(`笔记库文件夹不存在：${root}`);
  return realpathSync(path);
}

/** 笔记库里全部 .md（相对路径，按路径排），最多 3000 篇 */
export function listNotes(root: string): string[] {
  const out: string[] = [];
  for (const path of vaultNotes(checkVault(root))) {
    out.push(path);
    if (out.length >= 3000) break;
  }
  return out;
}

export function readNote(root: string, rel: string): string | null {
  const full = notePath(root, rel);
  return existsSync(full) ? readFileSync(full, "utf8") : null;
}

export const hashText = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

/** 位置沿用 JS 字符串的 UTF-16 偏移。先扫完整篇，目录和正文分别翻页。 */
function noteIndex(text: string) {
  const headings = [...text.matchAll(/^ {0,3}(#{1,6})[ \t]+(.+)/gm)].map((m) => ({
    at: m.index,
    title: m[2]?.trim() ?? "",
    depth: m[1]?.length ?? 1,
  }));
  const marks = [...text.matchAll(/★|==[^\n]+?==/g)].map((m) => ({
    at: m.index,
    kind: m[0] === "★" ? "★" : "==",
  }));
  return { headings, marks };
}

const sample = <T>(rows: T[], n: number) =>
  rows.length <= n ? rows : [...rows.slice(0, n - 1), ...rows.slice(-1)];

function positions(text: string, term: string) {
  const hits: number[] = [];
  for (let i = text.indexOf(term); i >= 0; i = text.indexOf(term, i + term.length)) {
    if (term === "定积分" && text[i - 1] === "不") continue;
    hits.push(i);
  }
  return hits;
}

function excerpt(text: string, at: number) {
  return text
    .slice(Math.max(0, at - 24), at + 100)
    .replace(/\s+/g, " ")
    .trim();
}

function preview(text: string, terms: string[]) {
  const { headings, marks } = noteIndex(text);
  const hits = terms.flatMap((t) => sample(positions(text.toLowerCase(), t), 2));
  const chapters = headings.filter((h) =>
    terms.some((t) => positions(h.title.toLowerCase(), t).length),
  );
  // 只保留命中节及其子节的标记。按位置归并，避免每个标记都扫描全文。
  const matched = new Set(chapters);
  let next = 0;
  let depth = 0;
  const relevant = chapters.length
    ? marks.filter((m) => {
        while (next < headings.length) {
          const h = headings[next];
          if (!h || h.at > m.at) break;
          if (h.depth <= depth) depth = 0;
          if (!depth && matched.has(h)) depth = h.depth;
          next++;
        }
        return depth > 0;
      })
    : marks;
  const highlights = sample(relevant, 4);
  return {
    version: hashText(text),
    length: text.length,
    目录: sample(headings, 6).map((h) => [h.at, h.title.slice(0, 48)]),
    命中: sample(chapters, 4).map((h) => [h.at, h.title.slice(0, 48)]),
    重点: highlights.map((m) => [m.at, m.kind, excerpt(text, m.at)]),
    标记总数: marks.length,
    snippet:
      sample([...new Set([...chapters.map((h) => h.at), ...hits])], 3)
        .map((at) => `@${at} ${excerpt(text, at)}`)
        .join("\n") || excerpt(text, 0),
  };
}

/** 搜索全文并按文件名加权。只为前几篇生成目录和摘录。 */
export function searchNotes(root: string, query: string, limit = 10, subject?: string) {
  const terms = [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))];
  if (!terms.length) return [];
  const hits: { path: string; score: number }[] = [];
  let failure: unknown;
  let readable = false;
  const read = (path: string) => {
    try {
      const text = readNote(root, path);
      readable = true;
      return text;
    } catch (err) {
      failure = err;
      return null;
    }
  };
  for (const path of listNotes(root)) {
    const folder = path.split("/")[0] ?? "";
    if (subject && NOTE_SUBJECTS.includes(folder) && folder !== subject) continue;
    const text = (read(path) ?? "").toLowerCase();
    let score = 0;
    for (const term of terms) {
      if (positions(path.toLowerCase(), term).length) score += 6;
      score += Math.min(5, positions(text, term).length);
    }
    if (score) hits.push({ path, score });
  }
  const found = hits
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .flatMap((hit) => {
      const text = read(hit.path);
      return text === null ? [] : [{ ...hit, ...preview(text, terms) }];
    });
  // 个别文件读不了就跳过。全都读不了是故障，不能当成笔记里没有。
  if (failure && !readable) throw failure;
  return found;
}

export interface NoteSelection {
  heading?: string;
  offset?: number;
  version?: string;
  index?: boolean;
  query?: string;
}

export const NOTE_MISS = "【没有结果】笔记里没有找到，按现有材料继续，不要说笔记有记载。";

export function notePage(text: string, a: NoteSelection) {
  if (
    (a.index !== undefined && typeof a.index !== "boolean") ||
    (a.version !== undefined && typeof a.version !== "string")
  )
    return {
      isError: true,
      output: "【参数错误】index 用布尔值，version 用目录给出的版本字符串。",
    };
  const version = hashText(text);
  if (a.version !== undefined && a.version !== version)
    return {
      isError: true,
      output: "【版本过期】笔记已有修改。去掉 version 和旧位置，重新读目录。",
    };
  const offset = a.offset ?? 0;
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > text.length ||
    typeof (a.heading ?? "") !== "string" ||
    typeof (a.query ?? "") !== "string"
  )
    return {
      isError: true,
      output: `【参数错误】标题和关键词用文字，offset 填 0 至 ${text.length} 的整数。`,
    };
  const { headings, marks } = noteIndex(text);
  const matches = a.heading ? headings.filter((h) => h.title === a.heading) : [];
  const miss = () => ({
    output:
      NOTE_MISS +
      (text.length <= 2400
        ? headings.length
          ? `本篇目录：${JSON.stringify(headings.slice(0, 32).map((h) => [h.at, h.title]))}`
          : `本篇开头：${text.slice(0, 300)}`
        : ""),
  });
  if (a.heading && !matches.length) return miss();
  if (matches.length > 1)
    return {
      isError: true,
      output: `【证据不足】同名标题位于 ${matches.slice(0, 10).map((h) => h.at)}。改用 offset 指定位置。`,
    };
  if (a.index) {
    const entries = [
      ...headings.map((h) => [h.at, h.title.slice(0, 100)] as const),
      ...marks.map((m) => [m.at, m.kind] as const),
    ]
      .filter(([at]) => at >= offset)
      .sort((a, b) => a[0] - b[0]);
    return { output: { version, 目录和标记: entries.slice(0, 32), nextOffset: entries[32]?.[0] } };
  }
  const h = matches[0];
  const start = Math.max(offset, h?.at ?? 0);
  const end = (h && headings.find((n) => n.at > h.at && n.depth <= h.depth)?.at) ?? text.length;
  if (start >= end) return { output: "【没有结果】已到末尾，后面没有内容了。" };
  const next = Math.min(start + 2400, end);
  const terms = a.query?.toLowerCase().split(/\s+/).filter(Boolean) ?? [];
  if (terms.length && !terms.some((term) => positions(text.toLowerCase(), term).length))
    return miss();
  if (!h && a.offset === undefined && (terms.length || text.length > 2400))
    return {
      output: {
        ...preview(text, terms),
        续读: "按 heading 或 offset 读取正文，index=true 分页查全部标题和标记，带 version。",
      },
    };
  return {
    output: {
      version,
      offset: start,
      正文: text.slice(start, next),
      nextOffset: next < end ? next : undefined,
    },
  };
}
