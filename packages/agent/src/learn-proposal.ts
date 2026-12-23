import type { Tool } from "@earendil-works/pi-ai";
import { STUDY_DEPTHS, type StudyDepth } from "@vesper/core";
import type { MessagePart } from "@vesper/db";
import { checkInput } from "./tool-input.ts";

const text = { type: "string", minLength: 1 };
const list = { type: "array", items: text };

// 只压缩模型传输格式。生成时一次交齐所有档位，落库、历史、预览共用原来的教学单元。
const learnOffer = {
  name: "propose_study",
  description:
    "从零学习。范围清楚直接提交。按考纲细点组织单元，同一方法的性质、步骤、变式写进各档，勿各拆一课。覆盖本次范围和必需前置。入门覆盖定义、记号、必要前置和基本题型，能独立完成基础题。常见提高题型从扎实起，易错变式和跨章应用分别进深入、综合。",
  parameters: {
    type: "object",
    additionalProperties: false,
    properties: {
      mode: { type: "string", enum: ["learn"] },
      title: text,
      recommended: { type: "string", enum: STUDY_DEPTHS },
      reason: { ...text, description: "一句话说明推荐理由" },
      units: {
        type: "array",
        minItems: 1,
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            id: { ...text, description: "不重复的短标识" },
            points: {
              ...list,
              minItems: 1,
              description: "优先用本次开场资料里的 p1 等编号，无编号用完整细点 id（含 #）",
            },
            required: {
              ...list,
              description: "必需前置单元 id，覆盖各档，不能成环，无则 []。旧知识的新用法在本单元教",
            },
            optional: { ...list, description: "可选前置单元 id，无则省略" },
            materials: {
              ...list,
              description: "引用材料才填，如笔记 path、图片1、附件原名。仅学生原话省略",
            },
            goal: { ...text, description: "短目标，约 8 字" },
            completion: { ...text, description: "学生要独立做出的关键判断，约 12 字" },
            levels: {
              ...list,
              minItems: 1,
              maxItems: 4,
              description:
                "按入门、扎实、深入、综合顺序，每档一个可检验的能力短语，约 6–10 字，不重复低档。只省略开头不适用的档，4 项从入门起、3 项从扎实起、2 项从深入起、1 项仅综合。至少一个单元有 4 项。",
            },
            effort: {
              type: "integer",
              enum: [1, 2, 3],
              description:
                "同档相对工作量。1 直接识别或套用，2 常规运算或推理，3 多步推导或方法选择。只看本单元，不计已学前置和个人速度",
            },
          },
          required: ["id", "points", "required", "goal", "completion", "levels", "effort"],
        },
      },
    },
    required: ["mode", "title", "recommended", "reason", "units"],
  },
};

type Brief = {
  按考纲分组?: [string, string, number, string?][][];
  歧义?: string[];
  命中?: string[];
  路线?: { topic?: string };
  细点格式?: string;
};

// 编号只属于当前请求的资料快照。超出原有预算时仍给完整 id，不挤掉考纲或证据。
export function numberPoints(brief: string) {
  const data: Brief = JSON.parse(brief);
  if (!data.按考纲分组) return brief;
  let n = 0;
  for (const group of data.按考纲分组) for (const row of group) row[3] = `p${++n}`;
  data.细点格式 += "、本次安排用的编号";
  const numbered = JSON.stringify(data);
  return numbered.length <= 4800 ? numbered : brief;
}

// 只有简单、完整命中的新学请求才省去首轮补查。点名材料、带附件、歧义、范围过大、重试等仍可查。
function wholeTopic(data: Brief, parts: MessagePart[]) {
  if (parts.some((p) => p.type === "image" || p.type === "file")) return false;
  const term = data.路线?.topic;
  if (!term || !data.按考纲分组?.length || data.歧义?.length || data.命中?.length !== 1)
    return false;
  const query = parts
    .flatMap((p) => (p.type === "text" ? [p.text] : []))
    .join("")
    .replace(/\s+/g, "");
  return (
    query
      .replace(/^(?:请)?(?:带我学|教我|我想学|想学|从零学|学)(?:习|一下)?/, "")
      .replace(/[。！!]+$/, "") === term
  );
}

export function learnTools(tools: Tool[], brief: string, first?: MessagePart[]) {
  const direct = first && brief && wholeTopic(JSON.parse(brief), first);
  const proposal = direct
    ? {
        ...learnOffer,
        description:
          learnOffer.description +
          "覆盖开场列出的全部细点，默认每个细点只用一次，同一方法的相近细点可合讲。同一细点只有确需分别检查的不同方法才拆开。不要逐题型拆分。",
      }
    : learnOffer;
  return tools
    .filter((t) => !direct || t.name === "ask_confirm" || t.name === "propose_study")
    .map((t) => (t.name === "propose_study" ? proposal : t));
}

type ShortUnit = {
  id: string;
  points: string[];
  goal: string;
  completion: string;
  required: string[];
  optional?: string[];
  materials?: string[];
  levels: string[];
  effort: number;
};

// 旧回放和被中断的请求仍可用完整格式。展开后再走原工具的声明与业务校验。
export function checkLearnProposal(
  schema: Tool,
  input: Record<string, unknown>,
  brief: string,
  parts: MessagePart[],
  firstTurn: boolean,
) {
  if (
    !Array.isArray(input.units) ||
    !input.units.some((u) => u?.levels !== undefined || u?.points !== undefined)
  )
    return checkInput(schema, input);
  const checked = checkInput(learnOffer, input);
  if (checked.error) return checked;
  const data: Brief = JSON.parse(brief || "{}");
  const hasText = parts.some((p) => p.type === "text");
  const rows = data.按考纲分组?.flat() ?? [];
  const points = new Map<string, string>();
  for (const [id, , , key] of rows) if (key) points.set(key, id);
  const units = (checked.args.units as unknown as ShortUnit[]).map(
    ({ levels, points: refs, ...u }) => {
      const additions: Partial<Record<StudyDepth, string>> = {};
      for (const [i, depth] of STUDY_DEPTHS.slice(-levels.length).entries())
        additions[depth] = levels[i] as string;
      return {
        ...u,
        kind: "lesson",
        pointIds: refs.map((ref) => points.get(ref) ?? ref),
        materials: u.materials ?? (hasText ? ["原话"] : []),
        optional: u.optional ?? [],
        additions,
      };
    },
  );
  // 只对明确要学整个主题的请求查漏。仅讲一部分、按教材、带附件等请求保留原范围。
  // 澄清后的选择可以收窄原范围，材料仍取自开场。
  if (firstTurn && wholeTopic(data, parts)) {
    const covered = new Set(units.flatMap((u) => u.pointIds));
    const unknown = [...covered].find((id) => /^p\d+$/.test(id));
    const missing = rows.filter(([id]) => !covered.has(id)).map(([id, , , key]) => key ?? id);
    const reason = unknown
      ? `编号 ${unknown} 超出范围，请用本次开场资料里的编号或完整 id`
      : missing.length
        ? `整章安排遗漏 ${missing.join("、")}，请补齐后重新提交完整安排`
        : "";
    if (reason) return { error: { isError: true, output: `【参数错误】${reason}` } };
  }
  return checkInput(schema, { ...checked.args, units });
}
