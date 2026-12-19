import type { MessagePart } from "@vesper/db";

export const questionCalls = new Set(["ask_question", "open_question", "open_probe"]);

/** 查资料、画图等工具不会切断讲解。题卡之后的补充不能证明先讲后练。 */
export function teachingBeforeCard(parts: MessagePart[]) {
  const text = [];
  for (const p of parts) {
    if (p.type === "tool_call" && questionCalls.has(p.name)) break;
    if (p.type === "text") text.push(p);
  }
  const body = text
    .map((p) => p.text)
    .join("\n")
    // 方法标题和判分短句本身不能开放先讲后练的题卡。
    .replace(/^[ \t]*##[ \t]+.*$/gm, "")
    .replace(/\s/g, "");
  const taught = text.flatMap((p) => p.taught ?? []);
  const visible =
    taught.length > 0 ||
    (body.length >= 12 &&
      !/^(?:对|正确|答对了|你(?:做得对|找对了)|(?:这道题|你的答案)(?:是)?(?:完全)?正确)[。！!，,]*(?:答案(?:是|为)[^。！!]+[。！!]?)?$/.test(
        body,
      ) &&
      /[。；！.!＝=]/.test(body) &&
      !/^(?:好[的啊]?[，。！,!]?)?(?:现在|接下来|下面|我们|咱们|先|这节|今天).{0,24}(?:开始|准备|要学|来学|来讲|计划|安排|学完|试试|做一|做道|能做)[^。；！.!＝=]*[。！.!]?$/u.test(
        body,
      ) &&
      !/(?:先|来|做个|做道).{0,8}(?:测测|摸底|测底|热身|测一下|测一测)/.test(body) &&
      !/^(?:本次|这次|这份|已经|已|共|批改|估分).{0,35}(?:批改完|批完|估分|得分|答对|全对|题待确认|安排卡)[^。]*。?$/.test(
        body,
      ));
  return { visible, body, taught, first: text[0] };
}
