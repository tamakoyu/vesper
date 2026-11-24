/**
 * 考法词表：同一考点下，把逐题写的考法描述归并成若干考法，给稳定 id。
 * 已有考法原样带进提示词，新描述优先并入已有考法，id 不变；只有真的新考法才加号。
 */
import { SYLLABUS_LEAVES } from "@vesper/core";

export interface PatternEntry {
  id: string;
  leaf: string;
  name: string;
}

export function leafCode(leafId: string) {
  const leaf = SYLLABUS_LEAVES.find((l) => l.id === leafId);
  if (!leaf) throw new Error(`没有这个考点：${leafId}`);
  const own = SYLLABUS_LEAVES.filter((l) => l.subject === leaf.subject);
  return `${leaf.subject === "数学" ? "m" : "c"}${String(own.indexOf(leaf) + 1).padStart(3, "0")}`;
}

export const CLUSTER_SYSTEM = `你在整理考研题库的考法词表。考法是一句话：给出什么条件、要求完成什么任务，不写具体数值，不写题型，不超过 30 字。
输入是同一考点下逐题写的考法描述（编号 D1、D2…），以及这个考点已有的考法（编号 E1、E2…，可能没有）。
把每条描述归到一个考法：能并入已有考法就并入；确实是新的解题任务才新建，新建的考法名按上面的格式重写，概括这一组描述。
条件和任务都相同才算同一考法；只是数字、函数换了不算新考法。一个考点下新建的考法一般不超过 8 个。
只输出 JSON：{"groups":[{"use":"E1"或null,"name":"新考法名（use 为 null 时填）","members":["D1","D3"]}]}。每条描述恰好出现一次。`;

export function clusterPrompt(leafName: string, existing: PatternEntry[], texts: string[]) {
  return `考点：${leafName}

已有考法：
${existing.length ? existing.map((e, i) => `E${i + 1} ${e.name}`).join("\n") : "（无）"}

待归并的描述：
${texts.map((t, i) => `D${i + 1} ${t}`).join("\n")}`;
}

/** 校验归并结果，返回每条描述对应的考法 id，以及新加的考法。 */
export function applyClusters(
  raw: string,
  leaf: string,
  existing: PatternEntry[],
  texts: string[],
): { assign: Map<string, string>; added: PatternEntry[] } {
  const t = raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
  const parsed = JSON.parse(t.slice(t.indexOf("{"), t.lastIndexOf("}") + 1)) as {
    groups?: { use?: string | null; name?: string; members?: string[] }[];
  };
  const groups = parsed.groups ?? [];
  const code = leafCode(leaf);
  let next = Math.max(0, ...existing.map((e) => Number(e.id.split(".").pop()) || 0)) + 1;
  const assign = new Map<string, string>();
  const added: PatternEntry[] = [];
  for (const g of groups) {
    let id: string;
    if (g.use) {
      const e = existing[Number(g.use.slice(1)) - 1];
      if (!e) throw new Error(`没有这个已有考法：${g.use}`);
      id = e.id;
    } else {
      const name = String(g.name ?? "").trim();
      if (!name) throw new Error("新考法没有名字");
      id = `${code}.${next++}`;
      added.push({ id, leaf, name: name.slice(0, 40) });
    }
    for (const m of g.members ?? []) {
      const text = texts[Number(m.slice(1)) - 1];
      if (text === undefined) throw new Error(`没有这条描述：${m}`);
      if (assign.has(text)) throw new Error(`描述重复归类：${m}`);
      assign.set(text, id);
    }
  }
  const missing = texts.filter((x) => !assign.has(x));
  if (missing.length) throw new Error(`有 ${missing.length} 条描述没有归类`);
  return { assign, added };
}
