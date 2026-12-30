/**
 * 「整理到笔记」（M3）：移植自插件 notes.cjs，按仓库里的《笔记格式规范》（笔记规范/笔记格式规范.md）决定写进哪几篇
 * （章节笔记 / 题型 / 公式速查 / 总览，最多 4 篇），修改已有笔记时保留原文只补缺漏；先出草稿给学生看，
 * 确认后才写。写之前检查 Obsidian 里有没有改过（改过就不覆盖），覆盖前把原文备份到数据目录。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Context } from "@earendil-works/pi-ai";
import { type FigureBlock, figureTranscript, localDay, SYLLABUS_LEAVES } from "@vesper/core";
import { answerEvents, type Database, messages, sessionMarks, sessions } from "@vesper/db";
import {
  isConnectionDrop,
  type ModelRef,
  type ModelService,
  type ModelStreamOptions,
} from "@vesper/models";
import { asc, eq } from "drizzle-orm";
import {
  checkDrafts,
  EditError,
  type Output,
  outputs,
  prepareOutput,
  relevance,
  rescueNew,
  selectNote,
  sourceOf,
  systemTokens,
  tokens,
  type View,
  writtenSoFar,
} from "./note-edit.ts";
import { noteFigures, writeNoteFigures } from "./note-figures.ts";
import {
  atomicNoteWrite,
  noteErrorText,
  readNoteFile,
  vaultNotes,
  vaultRelative,
} from "./note-files.ts";
import { legalSubjectPath, parsePlan, targetPath } from "./note-target.ts";
import {
  checkVault,
  cleanNotePath,
  hashText,
  listNotes,
  NOTE_SUBJECTS,
  readNote,
} from "./notes.ts";
import type { NoteDraft, NoteProgress, WidgetView } from "./types.ts";

const SPEC_PATH = "笔记规范/笔记格式规范.md";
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
- 被纠正过的题以纠正后结果为准，原判分说明不能推翻纠正。
- 不复述对话，不写问答体。
- 新建笔记的 frontmatter：source 写「由夕星会话整理（会话标题）」，created 写今天日期。修改已有笔记时保留原 frontmatter，source 末尾可补「；会话标题」。
- 双链只能链接确实存在的笔记或本次一起新建的笔记，写完整路径去掉 .md。
- 学习者标注的内容（见会话记录前的「学习者在会话里自己标注的内容」，没有就跳过这一条）优先于按做题对错推断：标为薄弱点的，把它对应的知识点写进笔记，关键句加 ==高亮==，即使这次做对了也加、原来有的也不去掉；没有真的写错过的不加 ★。标为重点的，把它对应的结论写进笔记并放在显眼的位置：核心结论用 > [!important]，公式写进公式速查；同一篇里 > [!important] 不超过 3 个，多出来的加粗关键词。标注是从讲解里选的原话，写进笔记时按规范改写成陈述句，不要照抄对话口吻，也不要写「学习者标注」这类字样。`;

/** 读规范，以及规范里「## 示例」一节链接到的笔记（每篇截 8000 字，只学格式） */
export function loadSpec(root: string) {
  let spec: string | null = null;
  try {
    spec = readNote(root, SPEC_PATH);
  } catch {
    // 规范读不了（比如是符号链接）就用简版，不耽误整理
  }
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
  correct: "无提示做对",
  hinted: "提示后做对",
  partial: "部分对",
  careless: "粗心错",
  wrong: "做错",
};
type Passage = { text: string; fixed: boolean };

/** 等距取样，首尾都取。字符数是 token 数的保守下界，不拆代理对。 */
function sampleText(text: string, room: number) {
  if (tokens(text) <= room) return text;
  const notice = "…（中间省略）…";
  if (room < tokens(notice) + 2) throw Error("没有足够窗口展示讲解，请换更大窗口的模型");
  const chars = Array.from(text);
  const count = Math.min(9, Math.max(2, Math.floor(room / 200)));
  const size = Math.floor((room - (count - 1) * tokens(notice)) / count);
  return Array.from({ length: count }, (_, i) => {
    const pos = Math.floor(((chars.length - size) * i) / (count - 1));
    return chars.slice(pos, pos + size).join("");
  }).join(notice);
}

/** 先留出全部依据，再将讲解预算按段均分，短段剩余的预算还给长段。 */
function transcriptFor(parts: Passage[], budget: number) {
  const full = parts.map((p) => p.text).join("\n\n");
  if (tokens(full) <= budget) return full;
  const facts = parts
    .filter((p) => p.fixed)
    .map((p) => p.text)
    .join("\n\n");
  const prose = parts.filter((p) => !p.fixed);
  const free = budget - tokens(facts) - 1;
  if (free <= 0)
    throw Error("题目、作答、标注和讲解图已超出所选模型窗口，请换更大窗口的模型。没有删减依据。");
  // 即使段落数多到每段连省略号都放不下，也均匀保留全文各处的讲解。
  if (free < parts.length + prose.length * 12) {
    return [facts, sampleText(prose.map((p) => p.text).join("\n\n"), free)].join("\n\n");
  }
  const lengths = prose.map((p) => tokens(p.text)).sort((a, b) => a - b);
  let room = free - parts.length;
  let share = 0;
  for (const [i, n] of lengths.entries()) {
    share = Math.floor(room / (lengths.length - i));
    if (n >= share) break;
    room -= n;
  }
  return parts.map((p) => (p.fixed ? p.text : sampleText(p.text, share))).join("\n\n");
}

async function sessionEvidence(
  database: Database,
  sessionId: string,
  widgetsOf: (id: string) => Promise<WidgetView[]>,
) {
  const rows = await database.db
    .select()
    .from(messages)
    .where(eq(messages.sessionId, sessionId))
    .orderBy(asc(messages.seq))
    .all();
  const widgets = await widgetsOf(sessionId);
  const parts: Passage[] = [];
  const figures: FigureBlock[] = [];
  const correct: string[] = [];
  const wrong: string[] = [];
  const fact = (text: string) => parts.push({ text, fixed: true });
  const prose = (text: string) => {
    for (const paragraph of text.split(/\n{2,}/))
      if (paragraph.trim()) parts.push({ text: paragraph, fixed: false });
  };
  const events = await database.db
    .select()
    .from(answerEvents)
    .where(eq(answerEvents.sessionId, sessionId))
    .all();
  const byId = new Map(events.map((e) => [e.id, e]));
  const stem = database.sqlite.prepare("SELECT stem FROM questions WHERE id=?");
  const points = database.sqlite.prepare(
    "SELECT DISTINCT point_id FROM question_points WHERE question_id=?",
  );
  function question(
    label: string,
    qid: string | null,
    question: string,
    answer: string,
    feedback: string,
    state: WidgetView["state"],
    eventId: string | null,
    pointIds: string[] = [],
  ) {
    const event = byId.get(eventId ?? "");
    if (event) byId.delete(event.id);
    const id = qid ?? event?.questionId;
    const mapped = event?.pointIds?.length
      ? event.pointIds
      : pointIds.length
        ? pointIds
        : id
          ? points.all(id).map((x) => String(x.point_id))
          : [];
    const topic = [...new Set([...pointIds, ...mapped])];
    const body = question || (id ? String(stem.get(id)?.stem ?? "") : "");
    const result = state?.result ?? event?.result;
    const score = state?.score ?? event?.score;
    const note = feedback || event?.feedback;
    const response =
      answer ||
      event?.answerText ||
      event?.answerChoice ||
      (event?.inkId || event?.photoPath ? "手写或图片" : "未记录");
    const asked = [...topic.map((x) => x.split("/").at(-1) ?? ""), body].join("\n");
    if (result === "correct" && !state?.unknown && !state?.skipped) correct.push(asked);
    else if (result || state?.unknown) wrong.push([asked, note].join("\n"));
    fact(
      [
        `【${label}】${body}`,
        `作答：${response}`,
        `${state?.corrected ? "纠正后" : ""}结果：${result ? RESULT_NAME[result] : "未判分"}`,
        score != null ? `得分：${score}/${state?.maxScore ?? event?.maxScore ?? "未知"}` : "",
        note ? `${state?.corrected ? "原判分说明（以纠正后结果为准）" : "判分说明"}：${note}` : "",
        topic.length ? `考点：${topic.join("、")}` : "",
      ]
        .filter(Boolean)
        .join(" "),
    );
  }
  function widget(w: WidgetView) {
    const { state: st, payload: p } = w;
    if (w.kind === "grading") {
      for (const [i, row] of (p.rows ?? []).entries()) {
        const state = st?.rows?.[i];
        question(
          `讲题批改 第${row.no}题`,
          row.questionId,
          "",
          row.answer,
          row.note,
          state ? { ...state, maxScore: row.maxScore } : null,
          state?.eventId ?? null,
          [row.point, ...(row.pointIds ?? [])],
        );
      }
    } else if (w.kind === "confirm")
      fact(`【确认问题】${p.stem} → ${st?.choice?.join("") ?? "未选"}`);
    else if (["choice", "multi", "blank", "essay"].includes(w.kind)) {
      const answer = st?.unknown
        ? "不会"
        : st?.skipped
          ? "跳过"
          : st?.text ||
            st?.choice?.join("") ||
            (st?.images?.length || st?.inkId ? "手写或图片" : "");
      question(
        "题目",
        w.questionId,
        [p.stem, ...(p.options ?? []).map((o) => `${o.key} ${o.text}`)].join("\n"),
        answer,
        st?.feedback ?? "",
        st,
        w.eventId,
      );
    }
  }
  const byMsg = new Map<string, WidgetView[]>();
  for (const w of widgets) byMsg.set(w.messageId, [...(byMsg.get(w.messageId) ?? []), w]);
  for (const r of rows) {
    if (r.role === "user") {
      for (const p of r.parts) {
        if (p.type === "text") prose(`学习者：${p.text}`);
        else if (p.type === "quote") fact(`学习者并入的支线结论（关于「${p.quote}」）：${p.text}`);
        else if (p.type === "image") fact("学习者：（发了一张图片）");
      }
    } else if (r.role === "assistant") {
      let text: string[] = [];
      const flush = () => {
        if (text.join("").trim()) prose(`老师：${text.join("\n")}`);
        text = [];
      };
      for (const p of r.parts) {
        if (p.type === "text") text.push(p.text);
        if (p.type === "figure") {
          flush();
          figures.push(p);
          fact(figureTranscript(p).replace(/^〔图：/, `〔图${figures.length}：`));
        }
      }
      flush();
    }
    for (const w of byMsg.get(r.id) ?? []) widget(w);
    byMsg.delete(r.id);
  }
  for (const group of byMsg.values()) for (const w of group) widget(w);
  // 导入会话可能只有作答事件，没有对应的题卡。
  for (const e of byId.values()) question("题目", e.questionId, "", "", "", null, e.id);
  return { parts, correct, wrong, figures };
}

export async function sessionTranscript(
  database: Database,
  sessionId: string,
  widgetsOf: (id: string) => Promise<WidgetView[]>,
  max = Infinity,
) {
  return transcriptFor((await sessionEvidence(database, sessionId, widgetsOf)).parts, max);
}

async function markedExcerpts(database: Database, sessionId: string) {
  const rows = await database.db
    .select({ kind: sessionMarks.kind, quote: sessionMarks.quote, points: sessionMarks.pointIds })
    .from(sessionMarks)
    .innerJoin(messages, eq(messages.id, sessionMarks.messageId))
    .where(eq(sessionMarks.sessionId, sessionId))
    .orderBy(asc(messages.seq), asc(sessionMarks.createdAt), asc(sessionMarks.id))
    .all();
  const weak: string[] = [],
    key: string[] = [];
  for (const row of rows)
    (row.kind === "weak" ? weak : key).push(row.quote.replace(/[\r\n\u2028\u2029]+/g, " "));
  const text = rows.length
    ? [
        "学习者在会话里自己标注的内容（他选中文字标的，整理时必须用上）：",
        ...(weak.length
          ? ["薄弱点（他觉得没掌握、容易忘的）：", ...weak.map((x) => `- ${x}`)]
          : []),
        ...(key.length ? ["重点（他觉得重要、要记住的）：", ...key.map((x) => `- ${x}`)] : []),
      ].join("\n")
    : "";
  return { weak, text, points: rows.flatMap((r) => (r.kind === "weak" ? (r.points ?? []) : [])) };
}

const MARK_PLAN_RULE =
  "- 学习者标注的薄弱点和重点都要有地方写：目标笔记要能覆盖到它们所属的章节；标了薄弱点的章节，该课程有总览时把总览也列为 update。";

/* ───────── 草稿 ───────── */

const MAX_DROP_RETRIES = 2;
/** 自定义接口的目录里没有输出上限，默认的 8192 连思考带正文不够写一篇新笔记 */
const CUSTOM_OUTPUT = 32768;
/** 平均每篇新笔记分不到这么多输出时，一篇一篇写 */
const OUTPUT_PER_NOTE = 10000;
const CUT_OFF =
  "模型的输出上限不够，没写完就停了。换输出上限更大的模型，或把整理笔记模型的思考程度调低";

const pause = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((done) => {
    if (!ms || signal?.aborted) return done();
    const timer = setTimeout(finish, ms);
    function finish() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      done();
    }
    signal?.addEventListener("abort", finish);
  });

/** 输出被思考占满时，重来那次少想一点。本来就想得少的不动。 */
const quicker = (ref: ModelRef): ModelRef =>
  ref.thinking === "off" || ref.thinking === "minimal" ? ref : { ...ref, thinking: "low" };

/**
 * 调一次模型，拿回整段文字（不带工具）。草稿写完才给学生看，连接断了可以从头重来。
 * 接口不认放宽后的输出上限时，退回目录里的值。
 */
async function complete(
  models: ModelService,
  ref: ModelRef,
  system: string,
  text: string,
  now: number,
  opts: ModelStreamOptions & { maxTokens: number; safeTokens: number; retryDelayMs: number },
  onText?: (soFar: string) => void,
) {
  const ctx: Context = {
    systemPrompt: system,
    messages: [{ role: "user", content: text, timestamp: now }],
  };
  const { safeTokens, retryDelayMs, ...stream } = opts;
  for (let drops = 0; ; ) {
    let out = "";
    let err = "";
    let cut = false;
    const onMessage: ModelStreamOptions["onMessage"] = (m) => {
      cut = m.stopReason === "length";
    };
    for await (const ev of models.stream(ref, ctx, { ...stream, onMessage })) {
      if (ev.type === "text") {
        out += ev.delta;
        onText?.(out);
      } else if (ev.type === "error") err = ev.message;
    }
    if (!err) return { text: out, cut };
    if (stream.signal?.aborted) throw new Error(err);
    if (isConnectionDrop(err) && drops < MAX_DROP_RETRIES) {
      drops++;
      await pause(retryDelayMs, stream.signal);
    } else if (
      stream.maxTokens > safeTokens &&
      /max_(?:completion_|output_|new_)?tokens/i.test(err)
    ) {
      stream.maxTokens = safeTokens;
      // 后面几次也别再试
      opts.maxTokens = safeTokens;
    } else throw new Error(err);
  }
}

/**
 * 新建的「NN-章名」笔记（章节笔记或公式速查）：课程总览（00-…总览）的章节表里有同名的章，就用那里的编号。
 * 已有的文件、总览里找不到这一章的，原样返回。
 */
export function fixChapterNumber(root: string, rel: string, existing?: string[]): string {
  const m = /^(.+?)(\/公式速查)?\/(\d{2})-([^/]+?)(\.md)?$/.exec(rel);
  if (!m || m[3] === "00" || readNote(root, rel) != null) return rel;
  const course = m[1] as string;
  const overview = (existing ?? listNotes(root)).find((p) =>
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
  return outputs(raw)
    .filter((x) => x.mode === "FILE")
    .map((x) => ({ path: x.path, content: newFile(x.body) }));
}
const newFile = (body: string) => `${body.replace(/^\s*\n/, "").trimEnd()}\n`;
const MAX_TARGETS = 4;
const base = (p: string) => p.split("/").at(-1) ?? "";
const withoutExt = (p: string) => p.replace(/\.md$/i, "");
type Target = { path: string; kind: string; reason: string };
type Planned = Target & { src: ReturnType<typeof sourceOf> | null };

/** 只消费一次。重试也保留原规划的重名信息，不能把同名的章节当成速查。 */
function matchPaths(all: Target[], batch: Target[], files: Output[]) {
  const matches = new Map<string, Output>();
  for (const t of batch) {
    const exact = files.filter((f) => f.path === t.path);
    if (exact.length === 1 && exact[0]) matches.set(t.path, exact[0]);
  }
  const used = new Set(matches.values());
  const sheet = (p: string) => p.includes("/公式速查/");
  for (const t of batch) {
    if (
      matches.has(t.path) ||
      all.some(
        (x) =>
          x.path !== t.path &&
          base(x.path) === base(t.path) &&
          (sheet(x.path) !== sheet(t.path) || !matches.has(x.path)),
      )
    )
      continue;
    const candidates = files.filter(
      (f) =>
        !used.has(f) &&
        base(f.path) === base(t.path) &&
        (!f.path.includes("/") || t.path.endsWith(`/${f.path}`)),
    );
    if (candidates.length === 1 && candidates[0]) {
      used.add(candidates[0]);
      matches.set(t.path, candidates[0]);
    }
  }
  return matches;
}

/** 先按课程和文件名收窄。大目录给强相关项、总览和代表性的路径，保留未列篇数。 */
function candidates(paths: string[], subject: string, query: string, room: number) {
  const score = relevance(query);
  const courses = new Set<string>();
  const aliases: Record<string, string> = {
    高数: "高等数学",
    线代: "线性代数",
    概率论: "概率论与数理统计",
  };
  // 没有点名课程或同名文件时，也能从本次考点推断「行列式」属于线代。
  const modules = new Set<string>();
  for (const leaf of SYLLABUS_LEAVES) {
    const [module, chapter] = leaf.path;
    if (!module || (subject && leaf.subject !== subject)) continue;
    if (
      [chapter, leaf.name, ...leaf.kw].some(
        (term) => term && term.length >= 2 && query.includes(term),
      )
    )
      modules.add(`${leaf.subject}/${module}`);
  }
  const ranked = paths.map((path) => {
    const [sub, course] = path.split("/");
    const folder = `${sub}/${course}`;
    const name = withoutExt(base(path)).replace(/^\d+-/, "");
    const rank = (query.includes(name) ? 100 : 0) + score(name);
    if (
      course &&
      (!subject || subject === sub) &&
      (query.includes(course) ||
        query.includes(aliases[course] ?? course) ||
        modules.has(`${sub}/${aliases[course] ?? course}`) ||
        rank >= 100)
    )
      courses.add(folder);
    return { path, folder, rank, same: subject === sub };
  });
  const choices = ranked.filter(
    (x) =>
      courses.has(x.folder) ||
      x.rank > 0 ||
      (!courses.size && x.same && base(x.path).startsWith("00-")),
  );
  const priority = (x: (typeof ranked)[number]) =>
    x.rank * 10 +
    Number(courses.has(x.folder)) * 3 +
    Number(base(x.path).startsWith("00-")) * 2 +
    Number(x.same);
  choices.sort((a, b) => priority(b) - priority(a));
  const selected: string[] = [];
  // 同分时兼顾目录开头和末尾。
  for (let i = 0; i < choices.length; ) {
    let end = i + 1;
    const first = choices[i];
    if (!first) break;
    while (end < choices.length && priority(choices[end] as typeof first) === priority(first))
      end++;
    for (let a = i, b = end - 1; a <= b; a++, b--) {
      for (const item of a === b ? [choices[a]] : [choices[a], choices[b]]) {
        if (!item) continue;
        const cost = tokens(item.path) + 1;
        if (cost > room) continue;
        selected.push(item.path);
        room -= cost;
      }
    }
    i = end;
  }
  return selected;
}
function directory(selected: string[], total: number) {
  return `${selected.map(withoutExt).join("\n") || "（没有匹配的笔记）"}\n还有 ${total - selected.length} 篇未列。`;
}

function correction(error: unknown, t: Planned, room: number) {
  const reason = (error as Error).message;
  const visible: { start: number; end: number }[] = [];
  const snippets: string[] = [];
  if (error instanceof EditError && t.src) {
    const size = Math.floor(room / Math.max(1, error.nearby.length));
    for (const place of error.nearby) {
      const start = Math.max(0, place.start - Math.floor(size / 3));
      const end = Math.min(t.src.text.length, start + size);
      visible.push({ start, end });
      snippets.push(t.src.text.slice(start, end));
    }
  }
  return { visible, prompt: [reason, ...snippets].join("\n附近原文：\n") };
}

/**
 * 把一个会话整理成笔记草稿：① 规划写进哪几篇（最多 4 篇）② 按规范写出来。
 * `step` 报进度（界面上显示成工具调用那样的一行）。
 */
export async function draftNotes(input: {
  filesDir?: string;
  renderFigure?: (block: FigureBlock) => Promise<{ png: Uint8Array; width: number }>;
  database: Database;
  models: ModelService;
  ref: ModelRef;
  slot: "notes" | "main";
  root: string;
  sessionId: string;
  widgetsOf: (sessionId: string) => Promise<WidgetView[]>;
  now: number;
  signal?: AbortSignal;
  /** 连接断开后隔多久重来（毫秒），默认 800 */
  retryDelayMs?: number;
  step: (id: string, summary: string, status: "running" | "done") => void;
  /** 写笔记时每篇的进度，最多每 0.2 秒一次 */
  progress?: (progress: NoteProgress) => void;
}): Promise<{ notes: NoteDraft[]; missed: { path: string; reason: string }[] }> {
  const { database, models, ref, slot, root, sessionId, now, signal, step } = input;

  const s = await database.db.select().from(sessions).where(eq(sessions.id, sessionId)).get();
  const title = s?.title ?? "";
  step("notes-read", "读取对话和笔记规范", "running");
  const { parts, correct, wrong, figures } = await sessionEvidence(
    database,
    sessionId,
    input.widgetsOf,
  );
  const putFigures = noteFigures(figures, input);
  const marks = await markedExcerpts(database, sessionId);
  const transcript = transcriptFor(parts, Infinity);
  if (transcript.length < 200 && !marks.text && !parts.some((p) => p.fixed))
    throw Error("这个会话内容太少，还没有可以整理的笔记");
  const proof = { correct, wrong, weak: [...marks.weak, ...marks.points] };
  const beforeTranscript = marks.text
    ? `${marks.text}${marks.points.length ? `\n薄弱标注对应考点：${[...new Set(marks.points)].join("、")}` : ""}\n\n`
    : "";
  const query = [title, ...marks.points, marks.text, transcript].join("\n");
  const allPaths = [...vaultNotes(checkVault(root))];
  const existing = allPaths.filter((p) => NOTE_SUBJECTS.includes(p.split("/")[0] ?? ""));
  const model = models.getModel(ref);
  if (!model) throw Error("找不到整理笔记的模型");
  const quarter = Math.ceil(model.contextWindow / 4);
  const safeTokens = Math.min(model.maxTokens, quarter);
  const maxTokens = ref.provider.startsWith("custom-")
    ? Math.max(safeTokens, Math.min(CUSTOM_OUTPUT, quarter))
    : safeTokens;
  const usage = {
    purpose: "notes" as const,
    slot,
    sessionId,
    maxTokens,
    safeTokens,
    retryDelayMs: input.retryDelayMs ?? 800,
    ...(signal ? { signal } : {}),
  } satisfies Parameters<typeof complete>[5];
  const budget = model.contextWindow - maxTokens - 256;
  const selected = candidates(
    existing,
    s?.subject ?? "",
    query,
    Math.min(budget / 10, Math.sqrt(budget) * 2),
  );
  const { spec, examples } = loadSpec(root);
  const today = localDay(new Date(now));
  const planSystem = `你帮学习者决定：一次考研辅导会话的内容，应该写进 Obsidian 仓库里的哪几篇笔记。严格按下面的《笔记格式规范》的分类和「新内容放哪里」规则：\n<<<规范\n${spec}\n规范>>>`;
  const planText = `今天日期：${today}；会话标题：${title}

已有笔记候选（路径，不含 .md）：
${directory(selected, existing.length)}

规则：
- 知识点优先补进对应的章节笔记（已有就 update，没有就按教材章节编号 create，如 数学/高数/02-导数与微分）。编号和章名照该课程总览里的章节表，不要自己数。
- 只有方法跨章节、或步骤和例题多到值得单独复习时，才 create/update 题型笔记（<科目>/<课程>/题型/题型名）。
- 会话里讲过、用到或学习者写错过的公式 / 定义 / 结论，update 或 create 该章的公式速查（<科目>/<课程>/公式速查/NN-章名，文件名与章节笔记相同）。
- 该课程有总览（00-…总览）时，新建章节笔记、或这次暴露了新的薄弱点，把总览也列为 update。
- 会话是复习已有章节时，目标就是那篇章节笔记（update），不要另建新笔记。
- 总计最多 ${MAX_TARGETS} 篇（含公式速查）；路径以 数学/、408/、英语/、政治/ 开头，不含 .md。${marks.text ? `\n${MARK_PLAN_RULE}` : ""}

只输出 JSON：{"targets":[{"path":"…","kind":"章节|题型|速查|总览","reason":"一句话：写进去什么"}]}

${beforeTranscript}会话记录（节选）：
`;
  step("notes-read", "已读取对话和笔记规范", "done");
  step("notes-plan", "规划要更新哪些笔记", "running");
  const fixed = tokens(
    parts
      .filter((p) => p.fixed)
      .map((p) => p.text)
      .join("\n\n"),
  );
  const excerpt = transcriptFor(
    parts,
    Math.min(budget - systemTokens(planSystem) - tokens(planText), fixed + Math.floor(budget / 5)),
  );
  const targets: Target[] = [];
  const missed: { path: string; reason: string }[] = [];
  function add(t: Target) {
    if (!targets.some((x) => x.path === t.path)) targets.push(t);
  }
  let problem = "";
  let cut = false;
  for (let attempt = 0; attempt < 2 && !targets.length; attempt++) {
    const again = problem ? `\n\n上次的回答不能用：${problem}。请重新回答，只输出 JSON。` : "";
    const reply = await complete(
      models,
      cut ? quicker(ref) : ref,
      planSystem,
      planText + excerpt + again,
      now,
      usage,
    );
    cut = reply.cut;
    missed.length = 0;
    const planned = parsePlan(reply.text);
    for (const t of planned) {
      const path = targetPath(t.path, existing, s?.subject ?? "");
      try {
        if (!path) throw Error("看不出该放在哪个科目下");
        add({ ...t, path: fixChapterNumber(root, path, existing) });
      } catch (err) {
        missed.push({ path: t.path, reason: noteErrorText(err) });
      }
    }
    problem = cut
      ? "没写完就到输出上限了"
      : planned.length
        ? `路径要以 ${NOTE_SUBJECTS.map((x) => `${x}/`).join("、")} 开头`
        : "没有找到 targets";
  }
  if (!targets.length)
    throw Error(cut ? CUT_OFF : "模型没有规划出要写的笔记，再试一次，或换个模型");
  if ((transcript.match(/\$[^$\n]{3,}\$/g) ?? []).length >= 6) {
    for (const t of [...targets]) {
      const m = /^(.+)\/((?!00-)\d{2}-[^/]+\.md)$/.exec(t.path);
      if (!m || /\/(公式速查|题型)$/.test(m[1] ?? "") || t.kind === "总览") continue;
      add({
        path: `${m[1]}/公式速查/${m[2]}`,
        kind: "速查",
        reason:
          "把本次会话讲到、用到和学习者写错过的公式与结论补进速查表（已有的不重复，写错过的标 ★）",
      });
    }
  }
  for (const t of targets.slice(MAX_TARGETS))
    missed.push({ path: t.path, reason: `本次最多整理 ${MAX_TARGETS} 篇，含公式速查` });
  const full = targets.slice(0, MAX_TARGETS).flatMap((t): Planned[] => {
    try {
      const original = readNote(root, t.path);
      return [{ ...t, src: original == null ? null : sourceOf(original) }];
    } catch (err) {
      missed.push({ path: t.path, reason: noteErrorText(err) });
      return [];
    }
  });
  step("notes-plan", `规划好了 · ${full.length} 篇`, "done");
  step("notes-write", `写笔记 · ${full.length} 篇`, "running");
  // 示例仅用于格式，窗口紧张时先让位给规范、会话依据和原文。
  const exampleRoom = (budget - fixed - tokens(beforeTranscript) - tokens(spec)) / 12;
  const samples = examples.filter((e) => tokens(e.text) < exampleRoom);
  const system = `你把一次考研辅导会话的内容写进学习者的 Obsidian 笔记。以下是学习者仓库里的《笔记格式规范》，必须严格遵守：
<<<规范
${spec}
规范>>>
${samples.length ? `\n格式示例（只学格式，不要照抄内容）：\n${samples.map((e) => `<<<示例 ${e.path}\n${e.text}\n示例>>>`).join("\n")}\n` : ""}
${SESSION_RULES}

修改已有笔记的要求：
1. 只输出局部替换，不能重写全文；原有内容一律保留，只允许修正错误、调整位置、合并重复。
2. 只补**缺漏**：会话里讲到、但原笔记没写的知识点、方法、易错点，放进对应小节；原笔记已经写了的不要重复写。
3. 按上面的规则更新 ==高亮== 和 ★。
4. 例题只在比原来的更有代表性时替换，不增加数量；不要删掉原来的易错点。
5. 修改课程总览时，只更新对应章的状态和「薄弱的点」。
6. 公式速查：把会话里讲过、用到、学习者写错过的公式和结论补进对应小节的表格，已有的不重复。
7. 讲解图在会话记录里写作〔图1：图注〕。整理到图所讲的内容时，在相应小节单独写一行〔图1〕，程序会换成图片和图注。同一张图只放一次。公式速查和课程总览不放图。

输出格式（不要 JSON、不要代码块包裹），每篇一段。路径与下面给定的完全一致，不含 .md。
已有笔记只用 EDIT。在可见原文中逐字复制能唯一定位的一段，空格也要相同。各组不能重叠。新增时把相邻原文替换成原文加新内容。可重复多组，分隔行单独一行：
=== EDIT: 路径 ===
${["<<<<<<< 原文", "原文片段", "======= 替换", "替换后的内容", ">>>>>>>"].join("\n")}
=== END ===
只有新建笔记才用 FILE：
=== FILE: 路径 ===
完整 Markdown
=== END ===`;
  const links = selected.filter((p) => !full.some((t) => t.path === p)).slice(0, 16);
  const instructions = `今天日期：${today}；会话标题：${title}

已有笔记候选（可用于双链）：
${directory(links, existing.length)}

${beforeTranscript}会话记录：
`;
  const ready = new Map<string, NoteDraft | (() => Promise<NoteDraft>)>();
  const failures = new Map<string, ReturnType<typeof correction>>();
  const cutOff = new Set<string>();
  const rows: NoteProgress["files"] = full.map((t) => ({
    path: withoutExt(t.path),
    status: "todo",
    chars: 0,
  }));
  /** 边收边报：写完的打勾，正在写的涨字数。重写的几篇从头计。 */
  function follow(batch: Planned[], retry: boolean) {
    const own = batch.flatMap((t) => rows.find((r) => r.path === withoutExt(t.path)) ?? []);
    for (const row of own) Object.assign(row, { status: "todo", chars: 0 });
    if (own[0]) own[0].status = "running";
    let sentAt = 0;
    const send = (line: string) => {
      sentAt = Date.now();
      input.progress?.({
        files: rows.map((r) => ({ ...r })),
        line,
        ...(retry ? { retry: true as const } : {}),
      });
    };
    send("");
    return {
      text(soFar: string) {
        if (!input.progress || Date.now() - sentAt < 200) return;
        const { files, line } = writtenSoFar(soFar);
        for (const f of files) {
          const row = own.find((r) => r.path === withoutExt(f.path));
          if (row) Object.assign(row, { status: f.done ? "done" : "running", chars: f.chars });
        }
        // 上一篇刚写完、下一篇还没开头时，也要有一篇是正在写
        if (!own.some((r) => r.status === "running")) {
          const next = own.find((r) => r.status === "todo");
          if (next) next.status = "running";
        }
        send(line);
      },
      end(raw: string) {
        for (const f of writtenSoFar(raw).files) {
          const row = own.find((r) => r.path === withoutExt(f.path));
          if (row) row.chars = f.chars;
        }
        for (const row of own) row.status = "done";
        send("");
      },
    };
  }
  async function writeFor(batch: Planned[], retry = false, compact = false): Promise<void> {
    const heading = (t: Planned) =>
      `### ${withoutExt(t.path)}（${t.src ? "修改" : "新建"}，${t.kind}）\n要写：${t.reason}\n${retry ? `${t.src ? "上次有误，请重写本篇全部修改组。" : "上次没有写成，请重新给出全文，写得精简些，FILE 和 END 两行都要有。"}${failures.get(t.path)?.prompt}\n` : ""}`;
    // 分开写的几篇也要知道彼此，才能互相链接
    const siblings =
      batch.length < full.length
        ? `本次一起整理的笔记（可以互相双链，这次只写后面列出要写的）：\n${full.map((t) => withoutExt(t.path)).join("\n")}\n\n`
        : "";
    const available =
      budget -
      systemTokens(system) -
      tokens(instructions) -
      tokens(siblings) -
      batch.reduce((n, t) => n + tokens(heading(t)) + 32, 0);
    const updates = batch.filter((t) => t.src);
    const sizes = updates.map((t) => tokens(t.src?.text ?? "")).sort((a, b) => a - b);
    const fullCost = sizes.reduce((sum, n) => sum + n, 0);
    // 全文能装下就给足，短篇没用到的空间让给同批长篇。
    const lecture = transcriptFor(
      parts,
      Math.min(
        available,
        compact
          ? fixed + Math.max(12, Math.floor((available - fixed) / 20))
          : Math.max(available - fullCost, fixed + Math.floor((available - fixed) * 0.4)),
      ),
    );
    let space = available - tokens(lecture);
    let room = 0;
    for (const [i, n] of sizes.entries()) {
      room = Math.floor(space / (sizes.length - i));
      if (n >= room) break;
      space -= n;
    }
    const views = new Map<string, View>();
    const prompts: string[] = [];
    for (const t of batch) {
      if (!t.src) {
        prompts.push(heading(t));
        continue;
      }
      try {
        const view = selectNote(t.src, room, `${query}\n${t.path}\n${t.reason}`);
        views.set(t.path, view);
        prompts.push(`${heading(t)}<<<原文\n${view.prompt}\n原文>>>`);
      } catch (err) {
        if (batch.length > 1) {
          for (const one of batch) await writeFor([one], retry);
          return;
        }
        if (!compact) return writeFor(batch, retry, true);
        missed.push({ path: t.path, reason: (err as Error).message });
        return;
      }
    }
    const request = `${instructions}${lecture}\n\n${siblings}要写的笔记：\n${prompts.join("\n\n")}`;
    const writing = follow(batch, retry);
    const { text: raw, cut } = await complete(
      models,
      retry && batch.some((t) => cutOff.has(t.path)) ? quicker(ref) : ref,
      system,
      request,
      now,
      usage,
      writing.text,
    );
    writing.end(raw);
    const files = outputs(raw).map((f) =>
      full.some((t) => t.path === f.path) ? f : { ...f, path: legalSubjectPath(f.path) },
    );
    const only = batch.length === 1 ? batch[0] : undefined;
    let rescued = "";
    if (!files.length && only && !cut && raw.trim()) {
      if (!only.src) {
        // 正文是完整的，只是漏了格式行
        const found = rescueNew(raw);
        if (found) {
          files.push({ ...found, path: found.path ? legalSubjectPath(found.path) : only.path });
          rescued = found.warn;
        }
      } else if (!/^=== /m.test(raw))
        files.push({ path: only.path, mode: "FILE", body: raw.replace(/\r\n?/g, "\n") });
    }
    const matched = matchPaths(full, batch, files);
    const pending: Planned[] = [];
    for (const t of batch) {
      const { src, path, kind, reason } = t;
      try {
        const f = matched.get(path);
        if (!f?.body.trim()) {
          if (cut) cutOff.add(path);
          throw Error(cut ? CUT_OFF : `${reason ? `${reason}，` : ""}未收到路径唯一匹配的内容`);
        }
        // 新笔记写成 EDIT 但给的是全文，照样能用
        if (!src && f.mode !== "FILE" && /^<<<<<<< /m.test(f.body))
          throw Error("新建笔记请按 FILE 格式给出全文");
        signal?.throwIfAborted();
        const update = src
          ? prepareOutput(
              src,
              f,
              [...(views.get(path)?.visible ?? []), ...(failures.get(path)?.visible ?? [])],
              proof,
              retry,
            )
          : null;
        const create = { before: "", after: src ? "" : newFile(f.body) };
        const edits = update?.edits ?? [create];
        const compose = (): NoteDraft => {
          const content = create.after;
          const result = update
            ? update.apply()
            : {
                content,
                warn: rescued,
                changes: [
                  {
                    section: sourceOf(content).lines.find((l) => l.heading)?.section ?? "篇首",
                    before: "",
                    after: content,
                  },
                ],
              };
          return {
            path,
            kind,
            reason,
            action: src ? "update" : "create",
            originalHash: src ? hashText(src.raw) : null,
            ...result,
          };
        };
        // 分篇写和补写都结束后再按草稿顺序放图，不让后写的前一篇丢掉首处引用。
        if (edits.some((p) => p.after.includes("〔图"))) {
          const allow = kind !== "速查" && kind !== "总览" && !/\/公式速查\/|\/00-/.test(path);
          ready.set(path, () => putFigures(edits, src?.text ?? "", allow, compose));
        } else ready.set(path, compose());
      } catch (err) {
        signal?.throwIfAborted();
        if (retry) missed.push({ path, reason: (err as Error).message });
        else {
          failures.set(path, correction(err, t, Math.floor(budget / 40)));
          pending.push(t);
        }
      }
    }
    if (pending.length) {
      step("notes-write", `重新核对 ${pending.length} 篇`, "running");
      // 修改的一起补；新建的要写全文，一篇一篇来，不会再挤掉彼此
      const updates = pending.filter((t) => t.src);
      if (updates.length) await keepDone(updates, true);
      for (const t of pending) if (!t.src) await keepDone([t], true);
    }
  }
  /** 后面的出错时留下已经写好的几篇，没写成的列出来 */
  async function keepDone(batch: Planned[], retry = false) {
    try {
      await writeFor(batch, retry);
    } catch (err) {
      if (signal?.aborted || !ready.size) throw err;
      for (const { path } of batch)
        if (!ready.has(path) && !missed.some((m) => m.path === path))
          missed.push({ path, reason: (err as Error).message });
    }
  }
  const created = full.filter((t) => !t.src);
  if (created.length > 1 && maxTokens / created.length < OUTPUT_PER_NOTE) {
    const updates = full.filter((t) => t.src);
    if (updates.length) await keepDone(updates);
    for (const t of created) await keepDone([t]);
  } else if (full.length) await writeFor(full);
  const notes: NoteDraft[] = [];
  for (const t of full) {
    const { path } = t;
    for (;;) {
      signal?.throwIfAborted();
      const item = ready.get(path);
      if (!item) break;
      try {
        notes.push(typeof item === "function" ? await item() : item);
        break;
      } catch (err) {
        signal?.throwIfAborted();
        // 例如删去无效占位后整篇变空，仍按原有规则只补写一次。
        if (failures.has(path)) {
          missed.push({ path, reason: (err as Error).message });
          break;
        }
        ready.delete(path);
        failures.set(path, correction(err, t, Math.floor(budget / 40)));
        await keepDone([t], true);
      }
    }
  }
  checkDrafts(notes, allPaths, (path) => full.find((t) => t.path === path)?.src?.raw);
  step(
    "notes-write",
    `写好了 · ${notes.length} 篇草稿${missed.length ? `，${missed.length} 篇待处理` : ""}`,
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
  filesDir?: string,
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
      if (n.figures?.length) writeNoteFigures(canonical, filesDir, n.figures);
      if (current != null && backupDir) {
        const b = join(backupDir, stamp, path);
        mkdirSync(dirname(b), { recursive: true });
        writeFileSync(b, current);
      }
      atomicNoteWrite(canonical, path, n.content, file);
      return { path: n.path, ok: true };
    } catch (err) {
      return { path: n.path, ok: false, error: noteErrorText(err) };
    }
  });
}
