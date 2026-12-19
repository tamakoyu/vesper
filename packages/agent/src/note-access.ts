import type { Database, MessagePart } from "@vesper/db";

const noteTools = new Set([
  "notes_search",
  "notes_read",
  "notes",
  "notes_unavailable",
  "vault_search",
  "vault_read",
]);
export function isNoteTool(name: string | undefined) {
  return !!name && noteTools.has(name.replace(/^kaoyan_/, ""));
}

// 没有明确重新授权时，只接受带篇名的阅读请求。泛指“我的笔记”不足以解除限制。
function namedNoteRequest(s: string) {
  const request = s.match(
    /^(?:请|帮我|你|现在|再|我要|我想|麻烦你|去|给我)*(?:读一读|看一看|看看|查查|阅读|读取|查看|打开|参考|读|查|看|翻)(?:一下|下)?(?:我的)?(.+)$/,
  );
  if (!request?.[1]) return false;
  const target = request[1];
  if (/^笔记《[^》]+》|^《[^》]+》(?:这篇)?笔记|^.+\.md/i.test(target)) return true;
  const title = target.match(/^(.{1,30}?)笔记/)?.[1]?.replace(/(?:这篇|的)$/, "");
  return (
    !!title &&
    !/^(?:我|你|所有|这|那|这篇|那篇|相关|本地|之前|以前|一下|有没有.*|哪些|什么|一篇|几篇|其它|其他)$/.test(
      title,
    )
  );
}

// 只在学生指令里识别资料偏好。按句处理，不从题面、代码、转述或引文猜意图。
export function studentNotePreference(text: string) {
  const plain = text
    .replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`/g, " ")
    .replace(/^\s*>.*$/gm, " ")
    .replace(/《[^》\n]+》/g, "《篇名》")
    .replace(/「([^」\n]+)」(?=(?:这篇)?笔记)/g, "《篇名》")
    .replace(/「[^」]*」|『[^』]*』|“[^”]*”|"[^"\n]*"|'[^'\n]*'/g, " ")
    .replace(
      /(?:【(?:题目|题面|原题|引用|附件|材料)】|(?:题目|题面|原题|引用|附件|材料|原文|老师说|他说|模型说)\s*[：:])[\s\S]*?(?=\n\s*\n|$)/g,
      " ",
    );
  let decision: boolean | undefined;
  for (const clause of plain.split(/[，,。；;！!？?\n]/)) {
    const s = clause.replace(/\s/g, "");
    if (
      !s ||
      /(?:是否|能否|可不可以|要不要|用不用|需不需要|该不该|为什么|为何|吗|如果|假如|比如|例如|这句话|题目说|题面说|说过|老师说|他说|她说|模型说|题中说)/.test(
        s,
      )
    )
      continue;
    if (
      /(?:不要|不用|不必|无需|不需要|不想|禁止|别|不许|不准|不允许|不)(?:再|去|继续|让你)?(?:读|看|查|查看|使用|用|按|参考|读取|访问|翻阅|翻|搜索|检索|依赖|结合)?(?:一下)?(?:我的|我写的|这篇|任何|以前的|本地的?)?(?:Obsidian)?笔记/i.test(
        s,
      ) &&
      !/(?:不用|不要|别)(?:我的)?笔记(?:里|中|的|以外|之外)|不[看用]笔记我?(?:也|都|就)/.test(s)
    ) {
      decision = false;
    } else if (
      /^(?:(?:好|那|你|现在|接下来|这次|之后|以后|又|已经|还是|也|我|请|允许你|重新|可以|能|继续|再|就|按需|帮我))*(?:可以|允许|同意)(?:再|你|继续|重新|去)*(?:读|查|查看|读取|看|使用|参考|用|访问|按|结合|翻|检索)(?:一下)?(?:我的|这篇|本地的?)?(?:Obsidian)?笔记/i.test(
        s,
      ) ||
      /^(?:(?:好|那|你|现在|接下来|这次|还是|请|帮我|麻烦你|先|再|直接|就))*(?:按照?|照着?|根据|依据|结合|参考|对照|用|看|看看|查|查查|读|翻)(?:一下|下)?(?:着)?(?:我的|我写的)?(?:Obsidian)?笔记(?!本|怎么|格式|软件)/i.test(
        s,
      ) ||
      /^(?:我的)?笔记(?:现在)?可以(?:用|读|看|查|参考|使用)/.test(s) ||
      namedNoteRequest(s)
    ) {
      decision = true;
    }
  }
  return decision;
}

// 学生偏好跟随会话，可从历史重建。设备限制只对当前请求生效，且优先于学生授权。
export function notesAllowed(database: Database, sessionId: string, restricted = false) {
  if (restricted) return false;
  const rows = database.sqlite
    .prepare("SELECT parts FROM messages WHERE session_id=? AND role='user' ORDER BY seq DESC")
    .iterate(sessionId);
  for (const row of rows) {
    const parts = JSON.parse(String(row.parts)) as MessagePart[];
    for (const part of parts.reverse()) {
      if (part.type !== "text" && part.type !== "answer") continue;
      if (part.type === "answer" && part.text.startsWith("【纠正】")) continue;
      // answer.text 是程序拼好的作答说明，内含题面。只认控件里的学生原文。
      const text =
        part.type === "text"
          ? part.text
          : database.sqlite
              .prepare("SELECT state->>'$.text' AS text FROM widgets WHERE session_id=? AND id=?")
              .get(sessionId, part.widgetId)?.text;
      if (typeof text !== "string" || !/(?:笔记|\.md)/i.test(text)) continue;
      const decision = studentNotePreference(text);
      if (decision !== undefined) return decision;
    }
  }
  return true;
}
