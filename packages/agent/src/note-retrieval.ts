import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { noteResolver, POINTS, parseWikiLinks, splitNoteSource } from "@vesper/core";
import { contentTokens } from "@vesper/models";
import { type NoteBlock, noteIndex } from "./note-blocks.ts";
import { vaultFile, vaultNotes, vaultRelative } from "./note-files.ts";
import { hashText, NOTE_MISS, NOTE_SUBJECTS, type NoteSelection } from "./notes.ts";

export const noteTokens = (data: unknown) =>
  contentTokens(typeof data === "string" ? data : JSON.stringify(data));
export type NoteRequest = NoteSelection & {
  path?: string;
  cursor?: string;
  scope?: "file" | "chapter";
};
type Options = {
  subject?: string;
  budget?: number;
  limit?: number;
  strict?: string | boolean;
  terms?: string[];
  context?: string[];
  paths?: string[];
  skip?: (path: string, version: string, b: NoteBlock) => boolean;
};
const normalize = (s: string) =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\\(?:left|right|quad|qquad|[,;:! ])|[\s$]/g, "")
    .replace(/[−–－]/g, "-")
    .replace(/\\(?:times|cdot)|[×·⋅]/g, "*")
    .replace(/([_^])\{([^{}]+)\}/g, "$1$2");
const equivalent = [
  ["反常积分", "广义积分"],
  ["范德蒙德", "vandermonde"],
  ["泰勒", "taylor"],
  ["二阶", "2阶", "2*2", "2x2"],
];
const aliases = new Map<string, string[]>();
for (const p of POINTS) {
  if (!p.aliases.length) continue;
  const group = [p.name, ...p.aliases].map(normalize);
  for (const term of group) aliases.set(term, group);
}
function variants(word: string) {
  const all = new Set([word, ...(aliases.get(word) ?? [])]);
  for (const group of equivalent) {
    const term = group.find((t) => word.includes(t));
    if (term) for (const t of group) all.add(word.replace(term, t));
  }
  return [...all].filter((x) => x && !(/麦克劳林/.test(x) && /泰勒|taylor/.test(word)));
}
function has(s: string, term: string) {
  if (!term) return false;
  if (!term.startsWith("定积分")) return s.includes(term);
  for (let i = s.indexOf(term); i >= 0; i = s.indexOf(term, i + 1))
    if (s[i - 1] !== "不") return true;
  return false;
}
const twoRows = (text: string) => {
  for (const m of text.matchAll(/\\begin\{vmatrix\}([\s\S]*?)\\end\{vmatrix\}/g)) {
    const raw = m[1] ?? "";
    if (/\\(?:begin|end)|\\&/.test(raw)) continue;
    const rows = raw.trim().replace(/\\\\$/, "").split("\\\\");
    if (
      rows.length === 2 &&
      rows.every((row) => row.split("&").length === 2 && row.split("&").every((x) => x.trim()))
    )
      return true;
  }
  return false;
};
// 只对检索副本折叠排版。标题同时保留原写法、去括号、略去括注和替代写法。
const clean = (s: string) => normalize(s).replace(/[的`]/g, "");
function labels(s: string) {
  const text = clean(s).replace(/^\d+[.、]?/, "");
  if (!text.includes("(")) return [text];
  return [
    ...new Set([
      text,
      text.replace(/[()]/g, ""),
      text.replace(/\([^()]*\)/g, ""),
      text.replace(/[\p{Script=Han}]\(([^()])\)/gu, "$1"),
    ]),
  ].filter(Boolean);
}
const suffixPattern = /(?:基本)?(定理|公式|法则|性质|定义|概念|符号|条件|判断|判别|区别)$/;
function plan(query: string) {
  const method = /怎么(?:做|算|求|判断)|如何|步骤|方法|题型/.test(query);
  const example = /例题|举例/.test(query);
  const word = clean(query)
    .replace(/是什么|什么是|怎么样|怎么(?:做|算|求)?|如何|例题|举例|步骤|题型|[？?。]/g, "")
    .replace(/按行或列/g, "按行列");
  const suffix = word.match(suffixPattern);
  const object = suffix && word.length > suffix[0].length ? word.slice(0, -suffix[0].length) : word;
  const parts = object.split(/(?:与|和|、|以及|(?=按.{1,4}展开)|求(?=.{2}))/).filter(Boolean);
  // 空格能分隔多个检索条件，公式和带空格的单个名称仍先整体比较。
  if (parts.length === 1 && /\s/.test(query) && !/[+\-=_^*]/.test(word)) {
    const fragments = query
      .trim()
      .split(/\s+/)
      .map(clean)
      .filter((t) => object.includes(t));
    if (fragments.length > 1 && fragments.every((t) => t.length >= 2))
      parts.splice(0, 1, ...fragments);
  }
  const second = variants("二阶行列式").includes(object);
  return {
    query,
    word,
    object,
    method,
    example,
    second,
    suffix: suffix?.[1] ?? "",
    terms: variants(object),
    parts: parts.length > 1 ? parts.map(variants) : [],
    literal: /[+\-=_^*]/.test(word) && !second,
  };
}
type Plan = ReturnType<typeof plan>;
const orderTwo = variants("二阶");
const contains = (s: string, terms: string[]) => terms.some((t) => has(s, t));
type Piece = {
  at: number;
  body: string;
  keys: string[];
  matrix: boolean;
  important: boolean;
};
type Section = {
  heading: NoteBlock | undefined;
  titles: string[];
  blocks: NoteBlock[];
  pieces: Piece[];
  body: string;
  method: boolean;
  example: boolean;
  knowledge: boolean;
  misplaced: boolean;
};
function piece(block: NoteBlock, at: number, raw: string): Piece {
  const important = /^\s*>\s*\[!(?:important|note|tip|summary|abstract|theorem|definition)/i.test(
    raw,
  );
  const keys = Array.from(raw.matchAll(/\*\*([^*\n]+)\*\*/g), (m) => clean(m[1] ?? ""));
  // 行内代码在说明开头可充当词条，出现在使用示例中的调用不作定义。
  const entry = raw.match(/^\s*(?:[-*+]\s*)?`([^`\n]+)`(?=\s*[（(:：])/);
  if (entry?.[1]) keys.push(clean(entry[1]));
  if (important) keys.push(...labels(raw.split("\n", 1)[0]?.replace(/^.*?\]\s*/, "") ?? ""));
  if (block.kind === "table") {
    keys.push(
      ...labels(raw.trim().replace(/^\|/, "").split("|")[0] ?? ""),
      clean(block.header ?? ""),
    );
  }
  if (block.kind === "paragraph" && raw.trim().includes("\n")) {
    for (const line of raw.split("\n")) if (/^[\p{L}\d]+$/u.test(line)) keys.push(clean(line));
  }
  const body = clean(raw.replace(/\[\[.*?\]\]/g, ""));
  return { at, body, keys, matrix: block.kind !== "code" && twoRows(raw), important };
}
function parse(path: string, text: string) {
  const index = noteIndex(text);
  const sections: Section[] = [];
  const ancestors = new Map<string, NoteBlock>();
  const title = clean(
    path
      .split("/")
      .at(-1)
      ?.replace(/^(?:\d+[-_. ])|\.md$/gi, "") ?? "",
  );
  const overview = /(?:总览|目录)$/.test(title) || /总览$/.test(index.headings[0]?.title ?? "");
  const chapter =
    index.headings[0]?.depth === 1 && index.headings.some((h) => h.depth > 1)
      ? index.headings[0].title
      : "";
  let heading: NoteBlock | undefined;
  let current: Section | undefined;
  const unique = new Set<string>();
  for (const block of index.blocks) {
    if (block.kind === "heading") {
      heading = block;
      ancestors.set(block.section.split(" / ").at(-1) ?? "", block);
      current = undefined;
      continue;
    }
    const raw = text.slice(block.start, block.end);
    // 链接清单只作路径候选，不能把两侧的不连续材料拼成一块。
    if (
      overview ||
      /(?:^| \/ )(?:本章题型|相关(?:链接|笔记)?|目录|课程总览)(?:$| \/ )/.test(block.section) ||
      (raw.includes("[[") &&
        !raw
          .replace(/\[\[.*?\]\]/g, "")
          .replace(/^[\d.\s>*+\-、,，:：]+/, "")
          .trim())
    ) {
      current = undefined;
      continue;
    }
    if (!current) {
      unique.clear();
      const names = block.section.split(" / ");
      if (names[0] === chapter) names.shift();
      const topic = names.findLast((n) => !/^(?:知识点|做题方法|易错点|例题|易混辨析)$/.test(n));
      current = {
        heading,
        titles: names.flatMap(labels),
        blocks: [],
        pieces: [],
        body: "",
        method: /做题方法|解题步骤|题型/.test(block.section),
        example: /例题/.test(block.section),
        knowledge: /知识点/.test(block.section),
        misplaced: /易错点|识别信号|用到的结论/.test(block.section),
      };
      if (topic) current.heading = ancestors.get(topic);
      sections.push(current);
    }
    const at = current.blocks.push(block) - 1;
    // 排名时共用重复行，裁剪时始终使用原始的有序块。
    const key = `${block.kind}\0${block.header ?? ""}${raw}`;
    if (unique.has(key)) continue;
    unique.add(key);
    const p = piece(block, at, raw);
    current.pieces.push(p);
    current.body += `\n${p.body}\n${p.keys.join("\n")}`;
  }
  return {
    path,
    text,
    index,
    sections,
    version: hashText(text),
    title,
    chapter: clean(chapter),
    sheet: path.includes("/公式速查/"),
    topic: path.includes("/题型/"),
  };
}
type Doc = ReturnType<typeof parse>;
type Hit = {
  query: Plan;
  doc: Doc;
  section: Section;
  at: number;
  score: number;
  approx: boolean;
};
let cachedRoot = "";
const cache = new Map<string, { mtime: number; ctime: number; size: number; doc: Doc }>();
/** 枚举路径已逐层排除符号链接。指定路径（包括游标）仍先过 vaultFile。 */
function load(root: string, path: string, listed = false) {
  if (root !== cachedRoot) {
    cache.clear();
    cachedRoot = root;
  }
  const full = listed ? join(root, path) : vaultFile(root, vaultRelative(path));
  const stat = lstatSync(full, { throwIfNoEntry: false });
  if (!stat?.isFile()) {
    cache.delete(path);
    return;
  }
  const { mtimeMs: mtime, ctimeMs: ctime, size } = stat;
  const last = cache.get(path);
  if (last && mtime === last.mtime && ctime === last.ctime && size === last.size) return last.doc;
  const doc = parse(path, readFileSync(full, "utf8"));
  cache.set(path, { mtime, ctime, size, doc });
  return doc;
}
function academic(path: string) {
  return (
    NOTE_SUBJECTS.includes(path.split("/")[0] ?? "") &&
    !/(?:^|\/)(?:模板|计划|笔记规范|规范)\//.test(path)
  );
}
function chapters(root: string, doc: Doc) {
  const [subject, course] = doc.path.split("/");
  if (!academic(doc.path) || !course || doc.path.split("/").length < 3) return [doc];
  const dir = `${subject}/${course}`;
  const paths = [...vaultNotes(root, dir)].filter(
    (p) => academic(p) && /^(?:(?:公式速查|题型)\/)?[^/]+$/.test(p.slice(dir.length + 1)),
  );
  const resolve = noteResolver(paths);
  const links = (d: Doc) =>
    new Set(parseWikiLinks(splitNoteSource(d.text).body).map((l) => resolve(d.path, l.path)));
  const number = (path: string) =>
    path
      .split("/")
      .at(-1)
      ?.match(/^(?!00)(\d+)[-_. ]/)?.[1];
  const topic = (path: string) => path.includes("/题型/");
  const docs = [doc];
  const get = (p: string) => {
    try {
      return load(root, p, true);
    } catch {
      return;
    }
  };
  // 同号章节与速查构成一组，只沿这组与题型之间的直接双链补充，题型不再向外扩展。
  const direct = links(doc);
  const chapter = number(doc.path);
  for (const p of paths) {
    if (p === doc.path || topic(p) || !number(p)) continue;
    if (!topic(doc.path) && number(p) !== chapter) continue;
    const other = get(p);
    if (other && (!topic(doc.path) || direct.has(p) || links(other).has(doc.path)))
      docs.push(other);
  }
  if (!topic(doc.path) && chapter) {
    const group = new Set(docs.map((d) => d.path));
    for (const d of docs.slice(1)) for (const p of links(d)) direct.add(p);
    for (const p of paths.filter(topic)) {
      const other = get(p);
      if (other && (direct.has(p) || [...links(other)].some((path) => path && group.has(path))))
        docs.push(other);
    }
  }
  return docs;
}
// 章名只能提供上下文。例如“性质”要能由同章的对象限定，不能只凭章名选一节。
function focus(doc: Doc, s: Section, q: Plan) {
  const titles = s.titles.join("\n");
  const context = `${doc.title}\n${doc.chapter}`;
  const full = contains(titles, q.terms);
  const parent = contains(context, q.terms);
  const suffix = !!q.suffix && has(titles, q.suffix);
  const inherited = parent && suffix && s.titles.some((t) => t.replace(/^基本/, "") === q.suffix);
  const general =
    parent &&
    !q.suffix &&
    s.titles.some((t) => /^(?:定义|概念|知识点)$/.test(t)) &&
    s.titles.length === 1;
  if (full || inherited || general) return { terms: q.terms, title: true, suffix, full };
  if (
    q.parts.length &&
    q.parts.every((g) => contains(titles, g) || contains(context, g) || contains(s.body, g))
  ) {
    const local = q.parts.filter((g) => !contains(context, g));
    if (local.length)
      return { terms: local.flat(), title: local.some((g) => contains(titles, g)), suffix, full };
  }
  // 保留组合名称的限定部分。章名在前或在后时，限定部分仍须落在本节。
  for (const name of [doc.title, doc.chapter]) {
    if (
      name.length < 2 ||
      name.length >= q.object.length ||
      !(q.object.startsWith(name) || q.object.endsWith(name)) ||
      !has(q.object, name)
    )
      continue;
    const rest = q.object.replace(name, "");
    if (rest.length < 2) continue;
    const terms = [...q.terms, ...variants(rest)];
    if (contains(titles, terms) || contains(s.body, terms))
      return { terms, title: contains(titles, terms), suffix, full };
  }
  if (parent && doc.topic && s.method) return { terms: q.terms, title: true, suffix, full };
  // 形如“周期函数”的属性问法，仅接受同对象章节下匹配的“...性”标题。
  for (const t of s.titles) {
    if (!t.endsWith("性") || t.length < 3 || !q.object.startsWith(t.slice(0, -1))) continue;
    const noun = q.object.slice(t.length - 1);
    if (noun.length >= 2 && has(context, noun))
      return { terms: [t.slice(0, -1)], title: true, suffix, full };
  }
  if (q.method && q.suffix && q.object.length >= 5) {
    // 判断类问句的对象和所问属性可分别出现在标题、正文中。
    for (let i = q.object.length - 2; i >= 2; i--) {
      const name = q.object.slice(0, i),
        property = q.object.slice(i);
      if (
        (has(titles, name) || (doc.topic && s.method && has(context, name))) &&
        has(s.body, property)
      )
        return { terms: [property], title: true, suffix, full };
    }
  }
  if (contains(s.body, q.terms)) return { terms: q.terms, title: false, suffix, full };
}
function grade(doc: Doc, s: Section, q: Plan, skip: (b: NoteBlock) => boolean) {
  const f = focus(doc, s, q);
  if (!f && !q.second) return;
  const example = q.example && (s.example || s.blocks.some((b) => b.kind === "example"));
  let score = 0,
    at = -1;
  for (const p of s.pieces) {
    const b = s.blocks[p.at];
    if (!b) continue;
    let value = 0;
    if (q.second) {
      if (b.kind === "code" || !has(doc.title + doc.chapter + b.section + p.body, "行列式"))
        continue;
      if (!p.matrix && (!contains(p.body, orderTwo) || /矩阵|\\begin\{[bp]?matrix\}/.test(p.body)))
        continue;
      value = p.matrix && b.kind === "table" ? 190 : /定义/.test(b.section) ? 165 : 110;
    } else if (f) {
      const match = contains(p.body, f.terms);
      const key = p.keys.some((k) => contains(k, f.terms));
      const first = p.body.replace(/^(?:[-*+]|\d+[.)]|>)+/, "");
      const lead = f.terms.some((t) => first.startsWith(t) || has(p.body, `:${t}`));
      if (!f.title && q.suffix && doc.chapter && !s.titles.length && !has(p.body, q.suffix))
        continue;
      const definition = f.terms.some(
        (t) => has(p.body, `称为${t}`) || has(p.body, `${t}是`) || has(p.body, `${t}:`),
      );
      const exact = q.literal && match;
      // 章首的考试要求和课程导读只作导航。
      if (
        !f.title &&
        !s.titles.length &&
        doc.chapter &&
        !key &&
        !exact &&
        /考试|考研|本章|整理了|速查/.test(p.body)
      )
        continue;
      if (
        q.word === "ad-bc" &&
        (b.kind === "code" || (!p.matrix && !has(b.section + p.body, "行列式")))
      )
        continue;
      if (
        q.parts.length > 1 &&
        !f.full &&
        !f.title &&
        !q.parts.every(
          (g) =>
            contains(doc.title + doc.chapter, g) ||
            p.keys.some((k) => contains(k, g)) ||
            contains(p.body, g),
        )
      )
        continue;
      // 无标题笔记仍可精确定位原句。普通正文的一次举例或用途不足以支持教学。
      const incidental = /(?:例如|比如|举例|用于|应用于|适用于|用来|场景|用途|基础|例如说)/.test(
        p.body,
      );
      const anchor =
        key ||
        definition ||
        exact ||
        (!incidental && lead) ||
        (match &&
          (b.kind === "formula" ||
            (p.important && !incidental) ||
            (!b.section && p.body.length > 1000) ||
            (b.kind === "table" && doc.sheet) ||
            (s.method && q.method)));
      if (!f.title && !anchor) continue;
      if (!f.title && b.kind === "code" && !exact) continue;
      value =
        (f.title ? 100 : 75) +
        (f.full ? 8 : 0) +
        (f.suffix ? 45 : 0) +
        (s.titles.includes(q.word) ? 13 : 0) +
        (f.title && !q.suffix && doc.title === q.object && s.titles.some((t) => t.includes("定义"))
          ? 30
          : 0) +
        (key ? 12 : 0) +
        (lead || definition ? 7 : 0) +
        (match ? 5 : 0) +
        (p.important ? 15 : 0) +
        (/^(?:\*\*)?定义:/.test(p.body) ? 24 : 0) +
        (b.kind === "formula" ? 4 : 0) +
        (q.suffix && has(p.body, q.suffix) ? 6 : 0) +
        (q.example && b.kind === "example" ? 65 : 0);
    }
    if (b.kind === "example" && !q.example) value -= 55;
    if (value > score && !skip(b)) {
      score = value;
      at = p.at;
    }
  }
  if (at < 0) return;
  score += (s.knowledge ? 20 : 0) + (doc.sheet ? 5 : 0) - (s.misplaced ? 45 : 0);
  if (s.method || doc.topic) score += q.method ? 65 : q.example ? 15 : -68;
  if (q.example && example) score += 60;
  // 多个题型继承同一标题时，优先选子标题本身也在讲所问操作的例题。
  if (
    (q.method || q.example) &&
    s.method &&
    f?.terms.some((t) => t.length > 2 && s.titles.at(-1)?.endsWith(t.slice(-2)))
  )
    score += 15;
  if (q.suffix === "区别" && s.titles.includes("易混辨析")) score += 60;
  return { doc, section: s, query: q, at, score, approx: false };
}
function best(doc: Doc, queries: Plan[], a: NoteRequest, opts: Options) {
  const headings = a.heading
    ? doc.index.headings.filter((h) => h.title === a.heading || h.section === a.heading)
    : null;
  const skip = (b: NoteBlock) =>
    b.start < (a.offset ?? 0) || !!opts.skip?.(doc.path, doc.version, b);
  const found: Hit[] = [];
  const context = opts.context?.map(clean);
  const original = queries.length;
  // 学习目标通常是整句话。用本篇的小节名、加粗词和结论标题找回句中的术语。
  if (context) {
    const keys = new Set<string>();
    const add = (term: string) => {
      if (term.length >= 3 && term.length <= 24 && context.some((c) => has(c, term)))
        keys.add(term);
    };
    for (const s of doc.sections) {
      for (const term of s.titles) add(term);
      for (const p of s.pieces) for (const term of p.keys) add(term);
    }
    queries = [
      ...queries,
      ...[...keys]
        .sort((x, y) => y.length - x.length)
        .slice(0, 6)
        .map(plan),
    ];
  }
  for (const s of doc.sections) {
    const start = s.blocks[0]?.start ?? 0;
    if (headings && !headings.some((h) => h.at <= start && h.end > start)) continue;
    let hit: Hit | undefined;
    for (const [i, q] of queries.entries()) {
      const candidate = grade(doc, s, q, skip);
      if (!candidate) continue;
      candidate.score -= i >= original ? 0 : i * 12;
      if (context && q.object.length >= 3 && q.word !== doc.title) {
        // 目标中的完整术语优先，完成条件和档位说明只补充目标未写出的细节。
        const priority = context.findIndex((c) => has(c, q.word));
        if (priority >= 0) candidate.score += [70, 35, 5][priority] ?? 0;
      }
      if (!hit || candidate.score > hit.score) hit = candidate;
    }
    if (hit) found.push(hit);
  }
  return found.sort((x, y) => y.score - x.score);
}
function rank(root: string, a: NoteRequest, opts: Options, doc?: Doc) {
  const extra = a.query?.match(/^(计划|模板|笔记规范|规范)[：: /]+/);
  const queries = (opts.terms ?? [a.query?.slice(extra?.[0].length ?? 0) ?? ""])
    .filter((x) => normalize(x))
    .map(plan);
  const hits: Hit[] = [];
  const candidates: string[] = [];
  let error: unknown,
    read = false;
  function visit(d: Doc) {
    read = true;
    const found = best(d, queries, a, opts);
    if (found.length) hits.push(...found);
    else if (
      candidates.length < 3 &&
      queries.some((q) => contains(d.title, q.terms) || contains(d.text, q.terms))
    )
      candidates.push(d.path);
  }
  if (doc) {
    visit(doc);
    if (!a.heading && a.offset === undefined && a.scope !== "file" && !opts.strict) {
      for (const other of chapters(root, doc).slice(1)) visit(other);
    }
  } else if (opts.paths?.length) {
    const seen = new Set<string>();
    for (const path of opts.paths) {
      if (!academic(path) && path.includes("/")) continue;
      const d = load(root, path);
      if (d)
        for (const candidate of opts.strict ? [d] : chapters(root, d)) {
          if (!seen.has(candidate.path)) visit(candidate);
          seen.add(candidate.path);
        }
    }
  } else {
    const present = new Set<string>();
    const folders = extra
      ? [extra[1] === "规范" ? "笔记规范" : extra[1]]
      : NOTE_SUBJECTS.filter((s) => !opts.subject || s === opts.subject);
    // 先选根目录，不向未点名的计划、模板和规范目录递归。
    const dirs = readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && folders.includes(d.name))
      .map((d) => d.name)
      .sort();
    for (const dir of dirs)
      for (const path of vaultNotes(root, dir)) {
        present.add(path);
        if (!extra && !academic(path)) continue;
        try {
          const d = load(root, path, true);
          if (d) visit(d);
        } catch (e) {
          error = e;
        }
      }
    for (const path of cache.keys())
      if (folders.includes(path.split("/")[0]) && !present.has(path)) cache.delete(path);
    if (error && !read) throw error;
  }
  hits.sort((x, y) => Number(y.doc === doc) - Number(x.doc === doc) || y.score - x.score);
  const primary = hits[0];
  if (!primary) return { hits, candidates };

  // 短词横跨多个不同主题且没有同名章节时，返回可继续定位的小节入口。
  if (
    !a.heading &&
    primary.query.word.length <= 2 &&
    !primary.query.suffix &&
    !hits.some((h) => h.doc.title === h.query.word || h.section.titles.includes(h.query.word))
  ) {
    const entries = new Map<string, Hit>();
    for (const h of hits) {
      const b = h.section.heading;
      if (
        b &&
        !h.section.method &&
        !h.section.misplaced &&
        contains(clean(b.section), h.query.terms)
      )
        entries.set(`${h.doc.path}@${b.start}`, { ...h, approx: true });
    }
    if (entries.size >= 2) {
      const direct = (h: Hit) => h.section.titles.some((t) => t.startsWith(h.query.word));
      const ordered = [...entries.values()].sort(
        (x, y) =>
          Number(y.doc === doc) - Number(x.doc === doc) || Number(direct(y)) - Number(direct(x)),
      );
      return { hits: ordered, candidates };
    }
  }
  // 单元有时同时点名两节。第二节须有独立的定义/结论，不能拿宽泛章名凑数。
  if (opts.context && !primary.query.second && !primary.query.literal) {
    const other = hits.find(
      (h) =>
        h.doc === primary.doc &&
        h.section !== primary.section &&
        h.section.knowledge &&
        h.score >= primary.score - 60 &&
        h.section.pieces.some(
          (p) =>
            p.at === h.at &&
            p.important &&
            p.keys.some((k) => k.length >= 3 && opts.context?.some((c) => has(clean(c), k))),
        ),
    );
    if (other) return { hits: [primary, other], candidates };
  }
  const selected: Hit[] = [];
  const seen = new Set<string>();
  for (const h of hits) {
    if (seen.has(h.doc.path)) continue;
    if (opts.context && h.query.word !== primary.query.word) continue;
    if (!doc && h.doc.path.split("/")[0] !== primary.doc.path.split("/")[0]) continue;
    // 同章的速查和步骤可以补充知识点，其他章节只保留相关性相近的结果。
    const supplement = doc || h.doc.sheet || primary.doc.sheet || h.doc.topic || primary.doc.topic;
    const opening = opts.terms && !opts.context && h.doc.title === h.query.word;
    if (!opening && primary.score - h.score > (supplement ? 60 : 18)) continue;
    seen.add(h.doc.path);
    selected.push(h);
  }
  return { hits: selected, candidates };
}

type Range = { start: number; end: number; section: string; header?: string };
type Block = Range & { body: string; path: string; version: string; approx?: boolean };
type Page = {
  status: "hit" | "partial";
  blocks: Block[];
  beforeCursor?: string;
  cursor?: string;
  omitted?: string;
};
const fail = (output: string) => ({ isError: true, output });
const stale = () => fail("【版本过期】笔记已有修改。去掉旧位置和版本，按关键词重新定位。");
const empty = () => ({ output: "【没有结果】本轮笔记余量不足，按现有材料继续。" });
const miss = (paths: string[] = [], budget = 1200) => {
  const output = NOTE_MISS + (paths.length ? `候选：${paths.join("、")}` : "");
  return { output: noteTokens(output) <= budget ? output : NOTE_MISS };
};
type Continuation = [string, number, number, number, "block" | "text" | "index", boolean];
function cursor(
  root: string,
  doc: Doc,
  start: number,
  offset: number,
  end: number,
  mode: Continuation[4],
  approx = false,
) {
  const data = Buffer.from(JSON.stringify([doc.path, start, offset, end, mode, approx])).toString(
    "base64url",
  );
  return `${data}.${hashText(`${root}\0${doc.version}\0${data}`)}`;
}
function decode(value: string): Continuation | undefined {
  try {
    const data = JSON.parse(Buffer.from(value.split(".")[0] ?? "", "base64url").toString());
    if (
      Array.isArray(data) &&
      data.length === 6 &&
      typeof data[0] === "string" &&
      data.slice(1, 4).every(Number.isSafeInteger) &&
      data[1] >= 0 &&
      data[1] <= data[2] &&
      data[2] <= data[3] &&
      ["block", "text", "index"].includes(data[4]) &&
      typeof data[5] === "boolean"
    )
      return data as Continuation;
  } catch {
    /* 由调用方报告无效游标 */
  }
}

/** 先量完整序列化结果，再在可装下的前缀中优先取换行或等式。 */
function fit<T>(
  text: string,
  offset: number,
  end: number,
  budget: number,
  pack: (next: number) => T,
) {
  if (end - offset <= 4 * budget) {
    const whole = pack(end);
    if (noteTokens(whole) <= budget) return whole;
  }
  let low = offset,
    high = Math.min(end - 1, offset + 4 * budget);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (noteTokens(pack(mid)) <= budget) low = mid;
    else high = mid - 1;
  }
  const prefix = text.slice(offset, low);
  const boundary = Math.max(
    prefix.lastIndexOf("\n") + 1,
    prefix.lastIndexOf("\\\\") + 2,
    prefix.lastIndexOf("="),
  );
  if (boundary > 1 && !/(?:[:：]|如下)[*=\s]*$/.test(prefix.slice(0, boundary)))
    low = offset + boundary;
  if (/[\uD800-\uDBFF\r]/.test(text[low - 1] ?? "")) low--;
  if (low <= offset) return;
  const result = pack(low);
  return noteTokens(result) <= budget ? result : undefined;
}
function blockPage(
  root: string,
  doc: Doc,
  b: Range,
  offset: number,
  budget: number,
  approx = false,
  omittedStart = false,
) {
  return fit(doc.text, offset, b.end, budget, (next): Page => {
    const more = next < b.end;
    return {
      status: more || approx || omittedStart ? "partial" : "hit",
      blocks: [
        {
          path: doc.path,
          version: doc.version,
          section: b.section,
          start: offset,
          end: next,
          body: doc.text.slice(offset, next),
          ...(b.header ? { header: b.header } : {}),
          ...(approx ? { approx: true } : {}),
        },
      ],
      ...(omittedStart
        ? { beforeCursor: cursor(root, doc, b.start, b.start, offset, "text") }
        : {}),
      ...(more ? { cursor: cursor(root, doc, b.start, next, b.end, "block", approx) } : {}),
      ...(more || omittedStart
        ? {
            omitted:
              (omittedStart ? `前段从 offset ${b.start} 起，用 beforeCursor 补读。` : "") +
              (more ? `后段未完，续读至 ${b.end}` : ""),
          }
        : {}),
    };
  });
}
function textPage(root: string, d: Doc, b: Range, offset: number, budget: number) {
  if (offset >= b.end) return { output: "【没有结果】已到末尾，后面没有内容了。" };
  const output = fit(d.text, offset, b.end, budget, (next) => ({
    status: next < b.end ? "partial" : "hit",
    path: d.path,
    section: b.section,
    version: d.version,
    offset,
    start: offset,
    end: next,
    正文: d.text.slice(offset, next),
    ...(next < b.end
      ? {
          nextOffset: next,
          cursor: cursor(root, d, b.start, next, b.end, "text"),
          omitted: `后段未完，续读至 ${b.end}`,
        }
      : {}),
  }));
  return output ? { output } : empty();
}
function directory(root: string, d: Doc, offset: number, budget: number) {
  const { headings, marks } = d.index;
  const entries = [
    ...headings.map((h) => ({ at: h.at, label: h.section.slice(-100) })),
    ...marks.map((m) => ({ at: m.at, label: m.kind })),
  ]
    .filter((x) => x.at >= offset)
    .sort((a, b) => a.at - b.at);
  for (let n = Math.min(entries.length, 32); n >= 0; n--) {
    const next = entries[n]?.at;
    if (next !== undefined && (n === 0 || next <= offset)) break;
    const output = {
      path: d.path,
      version: d.version,
      目录和标记: entries.slice(0, n).map((x) => [x.at, x.label]),
      ...(next !== undefined
        ? { nextOffset: next, cursor: cursor(root, d, 0, next, d.text.length, "index") }
        : {}),
    };
    if (noteTokens(output) <= budget) return { output };
  }
  return empty();
}

/** 标题确定范围，原文始终是一个连续切片。已读区间和 offset 都是扩展边界。 */
function excerpt(root: string, h: Hit, a: NoteRequest, opts: Options, budget: number) {
  const { doc, section: s, at, query: q } = h;
  const anchor = s.blocks[at];
  if (!anchor) return;
  if (h.approx && s.heading) return blockPage(root, doc, s.heading, s.heading.start, budget, true);
  const exact = q.second || q.literal;
  const allowed = (b: NoteBlock | undefined) =>
    b && b.start >= (a.offset ?? 0) && !opts.skip?.(doc.path, doc.version, b);
  const lead = (i: number) => {
    const b = s.blocks[i];
    return (
      !!b && /(?:[:：]|如下)[*=\s]*$/.test(doc.text.slice(Math.max(b.start, b.end - 14), b.end))
    );
  };
  const range = (left: number, right: number) => {
    const first = s.blocks[left] ?? anchor;
    const last = s.blocks[right] ?? anchor;
    return { ...first, end: last.end };
  };
  const pack = (b: NoteBlock): Page => ({
    status: "hit",
    blocks: [
      {
        path: doc.path,
        version: doc.version,
        section: b.section,
        start: b.start,
        end: b.end,
        body: doc.text.slice(b.start, b.end),
        ...(b.header ? { header: b.header } : {}),
      },
    ],
  });
  const fits = (b: NoteBlock) => b.end - b.start <= 4 * budget && noteTokens(pack(b)) <= budget;
  let left = at,
    right = at;
  while (lead(right) && allowed(s.blocks[right + 1])) right++;
  if (lead(right)) return;
  if (!exact) {
    if (!opts.skip && !a.offset && !lead(s.blocks.length - 1)) {
      const whole = range(0, s.blocks.length - 1);
      if (fits(whole)) return pack(whole);
    }
    while (lead(left - 1) && allowed(s.blocks[left - 1])) left--;
    // 扩到最近的完整块。列表和同一张表优先于两侧的散文。
    let lo = true,
      hi = true;
    while (lo || hi) {
      const prev = s.blocks[left - 1],
        next = s.blocks[right + 1];
      lo = lo && !!allowed(prev);
      hi = hi && !!allowed(next);
      if (!lo && !hi) break;
      const same = (b?: NoteBlock) =>
        b &&
        (b.kind === "table" || b.kind === "list") &&
        b.kind === anchor.kind &&
        b.header === anchor.header;
      const before =
        lo && (!hi || (same(prev) !== same(next) ? same(prev) : at - left < right - at));
      let l = left,
        r = right;
      if (before) {
        l--;
        while (lead(l - 1) && allowed(s.blocks[l - 1])) l--;
      } else {
        r++;
        while (lead(r) && allowed(s.blocks[r + 1])) r++;
      }
      if (!lead(r) && fits(range(l, r))) {
        left = l;
        right = r;
      } else if (before) lo = false;
      else hi = false;
    }
  }
  const b = range(left, right);
  if (fits(b)) return pack(b);
  let page = blockPage(root, doc, b, b.start, budget);
  if (page?.cursor && b.kind === "paragraph") {
    const at = doc.text.indexOf(q.query, b.start);
    if (at >= (page.blocks[0]?.end ?? b.end) && at < b.end) {
      let focus = Math.max(
        b.start,
        at - Math.floor(budget / 5),
        doc.text.lastIndexOf("\n", at - 1) + 1,
      );
      if (/[\uDC00-\uDFFF]/.test(doc.text[focus] ?? "")) focus--;
      page = blockPage(root, doc, b, focus, budget, false, true);
    }
  }
  return page;
}
export function matchesNote(path: string, name: string) {
  const target = `${name.replace(/\.md$/i, "")}.md`;
  return path === target || path.endsWith(`/${target}`);
}
export function retrieveNotes(root: string, a: NoteRequest, opts: Options = {}) {
  const budget = Math.min(opts.budget ?? 1200, 1200);
  if (budget < 40) return empty();
  const c = a.cursor ? decode(a.cursor) : undefined;
  if (a.cursor && !c) return fail("【参数错误】请使用返回的完整 cursor。");
  const given = a.path?.trim();
  const path =
    c?.[0] ?? (given ? vaultRelative(/\.md$/i.test(given) ? given : `${given}.md`) : undefined);
  if (
    opts.strict &&
    !opts.paths?.length &&
    (!path || (typeof opts.strict === "string" && !matchesNote(path, opts.strict)))
  )
    return miss();
  const doc = path ? load(root, path) : undefined;
  if (path && !doc) return c ? stale() : { output: "【没有结果】没有这篇笔记，请核对路径。" };
  if (doc) {
    if (a.version !== undefined && doc.version !== a.version) return stale();
    if (c) {
      const [, start, offset, end, mode, approx] = c;
      if (
        a.cursor !== cursor(root, doc, start, offset, end, mode, approx) ||
        end > doc.text.length ||
        (given && given !== path)
      )
        return stale();
      if (mode === "index") return directory(root, doc, offset, budget);
      if (mode === "block") {
        // 超长公式可能与前一块引导语一起分页，首尾都须在同一小节的块边界。
        const first = doc.index.blocks.find((x) => x.start === start);
        if (!first || !doc.index.blocks.some((x) => x.end === end && x.section === first.section))
          return stale();
        const output = blockPage(root, doc, { ...first, end }, offset, budget, approx);
        return output ? { output } : empty();
      }
      return textPage(
        root,
        doc,
        {
          start,
          end,
          section: doc.index.headings.find((h) => h.at === start && h.end === end)?.section ?? "",
        },
        offset,
        budget,
      );
    }
    const offset = a.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > doc.text.length)
      return fail("【参数错误】offset 超出笔记范围。");
    if (a.index) return directory(root, doc, offset, budget);
    if (!a.query?.trim() && !opts.terms) {
      const matches = a.heading
        ? doc.index.headings.filter(
            (h) => (h.title === a.heading || h.section === a.heading) && h.end > offset,
          )
        : [];
      if (a.heading && !matches.length) return miss();
      if (matches.length > 1)
        return {
          output:
            "【没有结果】同名标题，请指定父标题路径或加关键词：" +
            matches
              .slice(0, 3)
              .map((h) => `${h.section} @${h.at}`)
              .join("、"),
        };
      const h = matches[0];
      const range = {
        start: h?.at ?? 0,
        end: h?.end ?? doc.text.length,
        section: h?.section ?? "",
      };
      return textPage(root, doc, range, Math.max(offset, range.start), budget);
    }
  }
  const { hits, candidates } = rank(root, a, opts, doc);
  if (!hits.length) return miss(candidates, budget);
  // 两个目标在同一篇时，给第二节的结论留出空间。任一核心块不完整就退回主节。
  const [first, second] = hits;
  if (
    first &&
    second &&
    first.doc === second.doc &&
    opts.context &&
    !first.approx &&
    (opts.limit ?? 3) > 1
  ) {
    const b = second.section.blocks[second.at];
    if (b) {
      const tail = blockPage(root, second.doc, b, b.start, budget);
      if (tail && !tail.cursor) {
        const left = budget - noteTokens(tail.blocks[0]) - 1;
        const head = left > 40 && excerpt(root, first, a, opts, left);
        if (head && !head.cursor && !head.beforeCursor) {
          const output = { ...head, blocks: head.blocks.concat(tail.blocks) };
          if (noteTokens(output) <= budget) return { output };
        }
      }
    }
  }
  let output: Page | undefined;
  const seen = new Set<string>();
  for (const h of hits) {
    if (
      output &&
      (output.blocks.length >= (opts.limit ?? 3) ||
        output.cursor ||
        output.beforeCursor ||
        (h.approx && !hits[0]?.approx))
    )
      break;
    const available = output
      ? budget - noteTokens(output) + noteTokens({ status: "hit", blocks: [] }) - 1
      : budget;
    if (available < 40) break;
    const page = excerpt(root, h, a, opts, available);
    if (!page) continue;
    const raw = page.blocks[0]?.body ?? "";
    if (seen.has(raw)) continue;
    seen.add(raw);
    if (!output) output = page;
    else if (!page.cursor && !page.beforeCursor) {
      const next = { ...output, blocks: output.blocks.concat(page.blocks) };
      if (noteTokens(next) <= budget) output = next;
    }
  }
  return output ? { output } : empty();
}

/** 排课阶段只要材料入口和命中节的复习标记，具体原文留给对应单元。 */
export function openingNotes(root: string, subject: string, terms: string[]) {
  const { hits } = rank(root, {}, { subject, terms });
  // 兼容旧版平铺库。只直读与已确认考纲章名完全同名的文件，不遍历根目录正文。
  if (
    !hits.length &&
    !NOTE_SUBJECTS.some((folder) =>
      lstatSync(join(root, folder), { throwIfNoEntry: false })?.isDirectory(),
    )
  )
    for (const term of terms) {
      if (/[/\\]|计划|模板|规范/.test(term)) continue;
      const doc = load(root, `${term}.md`);
      const hit = doc && best(doc, [plan(term)], {}, {})[0];
      if (hit) hits.push(hit);
    }
  return hits.slice(0, 2).map(({ doc: d, section }) => {
    const { headings, marks } = d.index;
    const matched = headings.filter((h) => h.at === section.heading?.start);
    const title = (h: (typeof headings)[number]) => [h.at, h.title.slice(0, 48)];
    const relevant = marks.filter(
      (m) => m.at >= (section.blocks[0]?.start ?? 0) && m.at < (section.blocks.at(-1)?.end ?? 0),
    );
    const legacy = d.path.includes("/")
      ? undefined
      : section.blocks.find((b) => b.end - b.start <= 100);
    return {
      path: d.path,
      version: d.version,
      ...(legacy
        ? {
            start: legacy.start,
            end: legacy.end,
            snippet: d.text.slice(legacy.start, legacy.end),
          }
        : {}),
      命中: matched.slice(0, 2).map(title),
      目录: headings.slice(0, 4).map(title),
      重点: relevant
        .slice(0, 2)
        .map((m) => [m.at, m.kind, d.text.slice(m.at, m.at + 60).split("\n")[0]]),
    };
  });
}
