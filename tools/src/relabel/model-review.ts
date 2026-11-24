/**
 * 模型复核：需复核的小问不再等人工，由模型独立判 3 次（每次候选顺序轮换），多数一致且不是低把握才采用。
 * 候选是前几遍（甲、乙、裁决、两次特征判定）给过的主考点，去重；模型也可以选“其他”自己从目录里给。
 * 投票存进工作库第 6–8 遍，由 relabel:import 统一导入，理由写“模型复核”，不标已复核。
 */
import type { BankItem } from "./core.ts";
import type { StoredPart } from "./store.ts";

export const VOTE_PASSES = [6, 7, 8] as const;
/** 第一轮 3 次（第 6–8 遍）；第一轮没定下的，第二轮再判 3 次（第 9–11 遍，能看图时附图）。 */
export const VOTE_ROUNDS = [VOTE_PASSES, [9, 10, 11]] as const;

export interface Candidate {
  tested: string[];
  methods: string[];
  pattern: string;
  from: string[];
}

/** 前几遍在这一小问上给过的主考点，按集合去重；小问划分不同时，把那一遍各小问的结果也列进来。 */
export function candidatesOf(passes: Record<string, StoredPart[]>, part: string): Candidate[] {
  const out: Candidate[] = [];
  for (const [who, parts] of Object.entries(passes)) {
    const own = parts.filter((p) => p.part === part);
    for (const p of own.length ? own : parts) {
      if (!p.tested.length) continue;
      const key = [...p.tested].sort().join("|");
      const hit = out.find((c) => [...c.tested].sort().join("|") === key);
      if (hit) hit.from.push(who);
      else out.push({ tested: p.tested, methods: p.methods, pattern: p.pattern, from: [who] });
    }
  }
  return out;
}

export const MODEL_REVIEW_SYSTEM_SUFFIX = `

## 这次的任务：复核

每个小问附有几位标注者给过的主考点候选，它们互相不一致。逐个对照题目、解析和上面的规范（尤其“主考点怎么取舍”和目录里的〔判定〕说明）选出最合适的一个；都不对就选“其他”，自己从目录里给 1–2 个编号。题目依赖看不到的图、或两个候选确实难以取舍时，confidence 写 low。
只输出 JSON：{"items":[{"id":"R1","choice":"B","tested":[],"confidence":"high","why":"一句理由"}]}。choice 是候选字母或“其他”；选“其他”时 tested 写目录编号，否则 tested 留空。`;

export interface ReviewTask {
  q: BankItem;
  part: string;
  reason: string;
  candidates: Candidate[];
}

/** 第 vote 次投票时候选的顺序：按投票序号轮换，免得总偏向排在前面的。 */
export const rotated = <T>(list: readonly T[], vote: number) =>
  list.map((_, i) => list[(i + vote) % list.length] as T);

export function reviewPrompt(
  tasks: readonly ReviewTask[],
  vote: number,
  codeOf: ReadonlyMap<string, string>,
  nameOf: (id: string) => string,
) {
  const blocks = tasks.map((t, i) => {
    const options = t.q.options ? (JSON.parse(t.q.options) as { key: string; text: string }[]) : [];
    const cands = rotated(t.candidates, vote);
    return [
      `### R${i + 1}（${t.q.paper ?? t.q.book ?? ""}${t.q.number ? ` 第${t.q.number}题` : ""}，小问：${t.part}）`,
      `题干：${t.q.stem}`,
      ...(options.length ? [`选项：${options.map((o) => `${o.key}. ${o.text}`).join("  ")}`] : []),
      `答案：${t.q.answer ?? "（无）"}`,
      `解析：${t.q.analysis ?? "（无）"}`,
      `进入复核的原因：${t.reason || "两遍不一致"}`,
      ...(t.q.figures.length ? [`附图：${t.q.figures.length} 张，按 R 编号顺序附在消息末尾`] : []),
      ...cands.map(
        (c, k) =>
          `候选 ${String.fromCharCode(65 + k)}：${c.tested.map((id) => `${codeOf.get(id)} ${nameOf(id)}`).join("、")}（考法：${c.pattern || "—"}）`,
      ),
    ].join("\n");
  });
  return `下面 ${tasks.length} 个小问，"id" 填 R1…R${tasks.length}。\n\n${blocks.join("\n\n")}`;
}

export interface Vote {
  tested: string[];
  methods: string[];
  pattern: string;
  confidence: "high" | "low";
  why: string;
}

/** 解析一次投票；编号不在目录里、候选字母不存在的那一项丢弃。 */
export function parseVotes(
  raw: string,
  tasks: readonly ReviewTask[],
  vote: number,
  idOfCode: ReadonlyMap<string, string>,
) {
  const t = raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
  const parsed = JSON.parse(t.slice(t.indexOf("{"), t.lastIndexOf("}") + 1)) as {
    items?: {
      id?: string;
      choice?: string;
      tested?: string[];
      confidence?: string;
      why?: string;
    }[];
  };
  const out = new Map<number, Vote>();
  for (const it of parsed.items ?? []) {
    const n = Number(String(it.id ?? "").slice(1)) - 1;
    const task = tasks[n];
    if (!task) continue;
    const confidence = it.confidence === "high" ? "high" : "low";
    const why = String(it.why ?? "");
    const choice = String(it.choice ?? "").trim();
    if (/^[A-Z]$/.test(choice)) {
      const c = rotated(task.candidates, vote)[choice.charCodeAt(0) - 65];
      if (!c) continue;
      out.set(n, { tested: c.tested, methods: c.methods, pattern: c.pattern, confidence, why });
    } else {
      const ids = (it.tested ?? []).map((code) => idOfCode.get(String(code).trim()));
      if (!ids.length || ids.length > 2 || ids.some((x) => !x)) continue;
      out.set(n, { tested: ids as string[], methods: [], pattern: "", confidence, why });
    }
  }
  return out;
}

/** 多数结果：至少 need 次给出同一组主考点，且这几次都不是低把握。 */
export function majority<T extends Pick<StoredPart, "tested" | "confidence">>(
  votes: readonly (T | undefined)[],
  need = 2,
) {
  const counts = new Map<string, number>();
  for (const v of votes) {
    if (!v || v.confidence === "low" || !v.tested.length) continue;
    const key = [...v.tested].sort().join("|");
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const best = [...counts].sort((a, b) => b[1] - a[1])[0];
  if (!best || best[1] < need) return undefined;
  const winner = votes.find(
    (v) => v && v.confidence !== "low" && [...v.tested].sort().join("|") === best[0],
  );
  return winner ? { label: winner, agree: best[1], of: votes.filter(Boolean).length } : undefined;
}

/** 几次判定的主考点完全相同（不管把握高低），且至少 3 次。 */
export function unanimous<T extends Pick<StoredPart, "tested">>(votes: readonly (T | undefined)[]) {
  const got = votes.filter((v): v is T => !!v && v.tested.length > 0);
  if (got.length < 3) return undefined;
  const key = (v: T) => [...v.tested].sort().join("|");
  return got.every((v) => key(v) === key(got[0] as T)) ? got[0] : undefined;
}
