import type { DatabaseSync } from "node:sqlite";
import {
  type QuestionKnowledge,
  questionKnowledge,
  sessionTeaching,
  teachingPattern,
} from "@vesper/core";

interface KnowledgeRow {
  id: string;
  subject: string;
  source: string;
  year: number | null;
  number: string | null;
  paper: string | null;
  topics: string | null;
  tested: string;
  methods: string;
  patterns: string;
  routes: string | null;
  labels: string;
  points_empty: number;
}

/** 按小问的重标结果（question_labels）。 */
export interface PartKnowledge {
  part: string;
  tested: string[];
  methods: string[];
  pattern: string | null;
  patternId: string | null;
  status: "草稿" | "已复核" | "需复核";
}

/** 教学与核查使用和计分相同的归类规则。单题查询也支持会话题。 */
export function readQuestionKnowledge(
  sqlite: DatabaseSync,
  filter: {
    subject?: string;
    questionId?: string;
    questionIds?: string[];
    /** 只看旧归类（重标对照差异时用） */
    legacy?: boolean;
  } = {},
) {
  const conditions: string[] = [];
  const args: string[] = [];
  if (filter.questionId !== undefined) {
    conditions.push("q.id = ?");
    args.push(filter.questionId);
  } else if (filter.questionIds) {
    conditions.push("q.id IN (SELECT value FROM json_each(?))");
    args.push(JSON.stringify(filter.questionIds));
  } else {
    conditions.push("q.source IN ('真题','习题')");
  }
  if (filter.subject) {
    conditions.push("q.subject = ?");
    args.push(filter.subject);
  }
  // 旧库（还没迁移）或只看旧归类时不读重标表
  const hasLabels =
    !filter.legacy &&
    !!sqlite
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='question_labels'")
      .get();
  const labelColumn = hasLabels
    ? `(SELECT json_group_array(json_object('part', part, 'tested', json(tested), 'methods', json(methods),
                   'pattern', pattern, 'patternId', pattern_id, 'status', status))
              FROM (SELECT * FROM question_labels WHERE question_id=q.id ORDER BY ord)) AS labels`
    : "'[]' AS labels";
  const rows = sqlite
    .prepare(`
    SELECT q.id, q.subject, q.source, q.year, q.number, q.paper, q.topics, q.points_empty,
           (SELECT json_group_array(point_id) FROM question_points
             WHERE question_id=q.id AND relation='tested') AS tested,
           (SELECT json_group_array(value) FROM question_tags
             WHERE question_id=q.id AND kind='method') AS methods,
           (SELECT json_group_array(value) FROM question_tags WHERE question_id=q.id AND kind='pattern') AS patterns,
           (SELECT value FROM question_tags WHERE question_id=q.id AND kind='routes' ORDER BY rowid DESC LIMIT 1) AS routes,
           ${labelColumn}
      FROM questions q WHERE ${conditions.join(" AND ")} ORDER BY q.rowid`)
    .all(...args) as unknown as KnowledgeRow[];
  return rows.map((row) => {
    const tested: string[] = JSON.parse(row.tested);
    const methods: string[] = JSON.parse(row.methods);
    const legacy = questionKnowledge(
      { ...row, topics: JSON.parse(row.topics ?? "[]") ?? [] },
      { [row.id]: { tested, methods, empty: !!row.points_empty } },
    );
    // 教学检索：逐题核对表最优先，其次是可用的重标结果（不含需复核的小问），最后是旧的 AI 归类
    const parts: PartKnowledge[] = JSON.parse(row.labels ?? "[]");
    const usable = parts.filter((p) => p.status !== "需复核");
    const relabeled = !filter.legacy && legacy.status !== "已核对" && usable.length > 0;
    const t = [...new Set(usable.flatMap((p) => p.tested))];
    const resolved: QuestionKnowledge = relabeled
      ? {
          tested: t,
          methods: [...new Set(usable.flatMap((p) => p.methods))].filter((id) => !t.includes(id)),
          status: "重标",
        }
      : legacy;
    const conflict = (stored: string[], effective: string[]) =>
      stored.length > 0 &&
      (stored.length !== effective.length || stored.some((id) => !effective.includes(id)));
    const teaching = teachingPattern(row) ?? sessionTeaching(row.id, row.routes);
    const patterns: string[] = [
      ...new Set([
        ...JSON.parse(row.patterns),
        ...usable.flatMap((p) => (p.patternId ? [p.patternId] : [])),
      ]),
    ];
    if (teaching && !patterns.includes(teaching.id)) patterns.push(teaching.id);
    return {
      id: row.id,
      subject: row.subject,
      source: row.source,
      paper: row.paper,
      number: row.number,
      ...resolved,
      teaching,
      patterns,
      parts,
      needsReview:
        (resolved.status === "已核对" &&
          (conflict(tested, resolved.tested) || conflict(methods, resolved.methods))) ||
        parts.some((p) => p.status === "需复核"),
    };
  });
}

export function questionCounts(bank: readonly Pick<QuestionKnowledge, "tested" | "methods">[]) {
  const tested = new Map<string, number>();
  const methods = new Map<string, number>();
  for (const q of bank) {
    for (const id of q.tested) tested.set(id, (tested.get(id) ?? 0) + 1);
    for (const id of q.methods) methods.set(id, (methods.get(id) ?? 0) + 1);
  }
  return { tested, methods };
}
