/** 题库富文本使用 UTF-16 偏移。公式含定界符，转义的美元符号也单独留一段。 */
export function questionMath(source: string) {
  const pieces: { start: number; end: number; kind: "formula" | "dollar"; delimiter: string }[] =
    [];
  const tokens = /`+|\\[()[\]\\$]|\$\$?|\r?\n[ \t]*\r?\n/g;
  let pending: { start: number; delimiter: string; close: string } | null = null;
  let valid = true;
  for (let match = tokens.exec(source); match; match = tokens.exec(source)) {
    const token = match[0];
    if (pending) {
      if (token === pending.close || (pending.close === "$" && token === "$$")) {
        const end = match.index + pending.close.length;
        pieces.push({ start: pending.start, end, kind: "formula", delimiter: pending.delimiter });
        pending = null;
        tokens.lastIndex = end;
      } else if (
        token[0] === "$" ||
        /^\\[()[\]]$/.test(token) ||
        (pending.close === "$" && /^\r?\n/.test(token))
      ) {
        valid = false;
        pending = null;
        tokens.lastIndex = match.index;
      }
      continue;
    }
    if (token.startsWith("`")) {
      const lineStart = source.lastIndexOf("\n", match.index - 1) + 1;
      const fence = token.length >= 3 && !source.slice(lineStart, match.index).trim();
      if (fence) {
        // 代码字符串里的反引号不能提前关闭围栏。
        const close = /^[ \t]*```[^\n]*(?:\n|$)/gm;
        const nextLine = source.indexOf("\n", tokens.lastIndex);
        if (nextLine < 0) break;
        close.lastIndex = nextLine + 1;
        if (!close.exec(source)) break;
        tokens.lastIndex = close.lastIndex;
      } else {
        const close = source.indexOf(token, tokens.lastIndex);
        if (close >= 0 && !source.slice(tokens.lastIndex, close).includes("\n"))
          tokens.lastIndex = close + token.length;
      }
    } else if (token === "\\$") {
      pieces.push({ start: match.index, end: tokens.lastIndex, kind: "dollar", delimiter: token });
    } else if (token === "\\]" || token === "\\)") valid = false;
    else if (token.startsWith("$") || token === "\\(" || token === "\\[") {
      pending = {
        start: match.index,
        delimiter: token,
        close: token === "\\(" ? "\\)" : token === "\\[" ? "\\]" : token,
      };
    }
  }
  return { pieces, valid: valid && !pending };
}
