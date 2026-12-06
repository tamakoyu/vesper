import type { DatabaseSync } from "node:sqlite";
import { questionMath } from "@vesper/core";
import type { SlotConfig } from "@vesper/models";
import { PROMPTS } from "../prompts.gen.ts";
import type { QuestionEdit } from "./bank.ts";
import { ModelUnavailable, parseJson } from "./llm.ts";
import type { GradeDeps } from "./practice.ts";
import { questionImages, type readSolutionQuestion } from "./solution.ts";

type Question = NonNullable<ReturnType<typeof readSolutionQuestion>>;
export type TypoField = "stem" | "answer" | "analysis" | `options.${string}`;
export interface TypoSelection {
  field: TypoField;
  baseline: string;
  start: number;
  end: number;
  selected: string;
}

export class TypoConflict extends Error {
  constructor() {
    super("题面已被修改，请重新划选");
  }
}

/** 选项编号属于定位，不交给模型生成。每次都从当前题面读取其他选项。 */
export function checkTypoSelection(q: Question, s: TypoSelection) {
  if (!s || typeof s.field !== "string" || typeof s.baseline !== "string")
    throw new Error("缺少纠错字段或原文");
  let value: string | null | undefined;
  if (s.field === "stem" || s.field === "answer" || s.field === "analysis") value = q[s.field];
  else if (s.field.startsWith("options.")) {
    const key = s.field.slice("options.".length);
    const options = q.options?.filter((o) => o.key === key);
    if (options && options.length > 1) throw new Error("选项编号重复，无法定位");
    value = options?.[0]?.text;
    if (value === undefined) throw new TypoConflict();
  } else throw new Error("不能纠正这个字段");
  if (value !== s.baseline) throw new TypoConflict();
  if (
    !Number.isSafeInteger(s.start) ||
    !Number.isSafeInteger(s.end) ||
    s.start < 0 ||
    s.end <= s.start ||
    s.end > value.length ||
    value.slice(s.start, s.end) !== s.selected ||
    !s.selected.trim()
  )
    throw new Error("选区与原文不符");
}

export function typoPatch(q: Question, field: TypoField, fixed: string): QuestionEdit {
  if (field === "stem" || field === "answer" || field === "analysis") return { [field]: fixed };
  return {
    options: (q.options ?? []).map((o) =>
      field === `options.${o.key}` ? { ...o, text: fixed } : o,
    ),
  };
}

function validateOutput(raw: string, s: TypoSelection) {
  let out: Record<string, unknown> | null;
  try {
    // 模型常把 JSON 包在 ```json 代码块里
    out = parseJson(raw);
  } catch {
    throw new Error("模型返回的纠错结果不是 JSON");
  }
  if (
    !out ||
    typeof out.changed !== "boolean" ||
    out.field !== s.field ||
    typeof out.fixed !== "string" ||
    typeof out.reason !== "string" ||
    !out.reason.trim()
  )
    throw new Error("模型返回的纠错字段或格式有误");
  const { fixed, reason } = out;
  if (!out.changed || fixed === s.baseline) return { changed: false } as const;
  if (!fixed.trim()) throw new Error("不能清空字段");
  // 公式的选区已包含定界符。普通文字最多带上同一行紧邻的两个字，不越过公式。
  const { baseline, start, end, selected } = s;
  const { pieces } = questionMath(baseline);
  const hitsFormula = pieces.some((p) => p.kind === "formula" && p.start < end && p.end > start);
  const left = baseline.slice(0, start).match(/[^\r\n$`\\]{0,2}$/u)?.[0] ?? "";
  const right = baseline.slice(end).match(/^[^\r\n$`\\]{0,2}/u)?.[0] ?? "";
  const prefix = baseline.slice(0, start - (hitsFormula ? 0 : left.length));
  const suffix = baseline.slice(end + (hitsFormula ? 0 : right.length));
  if (
    !fixed.startsWith(prefix) ||
    !fixed.endsWith(suffix) ||
    fixed.length < prefix.length + suffix.length
  )
    throw new Error("模型改动超出了选区");
  const replacement = fixed.slice(prefix.length, fixed.length - suffix.length);
  if (
    replacement.length > selected.length + 128 ||
    (!/[\r\n]/.test(selected) && /[\r\n]/.test(replacement))
  )
    throw new Error("模型改动超出了选区");
  // 跨段划选（包括键盘选取整个字段）也只准改一处。去掉没有变化的两端再判断，
  // 避免仅因划选本身跨段而拒绝一次正确的局部修正。
  const original = baseline.slice(prefix.length, baseline.length - suffix.length);
  let first = 0;
  while (first < original.length && original[first] === replacement[first]) first++;
  let oldEnd = original.length;
  let newEnd = replacement.length;
  while (oldEnd > first && newEnd > first && original[oldEnd - 1] === replacement[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  const oneFormula = pieces.some(
    (p) =>
      p.kind === "formula" && p.start <= prefix.length + first && p.end >= prefix.length + oldEnd,
  );
  const paragraphBreak = /\r?\n[ \t]*\r?\n/;
  if (
    !oneFormula &&
    (paragraphBreak.test(original.slice(first, oldEnd)) ||
      paragraphBreak.test(replacement.slice(first, newEnd)))
  )
    throw new Error("模型改动跨过了段落");
  if (!oneFormula && Math.max(oldEnd, newEnd) - first > 128) throw new Error("模型改动过多");
  if (!questionMath(fixed).valid) throw new Error("公式定界符不配对");
  return { changed: true, fixed, reason } as const;
}

export async function generateTypoFix(
  deps: GradeDeps,
  sqlite: DatabaseSync,
  q: Question,
  s: TypoSelection,
  signal: AbortSignal,
) {
  const { main } = await deps.settings.get<SlotConfig>("models.slots", {});
  const model = main && deps.models.getModel(main);
  if (!main || !model) throw new ModelUnavailable("先在设置里选主模型");
  if (!(await deps.models.isUsable(main)))
    throw new ModelUnavailable("主模型还没登录或没填 API Key");
  const { images, total } = questionImages(
    sqlite,
    q.id,
    deps.filesDir,
    model.input.includes("image"),
    true,
  );
  const text = [
    JSON.stringify({
      stem: q.stem,
      options: q.options,
      answer: q.answer,
      analysis: q.analysis,
      score: q.score,
      material: q.material_body,
      selection: { field: s.field, start: s.start, end: s.end, selected: s.selected },
    }),
    total > images.length || q.figure_missing ? "部分原图不可见。" : "",
    '返回 {"changed": boolean, "field": 选中的字段名, "fixed": 修改后的整个字段原文, "reason": 一句话说明}，选项字段只返回该项正文。',
  ]
    .filter(Boolean)
    .join("\n");
  let raw = "";
  for await (const event of deps.models.stream(
    main,
    {
      systemPrompt: PROMPTS["typo-fix"] ?? "",
      messages: [
        { role: "user", content: [{ type: "text", text }, ...images], timestamp: Date.now() },
      ],
    },
    { purpose: "typo-fix", slot: "main", signal },
  )) {
    if (event.type === "error") throw new Error(event.message);
    if (event.type === "text") raw += event.delta;
  }
  signal.throwIfAborted();
  return validateOutput(raw, s);
}
