import { questionMath } from "@vesper/core";
import type { ModelServiceOptions } from "@vesper/models";
import { studyDemo } from "./study.ts";

interface TypoRequest {
  stem: string;
  answer: string | null;
  analysis: string | null;
  options: { key: string; text: string }[] | null;
  selection: { field: string; start: number; end: number; selected: string };
}

export const demoFauxReply: NonNullable<ModelServiceOptions["fauxReply"]> = (context, purpose) => {
  // 服务将回调值直接交给 fauxAssistantMessage，支持文字和工具块；服务的回调声明只列了文字。
  if (purpose === "session") return studyDemo(context) as unknown as string | undefined;
  if (purpose !== "typo-fix") return undefined;
  const user = context.messages.findLast((message) => message.role === "user");
  const text =
    typeof user?.content === "string"
      ? user.content
      : user?.content.find((part) => part.type === "text")?.text;
  const line = text?.split("\n", 1)[0];
  if (!line) throw new Error("假模型没有收到纠错请求");

  const question = JSON.parse(line) as TypoRequest;
  const { field, start, end, selected } = question.selection;
  const base =
    field === "stem" || field === "answer" || field === "analysis"
      ? question[field]
      : question.options?.find((option) => `options.${option.key}` === field)?.text;
  if (base?.slice(start, end) !== selected) throw new Error("假模型收到的选区与原文不符");

  const formula = questionMath(base).pieces.find(
    (piece) => piece.kind === "formula" && piece.start === start && piece.end === end,
  );
  const offset = formula ? end - formula.delimiter.length : start;
  const fixed = base.slice(0, offset) + (formula ? "+0" : "〔纠〕") + base.slice(offset);
  const output = { changed: true, field, fixed, reason: "演示：假模型改了选中处" };
  return `\`\`\`json\n${JSON.stringify(output)}\n\`\`\``;
};
