/** 「看答案」用主模型独立生成标准解析，同一道题在会话和错题本共用。 */
import { createHash } from "node:crypto";
import { extname } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Context } from "@earendil-works/pi-ai";
import { readQuestionKnowledge } from "@vesper/db";
import type { SlotConfig } from "@vesper/models";
import { IMAGE_TYPES, readImageBase64 } from "../files.ts";
import { pointInfo, type QuestionDetail } from "./bank.ts";
import { ModelUnavailable } from "./llm.ts";
import type { GradeDeps } from "./practice.ts";

export const SOLUTION_PROMPT_VERSION = 1;
export const SOLUTION_PROMPT = String.raw`你是考研阅卷组的老师，给一道题写标准答案。学生答完题后照着看，要求和考试评分标准一样完整、规范，一眼能看清每一步。

【怎么写过程】
- 写考场上能拿满分的完整过程：该写的条件、定理名、代换、定义域、分类讨论、结论句都写出来；不跳步，不写「显然」「易得」代替推导。
- 按小问分，每小问按步骤分。一步只做一件事，有一个短标题（不超过 14 个字，说这一步在干什么）。
- 不要挤在一起：每个等式、每次变形单独一行，用 $$…$$ 独立成行；连等超过两个等号就拆成多行（$$\begin{aligned}…\end{aligned}$$，每个等号一行对齐）。文字句子和公式行交替，一段文字不超过两句。
- 选择题：先写能直接得出答案的完整推导，最后一步逐个说明其余选项错在哪（每个选项单独一行）。填空题：写出完整推导到最后结果。证明题：写清已知、要证、依据的定理和它的条件。
- 408：代码题先写算法思想，再写带注释的完整代码（${"```"}c 代码块），最后写时间和空间复杂度；计算题列出公式、代入、结果和单位；概念题分点写，每点一行。
- 英语：选择题写定位句（原文摘一句）、依据、其余选项错因；翻译给参考译文并逐个说明难点结构；作文给范文并标出结构。政治：按得分点分条写，每条先写原理再联系材料。
- 记号和题目一致，高中和考研大纲外的结论不用。

【关键说明】
- 在容易错、容易漏、决定成败的步骤后面写关键说明，说清为什么这样做、条件是什么、常见错法。全题 2–5 条，不是每步都写；一条不超过 60 字。

【考法、知识点、技巧】
- 考法：名称用给你的标注；没有标注就自己概括。写清这类题怎么出、题目里出现什么特征就想到它。
- 知识点：列这道题真正用到的，名称优先用给你的标注；每个写一句内容（公式写全、条件写全）和用在第几小问第几步。
- 技巧：2–4 条，能迁移到同类题的做法、更快的解法、检验办法；更快的解法要写得能照着做。不写空话。

【答案必须对】
- 给了标准答案时，过程要推到这个答案。自己先完整解一遍再写。你确信标准答案有错时，按你的正确过程写，并在「存疑」里写清哪里不一致；只是方法不同不算存疑。
- 题库解析只作参考，可能有错、不完整，不要照抄它的排版。
- 看不到图又必须用图时，在「存疑」里写明，其余能写的照写。

【输出格式】
严格按下面的分隔行输出，不要有别的内容。数学公式用 $…$ 和 $$…$$，不要用 \( \) 或 \[ \]。没有小问就只写一个「=== 小问 ===」。「存疑」没有就整段不写；「关键」没有就不写那一行标记。

=== 答案 ===
最后答案（多小问时每问单独一行：(1) …）
=== 小问 (1) ===
--- 步骤：短标题
过程
--- 关键
这一步的关键说明
--- 步骤：短标题
过程
=== 考法 ===
名称：…
怎么出：…
特征：…
=== 知识点 ===
- 名称 | 所属章节 | 内容和用在哪一步
=== 技巧 ===
- …
=== 存疑 ===
…`;

interface SolutionStep {
  title: string;
  body: string;
  note?: string;
}

export interface SolutionContent {
  answer: string;
  parts: { name?: string; steps: SolutionStep[] }[];
  pattern: { name: string; how: string; signal: string };
  points: { name: string; where?: string; use: string }[];
  tips: string[];
  doubt?: string;
}

export interface SolutionState {
  status: "none" | "running" | "ready" | "failed";
  content?: SolutionContent;
  error?: string;
  stale?: boolean;
}

/* ───────── 分隔行解析 ───────── */

const SECTION = /^[=＝]{3}\s*(答案|小问[^=＝]{0,16}?|考法|知识点|技巧|存疑)\s*[=＝]{3}$/;
const STEP = /^---\s*步骤\s*[:：]\s*(.*)$/;
const KEY = /^---\s*关键$/;
const FENCE = /^(`{3,}|~{3,})[^`~]*$/;
type Marker = { kind: string; name: string; lines: string[] };

const isFenceEnd = (line: string, fence: string) =>
  line.startsWith(fence) && [...line].every((c) => c === fence[0]);

/** 只认完整的标记行，代码围栏和独立公式里的内容原样保留。 */
function solutionBlocks(raw: string) {
  const lines = raw.trim().split(/\r?\n/);
  const outer = FENCE.exec(lines[0]?.trim() ?? "")?.[1];
  if (
    outer &&
    SECTION.exec(
      lines
        .slice(1)
        .find((line) => line.trim())
        ?.trim() ?? "",
    )?.[1] === "答案" &&
    isFenceEnd(lines.at(-1)?.trim() ?? "", outer)
  ) {
    lines.shift();
    lines.pop();
  }

  const blocks: Marker[] = [];
  let block: Marker = { kind: "", name: "", lines: [] };
  let fence: string | undefined;
  let formula = false;
  for (const line of lines) {
    const t = line.trim();
    if (fence) {
      if (isFenceEnd(t, fence)) fence = undefined;
    } else if (formula) {
      if (t.endsWith("$$")) formula = false;
    } else {
      fence = FENCE.exec(t)?.[1];
      if (t.startsWith("$$")) formula = t === "$$" || !t.endsWith("$$");
      const section = SECTION.exec(t)?.[1];
      const step = STEP.exec(t)?.[1];
      if (section !== undefined || step !== undefined || KEY.test(t)) {
        blocks.push(block);
        const kind = section?.startsWith("小问")
          ? "小问"
          : (section ?? (step === undefined ? "关键" : "步骤"));
        const name =
          kind === "小问" ? (section?.slice(2).trim().normalize("NFKC") ?? "") : (step ?? "");
        block = { kind, name, lines: [] };
        continue;
      }
    }
    block.lines.push(line);
  }
  if (fence || formula) throw new Error("代码围栏或公式没有闭合");
  if (blocks.shift()?.lines.join("\n").trim()) throw new Error("答案前有多余文字");
  blocks.push(block);
  return blocks;
}

const bodyOf = (block: Marker) => block.lines.join("\n").trim();

function required(text: string, name: string) {
  if (!text.trim()) throw new Error(`「${name}」为空`);
  return text.trim();
}

function parsePattern(block: Marker): SolutionContent["pattern"] {
  const headings = ["名称", "怎么出", "特征"];
  const values: string[] = [];
  for (const line of block.lines) {
    const field = /^\s*(名称|怎么出|特征)\s*[:：]\s*(.*)$/.exec(line);
    if (field) {
      if (field[1] !== headings[values.length]) throw new Error("考法字段的顺序不对");
      values.push(field[2] ?? "");
    } else if (values.length) values[values.length - 1] += `\n${line}`;
    else if (line.trim()) throw new Error("考法缺少名称");
  }
  return {
    name: required(values[0] ?? "", "考法名称"),
    how: required(values[1] ?? "", "怎么出"),
    signal: required(values[2] ?? "", "特征"),
  };
}

function parseList(block: Marker) {
  const items: string[] = [];
  for (const line of block.lines) {
    const item = /^\s*-\s+(.*)$/.exec(line);
    if (item) items.push(item[1] ?? "");
    else if (items.length) items[items.length - 1] += `\n${line}`;
    else if (line.trim()) throw new Error(`「${block.kind}」缺少列表项`);
  }
  if (!items.length) throw new Error(`「${block.kind}」没有内容`);
  return items.map((item) => required(item, block.kind));
}

export function parseSolution(raw: string): SolutionContent {
  const blocks = solutionBlocks(raw);
  let i = 0;
  const take = (kind: string) => {
    const block = blocks[i++];
    if (block?.kind !== kind) throw new Error(`缺少「${kind}」段，或分隔行顺序不对`);
    return block;
  };
  const answer = required(bodyOf(take("答案")), "答案");
  const parts: SolutionContent["parts"] = [];
  do {
    const part = take("小问");
    if (bodyOf(part)) throw new Error("小问里的过程需要步骤分隔行");
    const steps: SolutionStep[] = [];
    do {
      const step = take("步骤");
      const title = required(step.name, "步骤标题");
      const body = required(bodyOf(step), title);
      // 一步写了几条关键也收下，空的不要
      const notes: string[] = [];
      while (blocks[i]?.kind === "关键") notes.push(bodyOf(take("关键")));
      const note = notes.filter(Boolean).join("\n\n");
      steps.push({ title, body, ...(note ? { note } : {}) });
    } while (blocks[i]?.kind === "步骤");
    parts.push({ ...(part.name ? { name: part.name } : {}), steps });
  } while (blocks[i]?.kind === "小问");
  const pattern = parsePattern(take("考法"));
  const points = parseList(take("知识点")).map((item) => {
    const match = /^([^|｜]*)[|｜]([^|｜]*)[|｜]([\s\S]*)$/.exec(item);
    if (!match) throw new Error("知识点缺少字段分隔");
    const name = required(match[1] ?? "", "知识点名称");
    const where = match[2]?.trim();
    const use = required(match[3] ?? "", "知识点内容");
    return { name, ...(where ? { where } : {}), use };
  });
  const tips = parseList(take("技巧"));
  const doubt = blocks[i]?.kind === "存疑" ? bodyOf(take("存疑")) : "";
  if (i !== blocks.length) throw new Error("技巧后有多余的分隔行");
  return { answer, parts, pattern, points, tips, ...(doubt ? { doubt } : {}) };
}

/* ───────── 题面和标注 ───────── */

interface SolutionQuestionRow {
  id: string;
  subject: string;
  type: string;
  score: number | null;
  stem: string;
  options: string | null;
  answer: string | null;
  analysis: string | null;
  topics: string | null;
  has_figure: number;
  figure_missing: number;
  material_kind: string | null;
  material_body: string | null;
  directions: string | null;
}

export function readSolutionQuestion(sqlite: DatabaseSync, id: string) {
  const q = sqlite
    .prepare(
      `SELECT q.id, q.subject, q.type, q.score, q.stem, q.options, q.answer, q.analysis, q.topics,
              q.has_figure, q.figure_missing, m.kind AS material_kind, m.body AS material_body, m.directions
         FROM questions q LEFT JOIN materials m ON m.id = q.material_id WHERE q.id = ?`,
    )
    .get(id) as SolutionQuestionRow | undefined;
  if (!q) return null;
  const options = JSON.parse(q.options ?? "null") as QuestionDetail["options"];
  return { ...q, options };
}

type SolutionQuestion = NonNullable<ReturnType<typeof readSolutionQuestion>>;

/** 题面勘误后，原解析还可读，但标为过期。 */
export function solutionBasis(q: SolutionQuestion) {
  const options = q.options?.map((o) => [o.key, o.text]) ?? [];
  return createHash("sha256")
    .update(
      JSON.stringify([
        q.stem,
        options,
        q.material_kind,
        q.material_body,
        q.directions,
        q.answer,
        q.analysis,
      ]),
    )
    .digest("hex");
}

const testedName = (id: string) => {
  const { name, leaf } = pointInfo(id);
  return leaf ? `${name}（所属考点：${leaf}）` : name;
};

function labelText(sqlite: DatabaseSync, q: SolutionQuestion) {
  const k = readQuestionKnowledge(sqlite, { questionId: q.id })[0];
  const names = (ids: string[]) => ids.map((id) => pointInfo(id).name).join("、");
  const parts = k?.parts ?? [];
  if (parts.length) {
    return parts
      .map((p) =>
        [
          `${p.part}${p.status === "需复核" ? "（标注需复核）" : ""}`,
          p.tested.length ? `主考点：${p.tested.map(testedName).join("、")}` : "",
          p.methods.length ? `方法：${names(p.methods)}` : "",
          p.pattern ? `考法：${p.pattern}` : "",
        ]
          .filter(Boolean)
          .join("\n"),
      )
      .join("\n\n");
  }
  const topics = JSON.parse(q.topics ?? "null") as string[] | null;
  return [
    k?.tested.length ? `主考点：${k.tested.map(testedName).join("、")}` : "",
    k?.methods.length ? `方法：${names(k.methods)}` : "",
    k?.teaching && k.teaching.status !== "模型解题" ? `考法：${k.teaching.name}` : "",
    !k?.tested.length && topics?.length ? `旧归类：${topics.join("、")}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

const IMAGE_MIME = new Map(Object.entries(IMAGE_TYPES).map(([mime, ext]) => [`.${ext}`, mime]));
IMAGE_MIME.set(".jpeg", "image/jpeg");

type UserBlocks = Exclude<
  Extract<Context["messages"][number], { role: "user" }>["content"],
  string
>;

export function questionImages(
  sqlite: DatabaseSync,
  id: string,
  filesDir: string | undefined,
  vision: boolean,
  includePages = false,
) {
  // 题库的整页扫描图可能包含别的题。拍照录入的上传图就是题面，虽然也记成 page。
  const photos = sqlite
    .prepare(
      `SELECT path FROM question_assets
        WHERE question_id = ? AND (? OR kind != 'page' OR path GLOB 'uploads/*')
        GROUP BY path ORDER BY MIN(ord), path`,
    )
    .all(id, Number(includePages)) as { path: string }[];
  const images: UserBlocks = [];
  if (vision) {
    for (const { path } of photos) {
      const mimeType = IMAGE_MIME.get(extname(path).toLowerCase());
      if (!mimeType) continue;
      try {
        const data = readImageBase64(filesDir, path);
        if (data) images.push({ type: "image", data, mimeType });
      } catch {
        // 图片读不到时仍生成，下面会告诉模型少了图。
      }
    }
  }
  return { images, total: photos.length };
}

function solutionInput(
  sqlite: DatabaseSync,
  q: SolutionQuestion,
  filesDir: string | undefined,
  vision: boolean,
): UserBlocks {
  const { images, total } = questionImages(sqlite, q.id, filesDir, vision);
  const labels = labelText(sqlite, q);
  const missingFigure = q.figure_missing || (q.has_figure && !total);
  const text = [
    `科目：${q.subject}\n题型：${q.type}\n分值：${q.score ?? "未提供"}`,
    q.directions ? `材料要求：\n${q.directions}` : "",
    q.material_body
      ? `${q.material_kind === "综合题" ? "公共题干" : "材料"}：\n${q.material_body}`
      : "",
    `题干：\n${q.stem}`,
    q.options?.length ? `选项：\n${q.options.map((o) => `${o.key}. ${o.text}`).join("\n")}` : "",
    q.answer?.trim() ? `标准答案：\n${q.answer}` : "没有标准答案",
    q.analysis?.trim() ? `题库解析：\n${q.analysis}` : "",
    labels ? `教学标注：\n${labels}` : "",
    images.length ? `随题附有 ${images.length} 张图片。` : "",
    missingFigure || images.length < total
      ? `题目有图片看不到（${!vision && total ? "主模型不支持看图" : "部分或全部图片缺失"}）。`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  return [{ type: "text", text }, ...images];
}

export async function generateSolution(
  deps: GradeDeps,
  sqlite: DatabaseSync,
  q: SolutionQuestion,
  signal: AbortSignal,
) {
  const { main: ref } = await deps.settings.get<SlotConfig>("models.slots", {});
  const model = ref && deps.models.getModel(ref);
  if (!ref || !model) throw new ModelUnavailable("先在设置里选主模型");
  if (!(await deps.models.isUsable(ref)))
    throw new ModelUnavailable("模型还没登录或没填 API Key，去「设置 → 模型」看一下");
  signal.throwIfAborted();
  const context: Context = {
    systemPrompt: SOLUTION_PROMPT,
    messages: [
      {
        role: "user",
        content: solutionInput(sqlite, q, deps.filesDir, model.input.includes("image")),
        timestamp: Date.now(),
      },
    ],
  };
  let lastError = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    signal.throwIfAborted();
    let raw = "";
    for await (const event of deps.models.stream(ref, context, {
      purpose: "solution",
      slot: "main",
      signal,
    })) {
      if (event.type === "text") raw += event.delta;
      if (event.type === "error") throw new Error(event.message);
    }
    signal.throwIfAborted();
    try {
      return { content: parseSolution(raw), model: `${ref.provider}/${ref.model}` };
    } catch (error) {
      lastError = (error as Error).message;
    }
  }
  throw new Error(`模型返回的答案格式不完整：${lastError}`);
}
