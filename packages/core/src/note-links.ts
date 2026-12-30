export interface WikiLink {
  from: number;
  to: number;
  path: string;
  anchor: string;
  alias: string;
  embed: boolean;
}

export const noteTitle = (path: string) => path.split("/").at(-1)?.replace(/\.md$/i, "") ?? "";
export const noteDir = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
/** 笔记库根目录下给整理流程用的文件夹，不是学科笔记：笔记页不列出来，双链仍能打开。 */
export const isSupportNote = (path: string) => /^(?:笔记规范|计划|模板|附件)\//.test(path);

export const isNoteFigure = (name: string) => /^夕星图-[0-9a-f]{10}\.png$/.test(name);
export function noteFigureLinks(source: string) {
  return parseWikiLinks(source).filter(
    (l) => l.embed && isNoteFigure(l.path) && /^\d+$/.test(l.alias),
  );
}

export function parseWikiLinks(markdown: string): WikiLink[] {
  const links: WikiLink[] = [];
  // 代码围栏、行内代码、HTML 注释和转义后的双链都照原样保留。
  const tokens =
    /^(?:[ \t]*>[ \t]?)*[ \t]*(`{3,}|~{3,})[^\n]*|<!--|(`+)|\\[^\r\n]|(!?)\[\[([^\]\r\n]+)\]\]/gm;
  for (let token = tokens.exec(markdown); token; token = tokens.exec(markdown)) {
    const [raw, fence, code, bang, target] = token;
    if (fence) {
      const end = new RegExp(
        `^(?:[ \\t]*>[ \\t]?)*[ \\t]*${fence[0]}{${fence.length},}[ \\t]*\\r?$`,
        "gm",
      );
      end.lastIndex = tokens.lastIndex;
      tokens.lastIndex = end.exec(markdown) ? end.lastIndex : markdown.length;
    } else if (raw === "<!--") {
      const end = markdown.indexOf("-->", tokens.lastIndex);
      tokens.lastIndex = end < 0 ? markdown.length : end + 3;
    } else if (code) {
      const end = new RegExp(`(?<!\x60)${code}(?!\x60)`, "g");
      end.lastIndex = tokens.lastIndex;
      if (end.exec(markdown)) tokens.lastIndex = end.lastIndex;
    } else if (target != null) {
      const pipe = target.indexOf("|");
      const destination = (pipe < 0 ? target : target.slice(0, pipe)).replace(/\\$/, "");
      const hash = destination.indexOf("#");
      const path = (hash < 0 ? destination : destination.slice(0, hash)).trim();
      const anchor = hash < 0 ? "" : destination.slice(hash + 1).trim();
      const alias = pipe < 0 ? "" : target.slice(pipe + 1);
      if (path || anchor)
        links.push({
          from: token.index,
          to: tokens.lastIndex,
          path,
          anchor,
          alias,
          embed: bang === "!",
        });
    }
  }
  return links;
}

/** 把 Markdown 中相对链接化成库内路径，超出库根则拒绝。 */
export function noteRelativePath(dir: string, target: string) {
  if (target.startsWith("/") || target.includes(":")) return undefined;
  const parts = dir.split("/").filter(Boolean);
  for (const name of target.split("/")) {
    if (!name || name === ".") continue;
    if (name === "..") {
      if (!parts.length) return undefined;
      parts.pop();
    } else parts.push(name);
  }
  return parts.join("/") || undefined;
}

/** 从同目录、库根路径、唯一短路径中解析。重名时保留歧义，避免改错目标。 */
export function noteResolver(paths: readonly string[]) {
  const byKey = new Map<string, string[]>();
  const key = (path: string) => path.normalize("NFC").toLowerCase().replace(/\.md$/i, "");
  const add = (name: string, path: string) => {
    const k = key(name);
    const matches = byKey.get(k);
    if (matches) matches.push(path);
    else byKey.set(k, [path]);
  };
  for (const path of paths) {
    add(path, path);
    for (let slash = path.indexOf("/"); slash >= 0; slash = path.indexOf("/", slash + 1))
      add(path.slice(slash + 1), path);
  }
  const exact = new Set(paths);
  return (source: string, target: string) => {
    if (!target) return source;
    const name = target.replace(/\\/g, "/");
    const dir = noteDir(source);
    const local = dir ? `${dir}/${name}` : name;
    const full = (path: string) => {
      const candidate = /\.md$/i.test(path) ? path : `${path}.md`;
      if (exact.has(candidate)) return candidate;
      const matches = byKey.get(key(path))?.filter((match) => key(match) === key(path));
      return matches?.length === 1 ? matches[0] : undefined;
    };
    if (name.startsWith("./") || name.startsWith("../")) {
      const relative = noteRelativePath(dir, name);
      return relative ? full(relative) : undefined;
    }
    if (name.startsWith("/")) return undefined;
    const known = name.includes("/") ? (full(name) ?? full(local)) : (full(local) ?? full(name));
    if (known) return known;
    const matches = byKey.get(key(name));
    return matches?.length === 1 ? matches[0] : undefined;
  };
}

/** 从文件头原样切出 YAML（含 BOM 和围栏的行末换行）。 */
export function splitNoteSource(source: string) {
  const bom = source.startsWith("\uFEFF") ? "\uFEFF" : "";
  const rest = source.slice(bom.length);
  const yaml = /^---[ \t]*\r?\n(?:[^\n]*\n)*?(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(rest)?.[0] ?? "";
  const prefix = bom + yaml;
  return { prefix, body: source.slice(prefix.length) };
}

export function noteSourceWithBody(prefix: string, body: string) {
  // 只有 YAML、且结束围栏没有换行的文件，第一次追加正文时补上分隔。
  return prefix.length > 1 && !prefix.endsWith("\n") && body ? `${prefix}\n${body}` : prefix + body;
}
