import { markdownLanguage } from "@codemirror/lang-markdown";
import { noteDir, noteRelativePath, parseWikiLinks, type WikiLink } from "@vesper/core";

export interface MarkdownBlock {
  from: number;
  to: number;
  code?: string;
  heading?: { level: number; text: string };
}

/** 用 Markdown 语法树定段落边界，保留字符偏移；显示公式即使内含空行也只编辑一次。 */
export function noteBlocks(body: string): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  const cursor = markdownLanguage.parser.parse(body).cursor();
  if (!cursor.firstChild()) return blocks;
  do {
    const { from, to, name } = cursor;
    const text = body.slice(from, to);
    const block: MarkdownBlock = { from, to };
    if (name === "FencedCode") {
      const lines = text.split("\n");
      const fence = /^\s*(`{3,}|~{3,})/.exec(lines[0] ?? "")?.[1] ?? "```";
      const closing = new RegExp(`^\\s*${fence[0]}{${fence.length},}\\s*$`);
      block.code = lines.slice(1, closing.test(lines.at(-1) ?? "") ? -1 : undefined).join("\n");
    }
    if (name === "CodeBlock") block.code = text.replace(/^ {1,4}/gm, "");
    const h = /^(ATX|Setext)Heading([1-6])$/.exec(name);
    if (h) {
      const label =
        h[1] === "Setext"
          ? text.split("\n").slice(0, -1).join(" ")
          : text.replace(/^#+\s*/, "").replace(/\s#+\s*$/, "");
      block.heading = { level: Number(h[2]), text: label };
    }
    // 语法树不包含行首缩进，编辑时一并纳入，避免改动围栏或列表的缩进。
    const lineStart = body.lastIndexOf("\n", from - 1) + 1;
    if (/^[ \t]*$/.test(body.slice(lineStart, from))) block.from = lineStart;
    blocks.push(block);
  } while (cursor.nextSibling());

  for (const math of body.matchAll(
    /^[ \t]*(?:\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\])[ \t]*(?=\n|$)/gm,
  )) {
    if (
      blocks.some(
        (block) => block.code !== undefined && block.from <= math.index && block.to > math.index,
      )
    )
      continue;
    const range = { from: math.index, to: math.index + math[0].length };
    const start = blocks.findIndex((block) => block.to > range.from);
    if (start < 0) continue;
    let end = start;
    while (blocks[end] && (blocks[end]?.from ?? Infinity) < range.to) end++;
    if (end > start) {
      range.from = Math.min(range.from, blocks[start]?.from ?? range.from);
      range.to = Math.max(range.to, blocks[end - 1]?.to ?? range.to);
      blocks.splice(start, end - start, range);
    }
  }
  return blocks;
}

type PreviewItem =
  | { kind: "wiki"; link: WikiLink }
  | { kind: "image"; path: string; alt: string }
  | { kind: "task"; offset: number; done: boolean };

// 不能用 U+E000–U+F8FF：rich.ts 把这一段当公式占位符吞掉
export const previewMarker = /\ufdd0(\d+)\ufdd1/g;
const IMAGE = /\.(?:png|jpe?g|gif|webp|avif|bmp|svg)$/i;
export const isNoteImage = (path: string) => IMAGE.test(path);

export function notePreview(source: string) {
  const replacements: { from: number; to: number; item: PreviewItem }[] = parseWikiLinks(
    source,
  ).map((link) => ({ from: link.from, to: link.to, item: { kind: "wiki", link } }));
  const tree = markdownLanguage.parser.parse(source);
  tree.iterate({
    enter(node) {
      if (node.name !== "Image") return;
      const raw = source.slice(node.from, node.to);
      const match = /^!\[([^\]]*)\]\(\s*(?:<([^>]+)>|([^\s)]+))(?:\s+"[^"]*")?\s*\)$/.exec(raw);
      const path = match?.[2] ?? match?.[3];
      if (
        path &&
        isNoteImage(path) &&
        !replacements.some((r) => r.from < node.to && r.to > node.from)
      )
        replacements.push({
          from: node.from,
          to: node.to,
          item: { kind: "image", path, alt: match?.[1] ?? "" },
        });
    },
  });
  for (const task of source.matchAll(/^\s*(?:[-+*]|\d+[.)])\s+\[([ xX])\](?=\s)/gm)) {
    const bracket = task.index + task[0].lastIndexOf("[");
    if (tree.resolveInner(bracket + 1).name === "TaskMarker")
      replacements.push({
        from: bracket,
        to: bracket + 3,
        item: { kind: "task", offset: bracket + 1, done: task[1] !== " " },
      });
  }
  const items: PreviewItem[] = [];
  let start = 0;
  let text = "";
  for (const { from, to, item } of replacements.sort((a, b) => a.from - b.from)) {
    text += `${source.slice(start, from)}\ufdd0${items.length}\ufdd1`;
    items.push(item);
    start = to;
  }
  return { text: text + source.slice(start), items };
}

export function noteImagePaths(note: string, raw: string, wiki: boolean) {
  let target: string;
  try {
    target = decodeURIComponent(raw).replace(/\\/g, "/");
  } catch {
    return [];
  }
  if (!target || target.includes(":") || target.includes("\0") || target.startsWith("//"))
    return [];
  const dir = noteDir(note);
  const candidates = target.startsWith("/")
    ? [target.slice(1)]
    : wiki
      ? [target, dir ? `${dir}/${target}` : target]
      : [dir ? `${dir}/${target}` : target];
  return [
    ...new Set(
      candidates.flatMap((path) => {
        const resolved = noteRelativePath("", path);
        return resolved ? [resolved] : [];
      }),
    ),
  ];
}

export function outsideChanges(before: string, after: string) {
  const left = before.split("\n");
  const right = after.split("\n");
  let start = 0;
  while (start < left.length && start < right.length && left[start] === right[start]) start++;
  let end = 0;
  while (
    end < left.length - start &&
    end < right.length - start &&
    left[left.length - 1 - end] === right[right.length - 1 - end]
  )
    end++;
  return [
    ...left.slice(start, left.length - end).map((line) => `− ${line}`),
    ...right.slice(start, right.length - end).map((line) => `+ ${line}`),
  ].join("\n");
}
