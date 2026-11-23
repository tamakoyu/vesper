/**
 * 考纲考点和细知识点（移植自插件 syllabus.cjs / knowledge.cjs / outline.cjs）。
 *
 * - 考点（leaf）：拾星计分的最小单位，id 形如 `数学/高等数学/函数、极限、连续/函数的概念与性质`。
 * - 细知识点（point）：考点下面的知识点，id = `考点 id#正式名`。别名（含旧名）只用于把题目标签、历史记录对上。
 */
import {
  OUTLINE,
  type PackSubject,
  POINT_DETAILS,
  SYLLABUS,
  type SyllabusLeaf,
  type SyllabusNode,
} from "@vesper/subject-packs";

export interface SyllabusLeafInfo {
  /** `科目/模块/章/考点` */
  id: string;
  subject: PackSubject;
  /** 科目以下、考点以上的路径：[模块, 章] */
  path: string[];
  name: string;
  kw: string[];
}

const isLeaf = (n: SyllabusNode | SyllabusLeaf): n is SyllabusLeaf => "kw" in n;

/** 考纲树展平成考点列表（数学、408；英语、政治的考点在分值框架里）。 */
export const SYLLABUS_LEAVES: readonly SyllabusLeafInfo[] = (() => {
  const out: SyllabusLeafInfo[] = [];
  const visit = (node: SyllabusNode | SyllabusLeaf, trail: string[], subject: PackSubject) => {
    if (isLeaf(node)) {
      out.push({
        id: [subject, ...trail, node.name].join("/"),
        subject,
        path: trail,
        name: node.name,
        kw: node.kw,
      });
      return;
    }
    for (const c of node.children) visit(c, [...trail, node.name], subject);
  };
  for (const s of SYLLABUS) for (const c of s.children) visit(c, [], s.subject);
  return out;
})();

export interface KnowledgePoint {
  /** `考点 id#正式名` */
  id: string;
  /** 所属考点 id */
  leaf: string;
  subject: PackSubject;
  name: string;
  aliases: string[];
}

export const POINTS: readonly KnowledgePoint[] = SYLLABUS_LEAVES.flatMap((leaf) => {
  const details = POINT_DETAILS[leaf.id];
  if (!details) throw new Error(`缺少考纲知识点：${leaf.id}`);
  return details.map((d) => ({
    id: `${leaf.id}#${d.name}`,
    leaf: leaf.id,
    subject: leaf.subject,
    name: d.name,
    aliases: d.aliases ?? [],
  }));
});

export const POINT_BY_ID: ReadonlyMap<string, KnowledgePoint> = new Map(
  POINTS.map((p) => [p.id, p]),
);

export const POINTS_BY_LEAF: ReadonlyMap<string, readonly KnowledgePoint[]> = (() => {
  const m = new Map<string, KnowledgePoint[]>();
  for (const p of POINTS) {
    const list = m.get(p.leaf) ?? [];
    m.set(p.leaf, list);
    list.push(p);
  }
  return m;
})();

/** 去重，只留这个科目下存在的知识点 id。 */
export function validPointIds(
  ids: readonly string[] | null | undefined,
  subject: string,
): string[] {
  return [...new Set(ids ?? [])].filter((id) => POINT_BY_ID.get(id)?.subject === subject);
}

const norm = (text: string) =>
  String(text || "")
    .toLowerCase()
    .replace(/\s/g, "")
    .replace(/／/g, "/");
const namesBySubject = (() => {
  const m = new Map<string, Map<string, KnowledgePoint[]>>();
  for (const p of POINTS) {
    const index = m.get(p.subject) ?? new Map<string, KnowledgePoint[]>();
    m.set(p.subject, index);
    for (const term of new Set([p.name, ...p.aliases].map(norm))) {
      const list = index.get(term) ?? [];
      index.set(term, list);
      list.push(p);
    }
  }
  return m;
})();

/** 标签（正式名或别名，忽略大小写和空白）精确对上的知识点。 */
export function exactPoints(
  subject: string,
  tags: readonly string[] | null | undefined,
): KnowledgePoint[] {
  const index = namesBySubject.get(subject);
  if (!index) return [];
  return [...new Set((tags ?? []).flatMap((t) => index.get(norm(t)) ?? []))];
}

/** 把一组知识点 id 换算成考点权重：同一考点的知识点合并，权重 = 个数 / 总数。 */
export function leafWeights(ids: readonly string[]): { id: string; w: number }[] {
  const counts = new Map<string, number>();
  for (const id of ids) {
    const leaf = POINT_BY_ID.get(id)?.leaf;
    if (leaf) counts.set(leaf, (counts.get(leaf) ?? 0) + 1);
  }
  return [...counts].map(([id, count]) => ({ id, w: count / ids.length }));
}

/* ── 大纲条目 ── */

export interface OutlineItem {
  id: string;
  subject: PackSubject;
  chapter: string;
  item: string;
  /** 条目名里带「待核」：第三方整理稿列出、官方大纲原文待核对 */
  pending: boolean;
  points: string[];
  /** 引用了不存在的知识点名（校验用，正常应为空） */
  missing: string[];
}

export const OUTLINE_ITEMS: readonly OutlineItem[] = (() => {
  const bySubjectName = new Map(POINTS.map((p) => [`${p.subject}|${p.name}`, p]));
  return OUTLINE.map((o, index) => {
    const points: string[] = [];
    const missing: string[] = [];
    for (const name of o.points) {
      const p = bySubjectName.get(`${o.subject}|${name}`);
      if (p) points.push(p.id);
      else missing.push(name);
    }
    return {
      id: `${o.subject}#${index + 1}`,
      subject: o.subject,
      chapter: o.chapter,
      item: o.item,
      pending: o.item.includes("待核"),
      points,
      missing,
    };
  });
})();

/** 知识点 → 它出现在哪些大纲条目里。不在任何条目里的是延伸方法项。 */
export const OUTLINE_ITEMS_OF_POINT: ReadonlyMap<string, readonly OutlineItem[]> = (() => {
  const m = new Map<string, OutlineItem[]>();
  for (const item of OUTLINE_ITEMS)
    for (const id of item.points) {
      const list = m.get(id) ?? [];
      m.set(id, list);
      list.push(item);
    }
  return m;
})();

/** 延伸方法项：数学 / 408 里没有出现在任何大纲条目下的知识点（如「幂指型极限」）。 */
export const EXTENSION_POINTS: readonly KnowledgePoint[] = POINTS.filter(
  (p) => (p.subject === "数学" || p.subject === "408") && !OUTLINE_ITEMS_OF_POINT.has(p.id),
);

/**
 * 模型没给知识点 id 时的兜底：在题目的考点描述里找出现过的知识点名字（正式名或别名，至少 3 个字），
 * 长的优先、最多 3 个。只认这个科目的。
 */
export function guessPoints(subject: string, text: string): KnowledgePoint[] {
  const t = norm(text);
  const index = namesBySubject.get(subject);
  if (!t || !index) return [];
  const hits = [...index]
    .filter(([term]) => term.length >= 3 && t.includes(term))
    .sort((a, b) => b[0].length - a[0].length);
  const out: KnowledgePoint[] = [];
  for (const [, ps] of hits)
    for (const p of ps) if (!out.includes(p) && out.length < 3) out.push(p);
  return out;
}

/** 模型给的 id 能用就用；一个都用不上时按文字兜底猜（guessPoints）。 */
export function pointsFor(
  ids: readonly string[] | null | undefined,
  subject: string,
  text: string,
): string[] {
  const valid = validPointIds(ids, subject);
  return valid.length ? valid : guessPoints(subject, text).map((p) => p.id);
}
