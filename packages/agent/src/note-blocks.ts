import { splitNoteSource } from "@vesper/core";

export type NoteHeading = {
  at: number;
  end: number;
  title: string;
  depth: number;
  section: string;
};
export type NoteBlock = {
  start: number;
  end: number;
  section: string;
  kind: "paragraph" | "list" | "table" | "formula" | "code" | "example" | "quote" | "heading";
  header?: string;
  marked: boolean;
};
const fence = /^ {0,3}(`{3,}|~{3,})/;
const heading = /^ {0,3}(#{1,6})[ \t]+(.+)/;
const list = /^\s*(?:[-*+]|\d+[.)])\s+/;
const separator = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$/;
const formula =
  /^\s*(\$\$|\\\[|\\begin\{(aligned|align\*?|equation\*?|gather|cases|[pbv]?matrix)\})/;

/** 所有位置直接取自源串，换行也归到前一行。父级范围在弹栈时确定。 */
export function noteIndex(text: string) {
  const { prefix, body } = splitNoteSource(text);
  const lines = body.split("\n");
  const headings: NoteHeading[] = [],
    stack: NoteHeading[] = [];
  const marks: { at: number; kind: string }[] = [];
  const blocks: NoteBlock[] = [];
  let i = 0,
    pos = prefix.length;
  const line = (j = i) => (lines[j] ?? "").replace(/\r$/, "");
  const advance = () => {
    pos = Math.min(text.length, pos + (lines[i++]?.length ?? 0) + 1);
  };
  let section = "";
  function emit(start: number, kind: NoteBlock["kind"], header?: string) {
    const n = marks.length;
    if (kind !== "code" && kind !== "formula") {
      const raw = text
        .slice(start, pos)
        .replace(/^\s*>\s*(`{3,}|~{3,})[^\n]*[\s\S]*?(?:^\s*>\s*\1[^\n]*|$(?![\s\S]))/gm, (s) =>
          " ".repeat(s.length),
        );
      for (const m of raw.matchAll(
        /`[^`\n]*`|\$[^$\n]+\$|^\s*(?:>\s*)?(?:(?:[-*+]|\d+[.)])\s+)?★|(?<![=\w])==[^=\n]+?==(?!=)/gm,
      )) {
        const s = m[0];
        if (s.endsWith("★")) marks.push({ at: start + m.index + s.length - 1, kind: "★" });
        if (s.startsWith("==")) marks.push({ at: start + m.index, kind: "==" });
      }
    }
    blocks.push({
      start,
      end: pos,
      section,
      kind,
      marked: marks.length > n,
      ...(header ? { header } : {}),
    });
  }
  while (pos < text.length) {
    const start = pos,
      s = line();
    advance();
    if (!s.trim()) continue;
    const h = heading.exec(s);
    if (h) {
      const depth = h[1]?.length ?? 1,
        title = h[2]?.trim() ?? "";
      while ((stack.at(-1)?.depth ?? 0) >= depth) {
        const parent = stack.pop();
        if (parent) parent.end = start;
      }
      section = [...stack.map((x) => x.title), title].join(" / ");
      const item = { at: start, end: text.length, title, depth, section };
      headings.push(item);
      stack.push(item);
      emit(start, "heading");
      continue;
    }
    const f = fence.exec(s)?.[1];
    if (f) {
      const close = new RegExp(`^ {0,3}${f[0]}{${f.length},}\\s*$`);
      while (pos < text.length) {
        const done = close.test(line());
        advance();
        if (done) break;
      }
      emit(start, "code");
      continue;
    }
    if (/^\s*>/.test(s)) {
      while (/^\s*>/.test(line()) && !/^\s*>\s*\[!/.test(line())) advance();
      emit(start, /\[!(?:example|例题)/i.test(s) ? "example" : "quote");
      continue;
    }
    if (s.includes("|") && separator.test(line())) {
      advance();
      const header = text.slice(start, pos);
      while (line().includes("|") && !heading.test(line()) && !fence.test(line())) {
        const row = pos;
        advance();
        emit(row, "table", header);
      }
      continue;
    }
    const math = formula.exec(s);
    if (math) {
      const end = math[1] === "$$" ? "$$" : math[2] ? `\\end{${math[2]}}` : "\\]";
      if (!s.slice(math[0].length).includes(end)) {
        while (pos < text.length) {
          const done = line().includes(end);
          advance();
          if (done) break;
        }
      }
      if (/^\s*(?:其中|条件|适用范围|当.+时)/.test(line())) advance();
      const prev = blocks.at(-1);
      let from = start;
      if (
        prev?.kind === "paragraph" &&
        prev.section === section &&
        /(?:若|设|当|条件|[:：])/.test(text.slice(prev.start, prev.end))
      ) {
        from = prev.start;
        blocks.pop();
      }
      emit(from, "formula");
      continue;
    }
    const item = list.test(s);
    while (pos < text.length) {
      const next = line();
      if (
        !next.trim() ||
        heading.test(next) ||
        fence.test(next) ||
        list.test(next) ||
        formula.test(next) ||
        /^\s*>/.test(next) ||
        (next.includes("|") && separator.test(line(i + 1)))
      )
        break;
      if (item ? !/^\s+/.test(next) : /[。！？；.!?]\s*$/.test(line(i - 1))) break;
      advance();
    }
    emit(start, item ? "list" : "paragraph");
  }
  return { blocks, headings, marks };
}
