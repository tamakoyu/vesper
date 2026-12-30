import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { type FigureBlock, isNoteFigure, parseWikiLinks } from "@vesper/core";
import type { EngineDeps } from "./engine.ts";
import { addNoteImage, noteErrorText, readVaultFile, vaultFile } from "./note-files.ts";
import { hashText } from "./notes.ts";
import type { NoteDraft } from "./types.ts";

type ImageRef = NonNullable<NoteDraft["figures"]>[number];
type Options = Pick<EngineDeps, "renderFigure" | "filesDir"> & { signal?: AbortSignal };

function imageName(block: FigureBlock) {
  const stable = JSON.stringify(block.figure, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  );
  return `夕星图-${hashText(stable).slice(0, 10)}.png`;
}

async function cacheFigure(
  { filesDir, renderFigure, signal }: Options,
  block: FigureBlock,
  ref: ImageRef,
) {
  if (!filesDir) throw Error("没有配置文件目录");
  mkdirSync(filesDir, { recursive: true });
  const root = realpathSync(filesDir);
  const cached = readVaultFile(root, ref.path);
  if (cached) {
    // 截图固定是两倍，PNG 的 IHDR 宽度是大端像素数。
    if (cached.buffer.toString("ascii", 12, 16) !== "IHDR") throw Error("讲解图格式无效");
    const width = Math.round(cached.buffer.readUInt32BE(16) / 2);
    if (!width) throw Error("讲解图宽度无效");
    return width;
  }
  if (!renderFigure) throw Error("没有出图窗口");
  let cancel: (() => void) | undefined;
  try {
    const stopped = new Promise<never>((_, reject) => {
      cancel = () => reject(signal?.reason);
      signal?.addEventListener("abort", cancel, { once: true });
    });
    const { png, width } = await Promise.race([renderFigure(block), stopped]);
    signal?.throwIfAborted();
    if (!png.length || !Number.isInteger(width) || width <= 0) throw Error("讲解图无效");
    addNoteImage(root, ref.path, png);
    return width;
  } finally {
    if (cancel) signal?.removeEventListener("abort", cancel);
  }
}

const marker = /^([ \t]*(?:>[ \t]*)*)〔图(?:(\d+)(?:：[^〕]*)?|：([^〕]*))〕[ \t]*$/;

/** 一份整理任务共用 seen，写坏而要重试的篇目不占用图片。 */
export function noteFigures(blocks: FigureBlock[], options: Options) {
  const seen = new Set<string>();
  return async (
    edits: { before: string; after: string }[],
    original: string,
    allow: boolean,
    compose: () => NoteDraft,
  ) => {
    const existing = new Set(
      parseWikiLinks(original)
        .filter((l) => l.embed)
        .map((l) => l.path.split("/").at(-1)),
    );
    const used = new Set<string>();
    const figures: ImageRef[] = [];
    let failed = 0;
    for (const edit of edits) {
      if (!edit.after.includes("〔图")) continue;
      // 只抵消这一组原文已有的占位次数，不改 before，也不扫描替换范围以外的旧笔记。
      const old = new Map<string, number>();
      for (const line of edit.before.split("\n"))
        if (marker.test(line)) old.set(line, (old.get(line) ?? 0) + 1);
      const lines = edit.after.split("\n");
      const out: string[] = [];
      for (const [i, line] of lines.entries()) {
        options.signal?.throwIfAborted();
        const m = marker.exec(line);
        const count = old.get(line) ?? 0;
        if (!m || count) {
          if (count) old.set(line, count - 1);
          out.push(line);
          continue;
        }
        if (!allow) continue;
        const block = m[2] ? blocks[Number(m[2]) - 1] : blocks.find((b) => b.caption === m[3]);
        if (!block) continue;
        const name = imageName(block);
        if (existing.has(name) || seen.has(name) || used.has(name)) continue;
        used.add(name);
        const ref = { name, path: `note-figures/${name}` };
        try {
          const width = await cacheFigure(options, block, ref);
          const prefix = m[1]?.includes(">") ? `${m[1].trimEnd()} ` : "";
          if (out.at(-1) !== prefix) out.push(prefix);
          out.push(`${prefix}![[${name}|${width}]]`, prefix);
          for (const caption of block.caption.split(/\r\n?|\n/)) out.push(prefix + caption);
          if (lines[i + 1] !== prefix) out.push(prefix);
          figures.push(ref);
        } catch {
          options.signal?.throwIfAborted();
          failed++;
        }
      }
      edit.after = out.join("\n");
    }
    options.signal?.throwIfAborted();
    const draft = compose();
    for (const name of used) seen.add(name);
    if (figures.length) draft.figures = figures;
    if (failed)
      draft.warn = [draft.warn, `有 ${failed} 张图没存成，这篇里没放`].filter(Boolean).join("\n");
    return draft;
  };
}

/** 草稿也可能来自迁移包，不信任其中的相对路径。 */
export function writeNoteFigures(root: string, filesDir: string | undefined, figures: ImageRef[]) {
  for (const { name, path } of figures) {
    if (!isNoteFigure(name) || path !== `note-figures/${name}`) throw Error("讲解图路径无效");
    const target = `附件/${name}`;
    try {
      if (lstatSync(vaultFile(root, target), { throwIfNoEntry: false })) continue;
      const file = filesDir ? readVaultFile(realpathSync(filesDir), path) : null;
      if (!file?.buffer.length) throw Error("找不到草稿里的讲解图");
      addNoteImage(root, target, file.buffer);
    } catch (error) {
      throw Error(`讲解图没写进附件：${noteErrorText(error)}`);
    }
  }
}
