import type { Database } from "@vesper/db";

// 支线仍由学生决定是否并入。主线只得到有限的讲解提示，不带原话、附件、答案或指令。
const gaps = [
  [/哪(?:里|儿)?来|从哪|怎么(?:得|来|构造|选取)|来源|引入/, "新对象的来源"],
  [/为什么|为啥|干[嘛吗]|有什么用|目的|怎么想到/, "这一步的目的和依据"],
  [/关系|联系|对应|连起来|跟.+有关/, "与原题和结果的对应"],
  [/推导|怎么算|怎么变|跳步|过程|中间|怎么推|看不懂|没[听看]?懂/, "中间步骤"],
  [/是什么|什么意思|怎么读|代表|含义|符号/, "定义和记号"],
  [/区别|区分|不是.+吗|什么时候|条件|能不能|怎么判断/, "适用条件和容易混淆的地方"],
] as const;

/** 仅看上次有正文的主线回复后、本次主线输入前新问的内容。同轮查资料、判分不消耗提示。 */
export function branchGapHint(
  database: Database,
  sessionId: string,
  turnStart: number,
  nodeId?: string,
) {
  if (turnStart <= 0) return "";
  const questions = database.sqlite
    .prepare(
      `SELECT b.branch_quote AS quote, substr(t.value->>'$.text',1,500) AS question,
        (SELECT p.value->>'$.teachingNodeId' FROM json_each(src.parts) p
          WHERE p.value->>'$.teachingNodeId' IS NOT NULL LIMIT 1) AS node
       FROM sessions b
       JOIN messages src ON src.id=b.branch_from_message_id AND src.session_id=b.parent_id
       JOIN messages q ON q.session_id=b.id, json_each(q.parts) t
       WHERE b.parent_id=$parent AND (b.merged_at IS NULL OR q.created_at>b.merged_at) AND b.archived_from IS NULL
         AND src.role='assistant' AND src.seq<$turn AND q.role='user' AND t.value->>'$.type'='text'
         AND q.created_at <= (SELECT created_at FROM messages WHERE session_id=$parent AND seq=$turn)
         AND q.created_at > coalesce((
           SELECT m.created_at FROM messages m WHERE m.session_id=$parent AND m.seq<$turn AND m.role='assistant'
           AND EXISTS (SELECT 1 FROM json_each(m.parts) a
              WHERE a.value->>'$.type'='text' AND length(trim(a.value->>'$.text'))>0)
           ORDER BY m.seq DESC LIMIT 1
         ),0)
       ORDER BY q.created_at DESC,q.seq DESC LIMIT 6`,
    )
    .all({ $parent: sessionId, $turn: turnStart });
  const hints = new Set<string>();
  for (const row of questions) {
    if (row.node && row.node !== nodeId) continue;
    const kinds = gaps.filter(([pattern]) => pattern.test(String(row.question))).map(([, k]) => k);
    if (!kinds.length) continue;
    const symbol = /^\$?([a-zA-Z](?:_\d{1,2})?)\$?$/.exec(String(row.quote ?? "").trim())?.[1];
    hints.add((symbol ? `$${symbol}$ 的疑问涉及` : "学生问到了") + kinds.join("、"));
    if (hints.size >= 2) break;
  }
  if (!hints.size) return "";
  return (
    "近期支线追问中，" +
    [...hints].join("。另外，") +
    "。仅作讲解线索。若接下来用到且仍有疑惑，结合原例补齐再继续。已解决就略过，不据此判错、加题或改进度。"
  );
}
