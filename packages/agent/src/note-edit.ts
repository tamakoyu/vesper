/** 所有定位都在只统一换行的原文上完成。拼草稿时再换回原文件的偏移。 */
import { isNoteFigure, noteResolver, parseWikiLinks, splitNoteSource } from "@vesper/core";
import { estimateContext } from "../../models/src/usage.ts";
import { cleanNotePath } from "./notes.ts";
import type { NoteDraft } from "./types.ts";

// 用量统计对系统消息逐行向上取整，普通用户消息另计 4 token 的消息头。
export function systemTokens(systemPrompt: string) {
  return estimateContext({ messages: [], systemPrompt }, "notes").system;
}
export function tokens(content: string) {
  return (
    estimateContext({ messages: [{ role: "user", content, timestamp: 0 }] }, "notes").current - 4
  );
}
const lf = (s: string) => s.replace(/\r\n?/g, "\n");
type Range = { start: number; end: number };
type Pair = { before: string; after: string };
export type Output = { path: string; mode: "FILE" | "EDIT"; body: string };

function fenceAfter(line: string, fence: string) {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match?.[1]) return fence;
  if (!fence) return match[1];
  return match[1].startsWith(fence) && !match[2]?.trim() ? "" : fence;
}

/** 替换组可以只截代码块的一半，围栏没闭合时看上一行是不是刚结束一组。 */
const closedPair = (lines: string[], mode: Output["mode"]) =>
  mode === "EDIT" && lines.findLast((x) => x.trim()) === ">>>>>>>";

/**
 * 先只认围栏外独占一行的控制行，代码块里写着同样的字也不会误认。
 * 没解析出来的再放宽：替换组常常只截代码块的一半，围栏不成对。缺 END 的整篇作废。
 */
export function outputs(raw: string) {
  const strict = parseOutputs(raw, false);
  return [
    ...strict,
    ...parseOutputs(raw, true).filter((x) => !strict.some((y) => y.path === x.path)),
  ];
}

function parseOutputs(raw: string, loose: boolean) {
  const result: Output[] = [];
  let current: Output | undefined;
  let fence = "";
  let lines: string[] = [];
  for (const line of lf(raw).split("\n")) {
    const m = !fence && /^=== (FILE|EDIT):[ \t]*(.+?)[ \t]*===[ \t]*$/.exec(line);
    if (m) {
      // 前一篇缺 END 时不能把下一篇一起吞进正文。
      lines = [];
      current = {
        mode: m[1] === "EDIT" ? "EDIT" : "FILE",
        path: cleanNotePath(m[2] ?? ""),
        body: "",
      };
    } else if (!current) continue;
    else if (line === "=== END ===" && (!fence || (loose && closedPair(lines, current.mode)))) {
      result.push({ ...current, body: lines.join("\n") });
      lines = [];
      fence = "";
      current = undefined;
    } else {
      fence = fenceAfter(line, fence);
      lines.push(line);
    }
  }
  return result;
}

/**
 * 只写一篇新笔记、回复已经写完，却没按格式来时，把正文救回来：漏了 END、代码块没闭合、直接给了正文。
 * 直接给正文的要以标题或属性开头，免得把拒答和闲聊当成笔记。调用方要先确认不是被截断的。
 */
export function rescueNew(raw: string): (Output & { warn: string }) | null {
  let lines = lf(raw).trim().split("\n");
  if (
    /^(`{3,}|~{3,})(?:markdown|md)?\s*$/i.test(lines[0] ?? "") &&
    lines.at(-1) === lines[0]?.match(/^[`~]+/)?.[0]
  )
    lines = lines.slice(1, -1);
  const heads = lines.flatMap((line, i) => {
    const m = /^=== (?:FILE|EDIT):[ \t]*(.+?)[ \t]*===[ \t]*$/.exec(line);
    return m ? [{ i, path: cleanNotePath(m[1] ?? "") }] : [];
  });
  if (heads.length > 1) return null;
  const head = heads[0];
  if (head) lines = lines.slice(head.i + 1);
  const end = lines.findLastIndex((line) => /^=== *END *===\s*$/.test(line));
  if (end >= 0) lines = lines.slice(0, end);
  const body = lines.join("\n").trim();
  if (!body || /^<<<<<<< /m.test(body)) return null;
  if (!head && !/^\uFEFF?(?:---\n|#{1,6}[ \t])/.test(body)) return null;
  let fence = "";
  for (const line of lines) fence = fenceAfter(line, fence);
  return {
    path: head?.path ?? "",
    mode: "FILE",
    body: fence ? `${body}\n${fence}` : body,
    warn: fence
      ? "有个代码块没写结尾，已经补上，请核对"
      : end < 0
        ? "模型漏写了结束标记，请核对结尾是否完整"
        : "",
  };
}

/** 正在写的一行去掉列表、引用、表格和高亮记号。公式没写完整或没有文字的不显示。 */
function readable(line: string) {
  let text = line.trim();
  if (text.startsWith("|"))
    text = text
      .split(/(?<!\\)\|/)
      .map((cell) => cell.trim())
      .filter(Boolean)
      .join(" · ")
      .replace(/\\\|/g, "|");
  text = text
    .replace(/^(?:>\s*)+/, "")
    .replace(/^\[![^\]]*\][+-]?\s*/, "")
    .replace(/^(?:#{1,6}|[-*+]|\d+[.)])\s+/, "")
    .replace(/==/g, "");
  const closed = (text.match(/(?<!\\)\$/g)?.length ?? 0) % 2 === 0;
  return closed && /\p{Script=Han}/u.test(text) ? text : "";
}

/**
 * 还没收完的输出写到哪了：每篇写出的新内容字数，和最近写完的一行。
 * 只用来显示进度，修改组里照抄的原文不计字；真正的解析仍由 outputs 在收完后做。
 */
export function writtenSoFar(raw: string) {
  const files: { path: string; chars: number; done: boolean }[] = [];
  let line = "";
  let counting = false;
  const lines = lf(raw).split("\n");
  const last = lines.pop() ?? "";
  for (const text of lines) {
    const head = /^=== (FILE|EDIT):[ \t]*(.+?)[ \t]*===[ \t]*$/.exec(text);
    if (head) {
      const previous = files.at(-1);
      if (previous) previous.done = true;
      files.push({ path: cleanNotePath(head[2] ?? ""), chars: 0, done: false });
      counting = head[1] === "FILE";
      line = "";
      continue;
    }
    const file = files.at(-1);
    if (!file || file.done) continue;
    if (text === "=== END ===") file.done = true;
    else if (text === "<<<<<<< 原文" || text === ">>>>>>>") counting = false;
    else if (text === "======= 替换") counting = true;
    else if (counting) {
      file.chars += text.replace(/\s/g, "").length;
      line = readable(text) || line;
    }
  }
  const file = files.at(-1);
  if (file && !file.done) {
    if (last === "=== END ===") file.done = true;
    // 末行可能是还没收完的控制行，先不计字
    else if (counting && !/^[=<>]/.test(last)) file.chars += last.replace(/\s/g, "").length;
  }
  return { files, line };
}

function pairs(body: string) {
  try {
    return parsePairs(body, false);
  } catch {
    return parsePairs(body, true);
  }
}

function parsePairs(body: string, loose: boolean) {
  const edits: Pair[] = [];
  let lines: string[] | undefined;
  let fence = "";
  let named: number[] = [];
  let bare: number[] = [];
  for (const line of body.split("\n")) {
    if (!lines) {
      if (!line.trim()) continue;
      if (line !== "<<<<<<< 原文") throw Error("格式不对，请用 <<<<<<< 原文 开始每组替换");
      lines = [];
      named = [];
      bare = [];
    } else if (line === ">>>>>>>" && (!fence || (loose && named.length === 1))) {
      const split = named.length ? named : bare;
      if (split.length !== 1 || !split[0]) throw Error("原文为空或分隔行不明确，请用 ======= 替换");
      edits.push({
        before: lines.slice(0, split[0]).join("\n"),
        after: lines.slice(split[0] + 1).join("\n"),
      });
      lines = undefined;
      fence = "";
    } else {
      if (!fence && line === "<<<<<<< 原文") throw Error("上一组替换没有结束");
      const split = line === "======= 替换" && (!fence || (loose && !named.length));
      if (split) named.push(lines.length);
      if (!fence && line === "=======") bare.push(lines.length);
      // 分隔行之后是另一段文字，前半段没闭合的围栏不带过去。
      fence = split && loose ? "" : fenceAfter(line, fence);
      lines.push(line);
    }
  }
  if (lines || !edits.length) throw Error("替换格式不完整");
  return edits;
}

type Line = Range & { text: string; section: string; heading: boolean; code: boolean };
export function sourceOf(raw: string) {
  const text = lf(raw);
  const prefix = splitNoteSource(text).prefix.length;
  const lines: Line[] = [];
  const stack: { depth: number; name: string }[] = [];
  let fence = "";
  let start = 0;
  for (const value of text.split("\n")) {
    const end = start + value.length;
    const wasCode = !!fence;
    if (start >= prefix || prefix === 1) fence = fenceAfter(value, fence);
    const code = wasCode || !!fence || end < prefix;
    const m = code ? null : /^\uFEFF? {0,3}(#{1,6})[ \t]+(.+)/.exec(value);
    if (m?.[1] && m[2]) {
      const depth = m[1].length;
      while ((stack.at(-1)?.depth ?? 0) >= depth) stack.pop();
      stack.push({ depth, name: m[2].trim() });
    }
    lines.push({
      start,
      end,
      text: value,
      section: stack.map((x) => x.name).join(" / ") || "篇首",
      heading: !!m,
      code,
    });
    start = end + 1;
  }
  const crlf: number[] = [];
  for (const m of raw.matchAll(/\r\n/g)) crlf.push(m.index - crlf.length);
  function offset(at: number) {
    let low = 0,
      high = crlf.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if ((crlf[mid] ?? 0) < at) low = mid + 1;
      else high = mid;
    }
    return at + low;
  }
  return { raw, text, lines, offset };
}
type Source = ReturnType<typeof sourceOf>;

/** 中文用相邻字、英文和 LaTeX 用词及完整公式，避免长句只能整句命中。 */
function terms(text: string) {
  return new Set(
    Array.from(
      text.toLowerCase().matchAll(/(?=([\p{Script=Han}]{2}))|[a-z0-9_]{2,}|\$([^$\n]+)\$/gu),
      (m) => m[1] ?? m[0],
    ),
  );
}
export function relevance(query: string) {
  const keys = terms(query);
  return (s: string) => {
    let score = 0;
    for (const key of terms(s)) if (keys.has(key)) score += key.startsWith("$") ? 8 : 1;
    return score;
  };
}

export interface View {
  prompt: string;
  visible: Range[];
}
const contains = (ranges: Range[], r: Range) =>
  ranges.some((v) => v.start <= r.start && v.end >= r.end);
function merged(ranges: Range[]) {
  const out: Range[] = [];
  for (const r of ranges.sort((a, b) => a.start - b.start)) {
    const last = out.at(-1);
    if (last && last.end + 1 >= r.start) last.end = Math.max(last.end, r.end);
    else out.push({ start: r.start, end: r.end });
  }
  return out;
}

/** 一段本身比窗口还长时先按句分组，保留原坐标。表格和标记句不拦腰切开。 */
function chunks(line: Line, limit: number) {
  if (line.heading || line.code || line.text.includes("|") || tokens(line.text) <= limit)
    return [line];
  const result: Line[] = [];
  let start = 0;
  const push = (end: number) => {
    if (end > start)
      result.push({
        ...line,
        start: line.start + start,
        end: line.start + end,
        text: line.text.slice(start, end),
      });
    start = end;
  };
  for (const m of line.text.matchAll(/(?:==(?!=).+?==|[^。；！？=]|=)+[。；！？]?|[。；！？]/g)) {
    const end = m.index + m[0].length;
    const marked = /★|==(?!=).+?==/.test(m[0]);
    if (end - start > limit || marked) push(m.index);
    if (marked) push(end);
    else
      while (end - start > limit) {
        let stop = start + limit;
        if (/[\uDC00-\uDFFF]/.test(line.text[stop] ?? "")) stop--;
        push(stop);
      }
  }
  push(line.text.length);
  return result;
}

/** 标题和标记先占预算。优先整节，超大节按相关行补，表行与表头一起取。 */
export function selectNote(src: Source, budget: number, query: string): View {
  const { text } = src;
  if (tokens(text) <= budget) return { prompt: text, visible: [{ start: 0, end: text.length }] };
  const score = relevance(query);
  const lines = src.lines.flatMap((l) => chunks(l, Math.max(8, Math.floor(budget / 8))));
  const tree = lines.filter((l) => l.heading);
  const marks = lines.filter((l) => !l.code && /★|(?<!=)==(?!=).+?==/.test(l.text));
  const sections: { rows: Line[]; rank: number }[] = [];
  const headers = new Map<Line, Line[]>();
  let header: Line[] = [];
  for (const [i, l] of lines.entries()) {
    if (!sections.length || l.heading) sections.push({ rows: [], rank: 0 });
    const section = sections.at(-1);
    if (!section) continue;
    section.rows.push(l);
    section.rank = Math.max(section.rank, score(l.text) + (l.heading ? score(l.section) * 4 : 0));
    if (!l.text.includes("|") || l.code) header = [];
    else if (isSeparator(lines[i + 1]?.text ?? "")) header = lines.slice(i, i + 2);
    if (header.length) headers.set(l, header);
  }
  const markedRows = new Set(marks.flatMap((l) => [...(headers.get(l) ?? []), l]));
  const outline = [
    "标题树",
    ...tree.map((l) => l.text),
    "原标记",
    ...[...markedRows].map((l) => `〔${l.section}〕\n${l.text}`),
    "以下是原文节选，分隔处不连续",
  ].join("\n");
  let left = budget - tokens(outline);
  if (left < 0) throw Error("标题树和原标记已超出可用窗口，未截断原标记");
  const chosen = new Set<Line>();
  function include(rows: Line[]) {
    const chunk = rows.filter((l) => !chosen.has(l));
    const cost = chunk.reduce((n, l) => n + tokens(l.text) + 1, 6);
    if (cost > left) return false;
    for (const l of chunk) chosen.add(l);
    left -= cost;
    return true;
  }
  // 大节中无关的行留到最后，避免挤掉后面相关的小节。
  const extras: Line[] = [];
  for (const { rows, rank } of sections.sort((a, b) => b.rank - a.rank)) {
    if (!rank && sections.length > 1) continue;
    if (include(rows)) continue;
    const ranked = rows.map((l) => ({ l, rank: score(l.text) })).sort((a, b) => b.rank - a.rank);
    for (const item of ranked) {
      if (left <= 6) break;
      if (item.rank || item.l.heading)
        include([...new Set([...(headers.get(item.l) ?? []), item.l])]);
      else extras.push(item.l);
    }
  }
  for (const line of extras) {
    if (left <= 6) break;
    include([...new Set([...(headers.get(line) ?? []), line])]);
  }
  const selected = merged([...chosen].map(({ start, end }) => ({ start, end })));
  const prompt = [outline, ...selected.map((r) => text.slice(r.start, r.end))].join("\n…\n");
  return { prompt, visible: [...selected, ...tree, ...markedRows] };
}

type Located = Range & Pair;
function unique(text: string, before: string) {
  const at = text.indexOf(before);
  return at >= 0 && text.indexOf(before, at + 1) < 0;
}

/** 误交全文只取相同上下文之间的差异。逐行对齐保留定位上下文，拒绝重复粘贴和大范围重写。 */
function fromFull(src: Source, body: string): Pair[] {
  const before = src.text.replace(/\n$/, "");
  const after = body.replace(/\n$/, "");
  const bad = () => Error("全文无法唯一转成局部修改，请改用 EDIT");
  if (!before || before === after || !after || after.indexOf(before) !== after.lastIndexOf(before))
    throw bad();
  const old = before.split("\n"),
    next = after.split("\n");
  let a = 0,
    b = 0;
  while (a < old.length && old[a] === next[a]) a++;
  while (b < Math.min(old.length, next.length) - a && old.at(-b - 1) === next.at(-b - 1)) b++;
  const left = old.slice(a, old.length - b),
    right = next.slice(a, next.length - b);
  if (!a && !b) {
    // 无换行的笔记也可能只改了中间一句。
    if (old.length !== 1 || next.length !== 1) throw bad();
    const { prefix, suffix } = common(before, after);
    if (prefix + suffix < before.length / 2 || after.includes(before + before)) throw bad();
    const cut = before.slice(prefix, before.length - suffix);
    if (!cut) {
      const insertion = after.slice(prefix, after.length - suffix);
      if (before[prefix - 1] === insertion.at(-1) || before[prefix] === insertion[0]) throw bad();
      return [{ before, after }];
    }
    if (!unique(before, cut)) throw bad();
    return [{ before: cut, after: after.slice(prefix, after.length - suffix) }];
  }
  const deleted = left.join("\n"),
    added = right.join("\n");
  if (added.includes(before) || deleted.length > before.length / 2) throw bad();
  if (left.length && left.length === right.length) {
    const changes = left.flatMap((line, i) =>
      line === right[i] ? [] : [{ before: line, after: right[i] ?? "" }],
    );
    if (changes.every((p) => p.before.trim() && unique(src.text, p.before))) return changes;
  }
  if (deleted.trim() && added && unique(src.text, deleted))
    return [{ before: deleted, after: added }];
  // 纯增删必须带相邻行。可以在相同的行之间滑动时没有唯一插入位置。
  const previous = old[a - 1];
  const following = old[old.length - b];
  const diff = left.length ? left : right;
  if (previous === diff.at(-1) || following === diff[0]) throw bad();
  if (previous?.trim() && unique(src.text, previous))
    return [{ before: [previous, ...left].join("\n"), after: [previous, ...right].join("\n") }];
  if (following?.trim() && unique(src.text, following))
    return [{ before: [...left, following].join("\n"), after: [...right, following].join("\n") }];
  throw bad();
}

function common(before: string, after: string) {
  let prefix = 0,
    suffix = 0;
  while (prefix < before.length && before[prefix] === after[prefix]) prefix++;
  while (
    suffix < Math.min(before.length, after.length) - prefix &&
    before.at(-suffix - 1) === after.at(-suffix - 1)
  )
    suffix++;
  return { prefix, suffix };
}

export class EditError extends Error {
  constructor(
    message: string,
    readonly nearby: Range[],
  ) {
    super(message);
  }
}

function locate(src: Source, p: Pair, visible: Range[]): Located {
  const { text } = src;
  if (!p.before.trim()) throw Error("请复制一段非空原文");
  const start = text.indexOf(p.before);
  const end = start + p.before.length;
  if (start < 0) {
    const rank = relevance(p.before);
    const nearby = src.lines
      .map((l) => ({ l, n: rank(l.text) }))
      .sort((a, b) => b.n - a.n)
      .slice(0, 2)
      .map((x) => x.l);
    throw new EditError(`找不到原文「${p.before.slice(0, 80)}」`, nearby);
  }
  const second = text.indexOf(p.before, start + 1);
  if (second >= 0)
    throw new EditError("原文匹配到多处，请多复制相邻几行", [
      { start, end },
      { start: second, end: second + p.before.length },
    ]);
  if (!contains(visible, { start, end })) throw Error("原文超出本次展示范围，只能改看得到的部分");
  return { ...p, start, end };
}

/** 本次作答的考点和题干。weak 是学生自己标的薄弱点。 */
export interface Proof {
  correct: string[];
  wrong: string[];
  weak: string[];
}

/** 标记所在句和做对的题说的是同一件事，而且没有更贴近的错题，才算有依据。 */
function proven(phrase: string, section: string, proof: Proof) {
  if (phrase.length < 2 || proof.weak.some((x) => x.includes(phrase) || phrase.includes(x)))
    return false;
  // 小节名里的字整章都有，只比标记句自己的字。
  const common = terms(section);
  const own = [...terms(phrase)].filter((x) => !common.has(x));
  const hits = (text: string) => {
    const found = terms(text);
    return own.reduce((n, x) => n + (found.has(x) ? (x.startsWith("$") ? 4 : 1) : 0), 0);
  };
  const best = (rows: string[]) => Math.max(0, ...rows.map(hits));
  const right = best(proof.correct);
  return right >= Math.max(2, own.length / 4) && right > best(proof.wrong);
}
function protect(src: Source, p: Located, proof: Proof, warn: Set<string>) {
  // 看完整行，避免只替换一个 ★ 或半边 == 绕开检查。
  const from = src.text.lastIndexOf("\n", p.start - 1) + 1;
  const newline = src.text.indexOf("\n", p.end);
  const to = newline < 0 ? src.text.length : newline;
  const left = src.text.slice(from, p.start),
    right = src.text.slice(p.end, to);
  const original = left + p.before + right;
  let changed = left + p.after + right;
  const section = src.lines.findLast((l) => l.start <= p.start)?.section ?? "";
  const marks = [...original.matchAll(/(?<!=)==(?!=)(.+?)==(?!=)|★/g)].filter(
    (m) => !src.lines.findLast((line) => line.start <= from + m.index)?.code,
  );
  for (const m of marks.sort((a, b) => Number(a[0] === "★") - Number(b[0] === "★"))) {
    const marked = m[0];
    const star = marked === "★";
    const line = original.slice(m.index + 1).split("\n")[0] ?? "";
    const phrase = (m[1] ?? line.replaceAll("==", "")).trim();
    const label = star ? "★" : "高亮";
    const count = (s: string) => s.split(marked).length;
    if (
      count(changed) >= count(original) &&
      (!star || changed.replaceAll("==", "").includes(`★${line.replaceAll("==", "")}`))
    )
      continue;
    if (proven(phrase, section, proof)) {
      warn.add(`本次无提示做对，去掉了原有的${label}「${phrase.slice(0, 30)}」，请核对`);
      continue;
    }
    warn.add(`没有足够的无提示做对依据，保留了原有的${label}`);
    const bare = star ? line : phrase;
    if (!bare || !unique(changed, bare)) {
      warn.add("无法单独恢复标记，这组替换已保留原文");
      return p.before;
    }
    const pos = changed.indexOf(bare);
    if (
      !star &&
      (changed.slice(0, pos).endsWith("==") || changed.slice(pos + bare.length).startsWith("=="))
    )
      return p.before;
    changed =
      changed.slice(0, pos) + (star ? `★${bare}` : marked) + changed.slice(pos + bare.length);
    if (!changed.startsWith(left) || !changed.endsWith(right)) return p.before;
  }
  return changed.slice(left.length, changed.length - right.length);
}

/** 去掉用来定位的相同整行。插入和删除用空串表示缺的一侧。 */
function difference(p: Pair) {
  let before = p.before,
    after = p.after;
  let skip = 0;
  while (before && after) {
    const line = before.split("\n", 1)[0] ?? "";
    if (line !== (after.split("\n", 1)[0] ?? "")) break;
    skip += line.length + 1;
    before = before.slice(line.length + 1);
    after = after.slice(line.length + 1);
  }
  while (before && after) {
    const line = before.slice(before.lastIndexOf("\n") + 1);
    if (line !== after.slice(after.lastIndexOf("\n") + 1)) break;
    before = before.slice(0, -line.length - 1);
    after = after.slice(0, -line.length - 1);
  }
  return { before, after, skip };
}

/** partial：已经补过一次，定位不到的组跳过并提醒，其余照常保留。 */
export function applyOutput(
  src: Source,
  output: Output,
  visible: Range[],
  proof: Proof,
  partial = false,
) {
  return prepareOutput(src, output, visible, proof, partial).apply();
}

/** 先按原文定位、保护旧标记。调用方只在有效组的 after 里放图，然后再拼正文和预览。 */
export function prepareOutput(
  src: Source,
  output: Output,
  visible: Range[],
  proof: Proof,
  partial = false,
) {
  const edits =
    output.mode === "EDIT" && output.body.trimStart().startsWith("<<<<<<<")
      ? pairs(output.body)
      : fromFull(src, output.body);
  const whole = src.text.replace(/\n$/, "");
  if (
    whole &&
    edits.some(
      (p) => p.after.length > whole.length && p.after.includes(whole) && p.before !== whole,
    )
  )
    throw Error("替换中重复了全文，请只给局部修改");
  const warn = new Set<string>();
  const located: Located[] = [];
  let failed: unknown;
  for (const p of edits) {
    try {
      const at = locate(src, p, visible);
      if (located.some((x) => x.start < at.end && at.start < x.end))
        throw new EditError("替换范围重叠，请合并成一组", [at]);
      located.push(at);
    } catch (err) {
      if (!partial) throw err;
      failed = err;
      const { after } = difference(p);
      warn.add(`有一处没找到对应的原文，没有放进去：${(after || p.before).trim().slice(0, 60)}`);
    }
  }
  if (!located.length) throw failed ?? Error("替换格式不完整");
  located.sort((a, b) => a.start - b.start);
  for (const p of located) p.after = protect(src, p, proof, warn);
  return { edits: located, apply: () => applyLocated(src, located, warn) };
}

function applyLocated(src: Source, located: Located[], warn: Set<string>) {
  const whole = src.text.replace(/\n$/, "");
  const changes: NonNullable<NoteDraft["changes"]> = [];
  const parts: string[] = [];
  let cursor = 0;
  for (const p of located) {
    const { after } = p;
    parts.push(src.raw.slice(src.offset(cursor), src.offset(p.start)));
    // 即使复制的定位段里混用了 LF 和 CRLF，也只给新写的部分设置换行。
    const { prefix: a, suffix: b } = common(p.before, after);
    const at = src.offset(p.start + a);
    const eol = src.raw.slice(at).match(/\r\n?|\n/)?.[0] ?? src.raw.match(/\r\n?|\n/)?.[0] ?? "\n";
    parts.push(
      src.raw.slice(src.offset(p.start), at),
      after.slice(a, after.length - b).replaceAll("\n", eol),
      src.raw.slice(src.offset(p.end - b), src.offset(p.end)),
    );
    cursor = p.end;
    if (after === p.before) continue;
    const { before, after: updated, skip } = difference({ before: p.before, after });
    const section =
      src.lines.findLast((l) => l.start <= Math.min(p.start + skip, p.end))?.section ?? "篇首";
    changes.push({ section, before, after: updated });
    if (p.before.length - a - b >= 100) warn.add(`「${section}」删改了一大段原文，请核对`);
    const added = after.slice(a, after.length - b).replace(/\s+/g, "");
    if (added.length >= 80) {
      const old = src.text.replace(/\s+/g, "");
      for (let i = 0; i + 80 <= added.length; i += 40)
        if (old.includes(added.slice(i, i + 80))) {
          warn.add(`「${section}」新增内容和原文有大段重复`);
          break;
        }
    }
  }
  const content = parts.join("") + src.raw.slice(src.offset(cursor));
  if (!content.trim() || (src.raw.startsWith("\uFEFF") && !content.startsWith("\uFEFF")))
    throw Error("替换会清空笔记或删除文件开头标记");
  const current = sourceOf(content);
  if (
    whole &&
    current.text.length >= 2 * whole.length &&
    current.text.indexOf(whole) !== current.text.lastIndexOf(whole)
  )
    throw Error("替换中重复了全文，请只给局部修改");
  const headings = new Map<string, number>();
  for (const l of current.lines)
    if (l.heading) headings.set(l.section, (headings.get(l.section) ?? 0) + 1);
  for (const l of src.lines)
    if (l.heading) {
      const n = headings.get(l.section) ?? 0;
      if (!n) warn.add(`原有小节「${l.section}」被删除或改名`);
      else headings.set(l.section, n - 1);
    }
  const examples = (s: Source) =>
    s.lines.filter((l) => !l.code && /^\s*>\s*\[!example\]/i.test(l.text)).length;
  if (examples(current) < examples(src)) warn.add("原来的例题框变少了，请核对");
  if (content.length < src.raw.length * 0.85)
    warn.add(
      `比原来短了 ${Math.round(100 - (100 * content.length) / src.raw.length)}%，请核对是否丢了内容`,
    );
  return { content, changes, warn: [...warn].join("\n") };
}

function cells(line: string) {
  return line
    .trim()
    .replace(/^\||(?<!\\)\|$/g, "")
    .split(/(?<!\\)\|/);
}
function isSeparator(line: string) {
  return line.includes("|") && cells(line).every((x) => /^\s*:?-+:?\s*$/.test(x));
}

/** 原文里本来就有的问题不算这次的。 */
export function checkDrafts(
  notes: NoteDraft[],
  existing: string[],
  original: (path: string) => string | undefined = () => undefined,
) {
  const resolve = noteResolver([...new Set([...existing, ...notes.map((n) => n.path)])]);
  function problems(path: string, content: string) {
    const warn = new Set<string>();
    const { body } = splitNoteSource(content);
    for (const link of parseWikiLinks(body)) {
      if (link.embed && isNoteFigure(link.path)) continue;
      if (!resolve(path, link.path)) warn.add(`双链「${link.path}」找不到唯一的笔记`);
    }
    let table = 0;
    let formula = "";
    const lines = sourceOf(body).lines;
    for (const [i, l] of lines.entries()) {
      if (l.code) {
        table = 0;
        continue;
      }
      const t = l.text.replace(/`[^`]*`/g, "");
      if (isSeparator(lines[i + 1]?.text ?? "")) table = cells(lines[i + 1]?.text ?? "").length;
      if (!t.includes("|")) table = 0;
      if (table && cells(t).length !== table) warn.add(`「${l.section}」表格列数和表头对不上`);
      for (const m of t.matchAll(/\\\\|\\\$|\\[()[\]]|\$\$?/g)) {
        const part = m[0];
        if (part === "\\\\" || part === "\\$") continue;
        if (formula === part) formula = "";
        else if (!formula && part !== "\\)" && part !== "\\]")
          formula = part === "\\(" ? "\\)" : part === "\\[" ? "\\]" : part;
        else warn.add("公式定界符不成对，请检查");
      }
    }
    if (formula) warn.add("公式定界符不成对，请检查");
    return warn;
  }
  for (const n of notes) {
    const before = problems(n.path, original(n.path) ?? "");
    const added = [...problems(n.path, n.content)].filter((x) => !before.has(x));
    n.warn = [...(n.warn ? [n.warn] : []), ...added].join("\n");
  }
}
