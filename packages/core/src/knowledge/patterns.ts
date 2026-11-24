import {
  BOUNDARIES,
  GAP_DRILLS,
  GAP_REVIEW,
  PILOT_DRILLS,
  PILOT_PATTERNS,
  TEACHING_CARDS,
  TEACHING_CARDS_408,
  TEACHING_DRILLS,
  TEACHING_DRILLS_408,
} from "@vesper/subject-packs";
import { exactPoints } from "./points.ts";

type DrillSource = (typeof PILOT_DRILLS)[number] & { subject?: string };
type CardSource = (typeof PILOT_PATTERNS)[number] & { status?: string; subject?: string };
const ALL_DRILLS: DrillSource[] = [
  ...PILOT_DRILLS,
  ...(TEACHING_DRILLS as DrillSource[]),
  ...(TEACHING_DRILLS_408 as DrillSource[]),
  ...(GAP_DRILLS as DrillSource[]),
];
/** 自编缺题练习的 patternId：不挂原题 */
export const GAP_PATTERN = "gap";
const ALL_CARDS: CardSource[] = [
  ...PILOT_PATTERNS,
  ...(TEACHING_CARDS as CardSource[]),
  ...(TEACHING_CARDS_408 as CardSource[]),
];

function pointIds(names: string[], subject = "数学") {
  return names.map((name) => {
    const [point] = exactPoints(subject, [name]);
    if (!point) throw new Error(`试标引用的细点无效：${name}`);
    return point.id;
  });
}

export const DIAGNOSTIC_DRILLS = ALL_DRILLS.map((d) => ({
  ...d,
  pointId: pointIds([d.point], d.subject)[0] as string,
}));

export const TEACHING_PATTERNS = ALL_CARDS.map((p) => ({
  id: p.id,
  subject: p.subject ?? "数学",
  name: p.name,
  papers: p.papers,
  version: 1,
  drills: DIAGNOSTIC_DRILLS.filter((d) => d.patternId === p.id).map(({ id, observation }) => ({
    id,
    observation,
  })),
  status: (p.status === "模型草稿" ? "模型草稿" : "试标草稿") as
    | "试标草稿"
    | "模型草稿"
    | "模型解题",
  parts: p.parts.map((part) => ({
    part: part.part,
    targets: pointIds(part.targets, p.subject),
    probes: part.probes,
    routes: part.routes.map((route) => ({
      ...route,
      methods: pointIds(route.methods, p.subject),
      requires: pointIds(route.requires, p.subject),
    })),
  })),
}));

export function teachingPattern(q: {
  source: string;
  subject: string;
  paper: string | null;
  number: string | null;
}) {
  if (q.source !== "真题") return undefined;
  return TEACHING_PATTERNS.find(
    (p) => p.subject === q.subject && p.papers.includes(`${q.paper}/${q.number}`),
  );
}

/** 题库外的题：模型独立解题后记下的解法路线（question_tags kind=routes），结构与教学卡相同，状态为“模型解题”。 */
export interface SessionRoutes {
  parts: {
    part: string;
    targets: string[];
    routes: { signal: string; methods: string[]; requires: string[]; steps?: string[] }[];
  }[];
}
export function sessionTeaching(questionId: string, raw: string | null) {
  if (!raw) return undefined;
  const r = JSON.parse(raw) as SessionRoutes;
  if (!r.parts?.length) return undefined;
  return {
    id: `session:${questionId}`,
    name: "本题解法（模型独立解题）",
    papers: [] as string[],
    version: 1,
    drills: [] as { id: string; observation: string }[],
    status: "模型解题" as const,
    parts: r.parts.map((p) => ({
      part: p.part,
      targets: p.targets,
      probes: [] as { observation: string; check: string }[],
      routes: p.routes.map((x) => ({ ...x, steps: x.steps ?? [] })),
    })),
  };
}

/** 展示与专题直接相关的试标解法；记录解法归属，供教师决定是否要单测。 */
export function topicMethods(coreIds: Iterable<string>) {
  const core = new Set(coreIds);
  const candidates = new Map<string, Set<string>>();
  for (const pattern of TEACHING_PATTERNS) {
    for (const part of pattern.parts) {
      if (!part.targets.some((id) => core.has(id))) continue;
      for (const route of part.routes)
        for (const id of [...route.requires, ...route.methods]) {
          if (core.has(id)) continue;
          const reasons = candidates.get(id) ?? new Set<string>();
          reasons.add(pattern.name);
          candidates.set(id, reasons);
        }
    }
  }
  return [...candidates].map(([id, patterns]) => ({ id, 适用考法: [...patterns] }));
}

/** 某个细点在教学草稿里的角色和可直接使用的单步诊断。供缺主考题的细点在摸底时取证。 */
export function teachingUse(pointId: string) {
  const roles = new Set<"目标" | "解法" | "前置">();
  const patterns = new Set<string>();
  for (const pattern of TEACHING_PATTERNS)
    for (const part of pattern.parts) {
      const hit = (role: "目标" | "解法" | "前置") => {
        roles.add(role);
        patterns.add(pattern.id);
      };
      if (part.targets.includes(pointId)) hit("目标");
      for (const route of part.routes) {
        if (route.methods.includes(pointId)) hit("解法");
        if (route.requires.includes(pointId)) hit("前置");
      }
    }
  return {
    roles: [...roles],
    patterns: [...patterns],
    drills: DIAGNOSTIC_DRILLS.filter((d) => d.pointId === pointId),
  };
}

const reviewItem = (item: (typeof GAP_REVIEW.items)[number], adjacent: boolean) => ({
  ...item,
  adjacent,
  pointId: pointIds([item.point], (item as { subject?: string }).subject)[0] as string,
});

/** 缺口核查记录：本批专题内的细点和抽查的相邻细点。 */
export const GAP_REVIEWS = [
  ...GAP_REVIEW.items.map((item) => reviewItem(item, false)),
  ...GAP_REVIEW.adjacent.map((item) => reviewItem(item, true)),
].map((item) => ({
  ...item,
  version: GAP_REVIEW.version,
  status: (item as { by?: string }).by ?? GAP_REVIEW.status,
}));

export const gapReview = (pointId: string) => GAP_REVIEWS.find((r) => r.pointId === pointId);

/** 相邻细点的边界定义（重标时用，见 subject-packs/data/boundaries.json）。 */
export { BOUNDARIES } from "@vesper/subject-packs";

/** 近邻组：两个细点在题目里常同时成立，按点找题时互为候选。 */
export function neighborsOf(pointId: string): string[] {
  const out = new Set<string>();
  for (const group of BOUNDARIES.neighbors) {
    const ids = group.points.map((n) => exactPoints(group.subject, [n])[0]?.id ?? "");
    if (ids.includes(pointId)) for (const id of ids) if (id && id !== pointId) out.add(id);
  }
  return [...out];
}
