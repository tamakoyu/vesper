/**
 * 笔记库（plan.md 6.2「笔记」、M3「整理到笔记」）：先支持指向 Obsidian 仓库的笔记库（设置 notes.vaultPath）。
 *
 * 「整理到笔记」移植自插件 notes.cjs：按仓库里的《笔记格式规范》（笔记规范/笔记格式规范.md）决定写进哪几篇
 * （章节笔记 / 题型 / 公式速查 / 总览，最多 4 篇），修改已有笔记时保留原文只补缺漏；先出草稿给学生看，
 * 确认后才写。写之前检查 Obsidian 里有没有改过（改过就不覆盖），覆盖前把原文备份到数据目录。
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { Context } from "@earendil-works/pi-ai";
import { figureCaption, localDay } from "@vesper/core";
import { expandHomePath } from "@vesper/core/platform-paths";
import { type Database, messages, sessionMarks, sessions } from "@vesper/db";
import type { ModelRef, ModelService, ModelStreamOptions } from "@vesper/models";
import { asc, eq } from "drizzle-orm";
import {
  atomicNoteWrite,
  readNoteFile,
  vaultFile,
  vaultNotes,
  vaultRelative,
} from "./note-files.ts";
import type { NoteDraft, WidgetView } from "./types.ts";

export const NOTE_SUBJECTS = ["数学", "408", "英语", "政治"];
const SPEC_PATH = "笔记规范/笔记格式规范.md";
/** 超过这个长度的已有笔记只让模型写「追加内容」，避免整篇重写时丢内容 */
const MAX_FULL = 30000;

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

/* ───────── 规范 ───────── */

// 读不到仓库里的规范时用这个简版（和插件一样）
const FALLBACK_SPEC = `笔记分四类，都放在 <科目>/<课程>/ 下：
- 课程总览 00-<课程>总览.md：章节表（状态、薄弱的点）+ 题型和公式速查列表。
- 章节笔记 NN-章名.md：知识点的唯一存放处，按小节分 ##，每节用 ### 知识点 / ### 做题方法 / ### 易错点；做题方法里每个题型/方法一个 #### 标题，下面写 **识别信号**、**步骤**（编号列表）和例题框；新内容补进已有章节，不另建。
- 题型笔记 题型/题型名.md：跨章节或步骤多的做题方法：识别信号、解题步骤、用到的结论、例题、易错点。
- 公式速查 公式速查/NN-章名.md：一章一篇，按小节的表格（公式/结论 | 条件 | 备注）。
写法：陈述句，不写问答体、不复述对话；条件写全；方法写识别信号 + 编号步骤；易错点写「错误做法 → 正确做法（原因）」。
例题少而精：章节笔记每个题型/方法最多 1 道，题型笔记 2–3 道；例题都放进例题框：第一行「> [!example] 例（出处）」，框内依次是题干、「**解**」、编号步骤（一步一行）、「**答案**：…」。
不会的地方：知识点里不会的关键句用 ==高亮==，真错过的易错点前面加 ★；会的不标。
色块只用 > [!important]（核心结论）和 > [!warning]（致命易错点）。
开头 YAML：tags（科目、课程、主题）、type（章节/题型/速查/总览）、source、created。`;

const SESSION_RULES = `整理会话时的额外要求：
- 内容必须来自本次会话真正讲过、考过的东西，把学习者答错暴露出的易错点写进去；不要编造会话之外的大段内容。
- 例题不要全搬：会话里做过的题大多不进笔记（它们在题库和错题本里）。每个题型/方法只挑最有代表性的 1 道（题型笔记 2–3 道），放进 > [!example] 例题框，按规范的例题格式写。
- 标出不会的地方：学习者这次答错、答不上来、要提示才会的知识点，在对应关键句加 ==高亮==；真犯过的错误写进易错点并在前面加 ★。学习者顺利做对的内容不加标记；原来标过 ==高亮== 或 ★、这次无提示做对了的，去掉标记。
- 不复述对话，不写问答体。
- 新建笔记的 frontmatter：source 写「由夕星会话整理（会话标题）」，created 写今天日期。修改已有笔记时保留原 frontmatter，source 末尾可补「；会话标题」。
- 双链只能链接「已有笔记」里存在的笔记或本次一起新建的笔记，写完整路径去掉 .md。
- 学习者标注的内容（见会话记录前的「学习者在会话里自己标注的内容」，没有就跳过这一条）优先于按做题对错推断：标为薄弱点的，把它对应的知识点写进笔记，关键句加 ==高亮==，即使这次做对了也加、原来有的也不去掉；没有真的写错过的不加 ★。标为重点的，把它对应的结论写进笔记并放在显眼的位置：核心结论用 > [!important]，公式写进公式速查；同一篇里 > [!important] 不超过 3 个，多出来的加粗关键词。标注是从讲解里选的原话，写进笔记时按规范改写成陈述句，不要照抄对话口吻，也不要写「学习者标注」这类字样。`;

/** 读规范，以及规范里「## 示例」一节链接到的笔记（每篇截 8000 字，只学格式） */
export function loadSpec(root: string) {
  const spec = readNote(root, SPEC_PATH);
  if (!spec) return { spec: FALLBACK_SPEC, examples: [] as { path: string; text: string }[] };
  const sec = (spec.split(/^## 示例\s*$/m)[1] ?? "").split(/^## /m)[0] ?? "";
  const links = [...sec.matchAll(/\[\[([^\]|#]+)(?:[#|][^\]]*)?\]\]/g)]
    .map((m) => (m[1] ?? "").trim())
    .slice(0, 3);
  const examples: { path: string; text: string }[] = [];
  for (const l of links) {
    try {
      const t = readNote(root, cleanNotePath(l));
      if (t)
        examples.push({
          path: l,
          text: t.length > 8000 ? `${t.slice(0, 8000)}\n…（示例截断）` : t,
        });
    } catch {
      // 链接坏了就跳过
    }
  }
  return { spec: spec.length > 20000 ? spec.slice(0, 20000) : spec, examples };
}

/* ───────── 会话 → 文字 ───────── */

const RESULT_NAME: Record<string, string> = {
  correct: "做对",
  hinted: "提示后做对",
  partial: "部分对",
  careless: "粗心错",
  wrong: "做错",
};

/** 把会话压成可读的文字：学习者说的、老师讲的、做过的题和结果。超长时留后面的。 */
export async function sessionTranscript(
  database: Database,
  sessionId: string,
  widgetsOf: (sessionId: string) => Promise<WidgetView[]>,
  max = 60000,
) {
  const rows = await database.db
    .select()
    .from(messages)
    .where(eq(messages.sessionId, sessionId))
    .orderBy(asc(messages.seq))
    .all();
  const ws = await widgetsOf(sessionId);
  const byMsg = new Map<string, WidgetView[]>();
  for (const w of ws) byMsg.set(w.messageId, [...(byMsg.get(w.messageId) ?? []), w]);
  const out: string[] = [];
  for (const r of rows) {
    if (r.role === "user") {
      for (const p of r.parts) {
        if (p.type === "text") out.push(`学习者：${p.text}`);
        else if (p.type === "quote")
          out.push(`学习者并入的支线结论（关于「${p.quote}」）：${p.text}`);
        else if (p.type === "image") out.push("学习者：（发了一张图片）");
      }
    } else if (r.role === "assistant") {
      let text: string[] = [];
      for (const p of r.parts) {
        if (p.type === "text") text.push(p.text);
        if (p.type === "figure") {
          if (text.join("").trim()) out.push(`老师：${text.join("\n")}`);
          out.push(figureCaption(p.caption));
          text = [];
        }
      }
      if (text.join("").trim()) out.push(`老师：${text.join("\n")}`);
    }
    for (const w of byMsg.get(r.id) ?? []) {
      const st = w.state;
      if (w.kind === "grading")
        out.push(
          `【讲题批改】${(w.payload.rows ?? [])
            .map(
              (row, i) =>
                `第${row.no}题 ${row.point} ${RESULT_NAME[st?.rows?.[i]?.result ?? ""] ?? ""}${row.note ? `（${row.note}）` : ""}`,
            )
            .join("；")}`,
        );
      else if (w.kind === "settle" || w.kind === "note") continue;
      else if (w.kind === "confirm")
        out.push(
          `【确认问题】${w.payload.stem}${st?.choice?.[0] ? ` → 学习者选：${st.choice[0]}` : ""}`,
        );
      else
        out.push(
          `【题目·${w.kind === "essay" ? "解答" : w.kind === "blank" ? "填空" : "选择"}】${w.payload.stem}${
            st?.choice?.length ? ` 学习者选 ${st.choice.join("")}` : ""
          }${st?.unknown ? " 学习者选了「不会」" : ""}${st?.text ? ` 学习者答：${st.text.slice(0, 400)}` : ""}${st?.result ? `（${RESULT_NAME[st.result]}）` : ""}${
            st?.feedback ? ` 判分说明：${st.feedback.slice(0, 300)}` : ""
          }`,
        );
    }
  }
  const all = out.join("\n\n");
  return all.length > max ? `…（前文省略）\n${all.slice(all.length - max)}` : all;
}

/** 单独读标注，避免长会话截断时丢掉选过的早期知识点。 */
async function markedExcerpts(database: Database, sessionId: string) {
  const rows = await database.db
    .select({ kind: sessionMarks.kind, quote: sessionMarks.quote })
    .from(sessionMarks)
    .innerJoin(messages, eq(messages.id, sessionMarks.messageId))
    .where(eq(sessionMarks.sessionId, sessionId))
    .orderBy(asc(messages.seq), asc(sessionMarks.createdAt), asc(sessionMarks.id))
    .all();
  if (!rows.length) return "";

  const weak: string[] = [];
  const key: string[] = [];
  let length = 0;
  let omitted = rows.length;
  // 从最新的开始倒着装，连标题、换行和省略说明一起计入 8000 字。
  const title = "学习者在会话里自己标注的内容（他选中文字标的，整理时必须用上）：";
  const weakTitle = "薄弱点（他觉得没掌握、容易忘的）：";
  const keyTitle = "重点（他觉得重要、要记住的）：";
  const omittedLine = (n: number) => (n ? `…（省略较早的 ${n} 条标注）` : "");
  for (const row of rows.toReversed()) {
    const lines = row.kind === "weak" ? weak : key;
    const line = `- ${row.quote.replace(/[\r\n\u2028\u2029]+/g, " ")}`;
    const added =
      line.length +
      1 +
      (lines.length ? 0 : (row.kind === "weak" ? weakTitle : keyTitle).length + 1);
    const notice = omittedLine(omitted - 1);
    if (title.length + length + added + (notice ? notice.length + 1 : 0) > 8000) break;
    lines.push(line);
    length += added;
    omitted--;
  }
  return [
    title,
    ...(weak.length ? [weakTitle, ...weak.reverse()] : []),
    ...(key.length ? [keyTitle, ...key.reverse()] : []),
    ...(omitted ? [omittedLine(omitted)] : []),
  ].join("\n");
}

const MARK_PLAN_RULE =
  "- 学习者标注的薄弱点和重点都要有地方写：目标笔记要能覆盖到它们所属的章节；标了薄弱点的章节，该课程有总览时把总览也列为 update。";

/* ───────── 草稿 ───────── */

/** 调一次模型，拿回整段文字（不带工具） */
async function complete(
  models: ModelService,
  ref: ModelRef,
  system: string,
  text: string,
  now: number,
  opts: ModelStreamOptions,
) {
  const ctx: Context = {
    systemPrompt: system,
    messages: [{ role: "user", content: text, timestamp: now }],
  };
  let out = "";
  let err = "";
  for await (const ev of models.stream(ref, ctx, opts)) {
    if (ev.type === "text") out += ev.delta;
    else if (ev.type === "error") err = ev.message;
  }
  if (err) throw new Error(err);
  return out;
}

const parseJson = (raw: string) => {
  const t = raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
  const i = t.indexOf("{");
  const j = t.lastIndexOf("}");
  return JSON.parse(i >= 0 && j > i ? t.slice(i, j + 1) : t) as Record<string, unknown>;
};

/** 解析「=== FILE: 路径 === … === END ===」：比 JSON 稳，长 Markdown 里的 LaTeX 反斜杠不用转义 */
/**
 * 新建的「NN-章名」笔记（章节笔记或公式速查）：课程总览（00-…总览）的章节表里有同名的章，就用那里的编号。
 * 已有的文件、总览里找不到这一章的，原样返回。
 */
export function fixChapterNumber(root: string, rel: string): string {
  const m = /^(.+?)(\/公式速查)?\/(\d{2})-([^/]+?)(\.md)?$/.exec(rel);
  if (!m || m[3] === "00" || readNote(root, rel) != null) return rel;
  const course = m[1] as string;
  const overview = listNotes(root).find((p) =>
    new RegExp(`^${course.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/00-[^/]*总览\\.md$`).test(p),
  );
  const text = overview ? readNote(root, overview) : null;
  if (!text) return rel;
  const name = m[4] as string;
  for (const line of text.split("\n")) {
    const row = /^\|\s*(\d{1,2})\s+([^|]+?)\s*\|/.exec(line);
    if (row && row[2] === name) {
      const nn = (row[1] as string).padStart(2, "0");
      return `${course}${m[2] ?? ""}/${nn}-${name}${m[5] ?? ""}`;
    }
  }
  return rel;
}

export function parseFiles(raw: string) {
  const out: { path: string; content: string }[] = [];
  const re = /^=== FILE:\s*(.+?)\s*===\s*\n([\s\S]*?)\n=== END ===/gm;
  for (const m of String(raw || "").matchAll(re))
    out.push({
      path: cleanNotePath(m[1] ?? ""),
      content: `${(m[2] ?? "").replace(/^\s*\n/, "").trimEnd()}\n`,
    });
  return out;
}

/**
 * 把一个会话整理成笔记草稿：① 规划写进哪几篇（最多 4 篇）② 按规范写出来。
 * `step` 报进度（界面上显示成工具调用那样的一行）。
 */
export async function draftNotes(input: {
  database: Database;
  models: ModelService;
  ref: ModelRef;
  slot: "notes" | "main";
  root: string;
  sessionId: string;
  widgetsOf: (sessionId: string) => Promise<WidgetView[]>;
  now: number;
  signal?: AbortSignal;
  step: (id: string, summary: string, status: "running" | "done") => void;
}): Promise<{ notes: NoteDraft[]; missed: { path: string; reason: string }[] }> {
  const { database, models, ref, slot, root, sessionId, now, signal, step } = input;
  const usage = { purpose: "notes", slot, sessionId, ...(signal ? { signal } : {}) } as const;
  const s = await database.db.select().from(sessions).where(eq(sessions.id, sessionId)).get();
  const title = s?.title ?? "";
  step("notes-read", "读取对话和笔记规范", "running");
  const transcript = await sessionTranscript(database, sessionId, input.widgetsOf);
  if (transcript.length < 200) throw new Error("这个会话内容太少，还没有可以整理的笔记");
  const marks = await markedExcerpts(database, sessionId);
  const beforeTranscript = marks ? `${marks}\n\n` : "";
  const existing = listNotes(root).filter((p) => NOTE_SUBJECTS.includes(p.split("/")[0] ?? ""));
  const { spec, examples } = loadSpec(root);
  const today = localDay(new Date(now));

  step("notes-read", "已读取对话和笔记规范", "done");
  step("notes-plan", "规划要更新哪些笔记", "running");
  const plan = parseJson(
    await complete(
      models,
      ref,
      `你帮学习者决定：一次考研辅导会话的内容，应该写进 Obsidian 仓库里的哪几篇笔记。严格按下面的《笔记格式规范》的分类和「新内容放哪里」规则：\n<<<规范\n${spec}\n规范>>>`,
      `今天日期：${today}；会话标题：${title}

已有笔记（路径，不含 .md）：
${existing.map((t) => t.replace(/\.md$/, "")).join("\n") || "（还没有）"}

规则：
- 知识点优先补进对应的章节笔记（已有就 update，没有就按教材章节编号 create，如 数学/高数/02-导数与微分）。编号和章名照该课程总览里的章节表，不要自己数。
- 只有方法跨章节、或步骤和例题多到值得单独复习时，才 create/update 题型笔记（<科目>/<课程>/题型/题型名）。
- 会话里讲过、用到或学习者写错过的公式 / 定义 / 结论，update 或 create 该章的公式速查（<科目>/<课程>/公式速查/NN-章名，文件名与章节笔记相同）。
- 该课程有总览（00-…总览）时，新建章节笔记、或这次暴露了新的薄弱点，把总览也列为 update。
- 会话是复习已有章节时，目标就是那篇章节笔记（update），不要另建新笔记。
- 最多 4 篇；路径以 数学/、408/、英语/、政治/ 开头，不含 .md。${marks ? `\n${MARK_PLAN_RULE}` : ""}

只输出 JSON：{"targets":[{"path":"…","kind":"章节|题型|速查|总览","reason":"一句话：写进去什么"}]}

${beforeTranscript}会话记录（节选）：
${transcript.length > 24000 ? `${transcript.slice(0, 12000)}\n…\n${transcript.slice(-12000)}` : transcript}`,
      now,
      usage,
    ),
  );
  const targets = (Array.isArray(plan.targets) ? (plan.targets as Record<string, unknown>[]) : [])
    .map((t) => ({
      path: cleanNotePath(String(t.path ?? "")),
      kind: String(t.kind ?? ""),
      reason: String(t.reason ?? ""),
    }))
    .filter(
      (t) => NOTE_SUBJECTS.includes(t.path.split("/")[0] ?? "") && t.path.split("/").length >= 2,
    )
    .slice(0, 4);
  if (!targets.length) throw new Error("模型没有规划出要写的笔记，再试一次");
  // 会话里公式多时，确保对应章节的公式速查也在目标里（模型常把公式只写进章节笔记）
  if ((transcript.match(/\$[^$\n]{3,}\$/g) ?? []).length >= 6)
    for (const t of [...targets]) {
      const m = /^(.+)\/(\d{2}-[^/]+)\.md$/.exec(t.path);
      if (!m || /\/(公式速查|题型)$/.test(m[1] ?? "")) continue;
      const sheet = `${m[1]}/公式速查/${m[2]}.md`;
      if (targets.length < 5 && !targets.some((x) => x.path === sheet))
        targets.push({
          path: sheet,
          kind: "速查",
          reason:
            "把本次会话讲到、用到和学习者写错过的公式与结论补进速查表（已有的不重复，写错过的标 ★）",
        });
    }
  // 新建的章节笔记 / 速查，编号以总览章节表为准（模型会自己数错，真模型试讲时把第 10 章写成了 09）
  for (const t of targets) t.path = fixChapterNumber(root, t.path);
  const full = targets.map((t) => {
    const original = readNote(root, t.path);
    return { ...t, original, appendOnly: original != null && original.length > MAX_FULL };
  });
  step("notes-plan", `规划好了 · ${full.length} 篇`, "done");

  step("notes-write", `写笔记 · ${full.length} 篇`, "running");
  const writeFor = async (targets: typeof full) => {
    const targetText = targets
      .map((t) => {
        const p = t.path.replace(/\.md$/, "");
        if (t.original == null) return `### ${p}（新建，${t.kind}）\n要写：${t.reason}`;
        if (t.appendOnly)
          return `### ${p}（修改，${t.kind}，原文太长只追加）\n要写：${t.reason}\n原文最后 3000 字：\n<<<原文\n${t.original.slice(-3000)}\n原文>>>\n这一篇只输出要追加到末尾的新内容（完整的 ## 节），不要重复原文。`;
        return `### ${p}（修改，${t.kind}）\n要写：${t.reason}\n<<<原文\n${t.original}\n原文>>>`;
      })
      .join("\n\n");
    const raw = await complete(
      models,
      ref,
      `你把一次考研辅导会话的内容写进学习者的 Obsidian 笔记。以下是学习者仓库里的《笔记格式规范》，必须严格遵守：
<<<规范
${spec}
规范>>>
${examples.length ? `\n格式示例（只学格式，不要照抄内容）：\n${examples.map((e) => `<<<示例 ${e.path}\n${e.text}\n示例>>>`).join("\n")}\n` : ""}
${SESSION_RULES}

修改已有笔记的要求：
1. 输出修改后的**完整全文**；原有内容一律保留，只允许修正错误、调整位置、合并重复。
2. 只补**缺漏**：会话里讲到、但原笔记没写的知识点、方法、易错点，放进对应小节；原笔记已经写了的不要重复写。
3. 按上面的规则更新 ==高亮== 和 ★。
4. 例题只在比原来的更有代表性时替换，不增加数量；不要删掉原来的易错点。
5. 修改课程总览时，只更新对应章的状态和「薄弱的点」。
6. 公式速查：把会话里讲过、用到、学习者写错过的公式和结论补进对应小节的表格，已有的不重复。
7. 整理涉及讲解图的内容时，在相应小节中原样保留一行「〔图：图注〕」。

输出格式（不要 JSON、不要代码块包裹），每篇一段：
=== FILE: 路径（与下面给定的完全一致，不含 .md） ===
完整 Markdown
=== END ===`,
      `今天日期：${today}；会话标题：${title}

要写的笔记：
${targetText}

已有笔记（可用于双链）：
${existing.map((t) => t.replace(/\.md$/, "")).join("\n")}

${beforeTranscript}会话记录：
${transcript}`,
      now,
      usage,
    );
    return parseFiles(raw);
  };
  const files = await writeFor(full);
  // 先按完整路径对；对不上的才按文件名兜底，而且只在文件名唯一、那段输出还没被用掉时
  // （「公式速查/05-定积分」和章节笔记「05-定积分」同名，不能张冠李戴）
  const base = (p: string) => p.split("/").pop();
  const used = new Set(full.flatMap((t) => files.filter((f) => f.path === t.path)));
  const pick = (t: (typeof full)[number]) => {
    const exact = files.find((x) => x.path === t.path);
    if (exact) return exact;
    if (full.filter((x) => base(x.path) === base(t.path)).length > 1) return undefined;
    const loose = files.filter((x) => !used.has(x) && base(x.path) === base(t.path));
    if (loose.length !== 1) return undefined;
    used.add(loose[0] as (typeof files)[number]);
    return loose[0];
  };
  // 规划了但模型没写出来的篇，单独再写一次；还没有就告诉学生
  const firstMissed = full.filter((t) => !files.some((f) => f.path === t.path) && !pick(t));
  if (firstMissed.length) {
    step("notes-write", `补写漏掉的 ${firstMissed.length} 篇`, "running");
    files.push(...(await writeFor(firstMissed)));
  }
  const notes: NoteDraft[] = [];
  const missed: { path: string; reason: string }[] = [];
  for (const t of full) {
    const f = pick(t);
    if (!f) {
      missed.push({ path: t.path, reason: t.reason });
      continue;
    }
    const content =
      t.appendOnly && t.original ? `${t.original.trimEnd()}\n\n${f.content}` : f.content;
    const shrink = t.original ? 1 - content.length / t.original.length : 0;
    notes.push({
      path: t.path,
      kind: t.kind,
      reason: t.reason,
      action: t.original == null ? "create" : "update",
      content,
      originalHash: t.original == null ? null : hashText(t.original),
      warn:
        shrink > 0.15 ? `新内容比原来短了 ${Math.round(shrink * 100)}%，看一下有没有丢内容` : "",
    });
  }
  if (!notes.length) throw new Error("模型输出的笔记和规划对不上，再试一次");
  step(
    "notes-write",
    `写好了 · ${notes.length} 篇草稿${missed.length ? `，${missed.length} 篇没写出来` : ""}`,
    "done",
  );
  return { notes, missed };
}

/* ───────── 写入 ───────── */

/**
 * 写进笔记库。新建的：文件已经存在就不写；修改的：Obsidian 里改过（和起草时的原文对不上）就不写。
 * 覆盖前把原文备份到 backupDir/<时间>/<路径>。
 */
export function writeNotes(
  root: string,
  backupDir: string | null,
  notes: NoteDraft[],
  now: number,
) {
  const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
  return notes.map((n) => {
    try {
      const path = vaultRelative(n.path);
      const canonical = checkVault(root);
      const file = readNoteFile(canonical, path);
      const current = file?.text ?? null;
      if (n.action === "create" && current != null)
        return {
          path: n.path,
          ok: false,
          error: "这篇笔记已经有了（可能是刚在 Obsidian 里建的），没覆盖",
        };
      if (n.action === "update" && (current == null || hashText(current) !== n.originalHash))
        return {
          path: n.path,
          ok: false,
          error: "起草之后这篇笔记在 Obsidian 里改过，没覆盖；重新整理一次",
        };
      if (current != null && backupDir) {
        const b = join(backupDir, stamp, path);
        mkdirSync(dirname(b), { recursive: true });
        writeFileSync(b, current);
      }
      atomicNoteWrite(canonical, path, n.content, file);
      return { path: n.path, ok: true };
    } catch (err) {
      return { path: n.path, ok: false, error: (err as Error).message };
    }
  });
}
