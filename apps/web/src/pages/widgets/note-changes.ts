import { splitNoteSource } from "@vesper/core";
import { extractMath, TABLE_SEP } from "../../rich.ts";
import type { WidgetView } from "../../session-model.ts";

export type Draft = NonNullable<WidgetView["payload"]["notes"]>[number];
type Change = NonNullable<Draft["changes"]>[number];

type Context = { section: string; rows: string } & (
  | { kind: "table"; header: string; columns: number }
  | { kind: "math" }
  | { kind: "example"; header: string }
);

function columns(line: string) {
  return extractMath(line)
    .text.trim()
    .replace(/^\||(?<!\\)\|$/g, "")
    .split(/(?<!\\)\|/).length;
}

// 后端去掉了改动两侧相同的行。只取所属块的表头、公式界符或例题框标题。
function contexts(body: string) {
  const found: Context[] = [];
  const headings: string[] = [];
  const lines = body.split("\n");
  const rows = (from: number, to: number) =>
    `\n${lines
      .slice(from, to)
      .map((s) => s.trim())
      .join("\n")}\n`;
  let fence = "";
  let section = "篇首";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker && !fence) {
      fence = marker;
      continue;
    }
    if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = "";
      continue;
    }
    const heading = /^ {0,3}(#{1,6})[ \t]+(.+)/.exec(line);
    if (heading?.[1] && heading[2]) {
      headings.length = heading[1].length - 1;
      headings.push(heading[2].trim());
      section = headings.filter(Boolean).join(" / ");
      continue;
    }
    if (line.trim() === "$$" || line.trim() === "\\[") {
      const close = line.trim() === "$$" ? "$$" : "\\]";
      let end = i + 1;
      while (lines[end] !== undefined && lines[end]?.trim() !== close && lines[end]?.trim()) end++;
      if (lines[end]?.trim() === close) {
        found.push({ kind: "math", section, rows: rows(i + 1, end) });
        i = end;
      }
      continue;
    }
    if (/^\s*>\s*\[!example\]/i.test(line)) {
      const start = i + 1;
      while (/^\s*>/.test(lines[i + 1] ?? "")) i++;
      found.push({ kind: "example", section, header: line, rows: rows(start, i + 1) });
      continue;
    }
    const separator = lines[i + 1] ?? "";
    if (!line.includes("|") || !TABLE_SEP.test(separator)) continue;
    const start = i + 2;
    i++;
    while (lines[i + 1]?.includes("|")) i++;
    found.push({
      kind: "table",
      section,
      header: `${line}\n${separator}`,
      rows: rows(start, i + 1),
      columns: columns(line),
    });
  }
  return found;
}

export function changePreviews(content: string, changes: Change[]) {
  const body = splitNoteSource(content).body.replace(/\r\n?/g, "\n");
  const all = contexts(body);
  return changes.map(({ section, before, after }, index) => {
    const target = after.trim().replace(/^[ \t]+|[ \t]+$/gm, "");
    const matches = target ? all.filter((t) => t.rows.includes(`\n${target}\n`)) : [];
    const local = (matches.length ? matches : all).filter((t) => t.section === section);
    const candidates = matches.length === 1 ? matches : local;
    const block = matches.length && candidates.length === 1 ? candidates[0] : undefined;
    function preview(text: string) {
      if (!text.trim()) return { text };
      if (block?.kind === "math" && !/\$\$|\\[[\]]/.test(text)) return { text: `$$\n${text}\n$$` };
      if (block?.kind === "example" && /^\s*>/.test(text) && !/^\s*>\s*\[!/.test(text))
        return { text: `${block.header}\n${text}` };
      const lines = text.trim().split("\n");
      if (!lines.every((line) => line.includes("|")) || TABLE_SEP.test(lines[1] ?? ""))
        return { text };
      const width = columns(lines[0] ?? "");
      const headers = new Set(
        candidates.flatMap((t) => (t.kind === "table" && t.columns === width ? [t.header] : [])),
      );
      // 删除时没有新行能定位，只在小节内有唯一匹配的表头时补上，避免套错列或吞掉单元格。
      if (
        headers.size === 1 &&
        (matches.length || text === before) &&
        lines.every((line) => columns(line) === width)
      )
        return { text: `${[...headers][0]}\n${text.trim()}` };
      return { text, raw: /^\s*\|.*\|\s*$/s.test(text) };
    }
    return { number: index + 1, section, before: preview(before), after: preview(after) };
  });
}
