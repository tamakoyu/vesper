import {
  classifySubject,
  POINT_BY_ID,
  POINTS,
  STUDY_MODES,
  type StudySetupV2,
  studyTopics,
  topicScope,
} from "@vesper/core";
import {
  type Database,
  type MessagePart,
  questionCounts,
  readQuestionKnowledge,
  SettingsRepo,
} from "@vesper/db";
import { bankReference } from "./bank-reference.ts";
import { readTextFile } from "./files.ts";
import { numberPoints } from "./learn-proposal.ts";
import { notesAllowed, studentNotePreference } from "./note-access.ts";
import { openingNotes } from "./note-retrieval.ts";
import { checkVault } from "./notes.ts";
import { requiredPoints, routeHistory } from "./route-data.ts";
import { answerEvidence, DAY_MS, isWrong, pointPriors } from "./scope-evidence.ts";
import { openingOptions } from "./study-arrangement.ts";
import { evaluatedUnits, historyBrief, matchingLesson } from "./study-history.ts";
import type { ScopeGroup, WidgetState } from "./types.ts";

/** 只识别文字中明确的材料用途。图片里的笔迹由能看图的主模型判断。 */
export function questionMaterial(text: string, mode?: StudySetupV2["mode"], images = 0) {
  if (mode === "paper-review") return "试卷作答，区分草稿和最终答案，按题号与小问核对。";
  if (/没(?:有|写)?草稿|无草稿|没做过/.test(text))
    return "原题，无草稿时从目标和题眼讲，不猜学生写过哪一步。";
  if (/草稿|我(?:写|算|推|做到|解到)|我的(?:步骤|解法|思路)/.test(text))
    return "原题和学生草稿，从第一处错或卡点接着讲，不记作答。";
  if (images)
    return "分开识别题面、草稿和试卷作答。结合原话判断用途，只有题面就讲原题，确有歧义才问一次。";
  return "原题，无草稿时从目标和题眼讲，不猜学生写过哪一步。";
}

export function openingSubject(text: string) {
  const explicit = bankReference(text).subject;
  if (explicit) return explicit;
  const inferred = classifySubject(text);
  if (inferred !== "其他") return inferred;
  const matches = ["数学", "408"].filter((s) => studyTopics(s, text).length);
  return matches.length === 1 ? matches[0] : "其他";
}

export function attachmentText(parts: MessagePart[], filesDir?: string) {
  return parts
    .flatMap((p) => (p.type === "file" ? [p.name, readTextFile(filesDir, p.path) ?? ""] : []))
    .join("\n");
}

function unfinished(
  database: Database,
  sessionId: string,
  subject: string,
  ids: Set<string>,
  last?: string,
) {
  const rows = database.sqlite
    .prepare(`SELECT p.session_id,n.status,n.point_ids
    FROM plans p JOIN sessions s ON s.id=p.session_id JOIN plan_nodes n ON n.plan_id=p.id
    WHERE p.active=1 AND s.subject=? AND s.id<>? AND s.parent_id IS NULL
      AND s.archived_from IS NULL AND s.origin IS NULL
      AND EXISTS(SELECT 1 FROM json_each(n.point_ids) WHERE value IN (SELECT value FROM json_each(?)))
    ORDER BY s.updated_at DESC,p.created_at DESC,n.ord`)
    .all(subject, sessionId, JSON.stringify([...ids]));
  const previous = last ?? rows[0]?.session_id;
  if (!previous) return;
  const pending = new Set<string>();
  const row = database.sqlite
    .prepare(
      "SELECT state FROM widgets WHERE session_id=? AND kind='scope' ORDER BY rowid DESC LIMIT 1",
    )
    .get(previous);
  const state = JSON.parse(String(row?.state ?? "null")) as WidgetState | null;
  for (const id of state?.scope?.route?.later ?? []) if (ids.has(id)) pending.add(id);
  for (const r of rows) {
    if (r.session_id !== previous) continue;
    for (const id of JSON.parse(String(r.point_ids)) as string[]) {
      if (!ids.has(id)) continue;
      if (r.status === "done") pending.delete(id);
      else pending.add(id);
    }
  }
  return [...pending].slice(0, 8);
}

function distribution(
  database: Database,
  bank: ReturnType<typeof readQuestionKnowledge>,
  ids: Set<string>,
) {
  const types: Record<string, number> = {},
    levels: Record<string, number> = {};
  const mapped = bank.filter((q) => q.tested.some((id) => ids.has(id)));
  const rows = database.sqlite
    .prepare(`SELECT q.type,d.level FROM questions q
    LEFT JOIN question_difficulty d ON d.question_id=q.id
    WHERE q.id IN (SELECT value FROM json_each(?))`)
    .all(JSON.stringify(mapped.map((q) => q.id)));
  for (const r of rows) {
    const type = String(r.type),
      level = String(r.level ?? "未标");
    types[type] = (types[type] ?? 0) + 1;
    levels[level] = (levels[level] ?? 0) + 1;
  }
  return {
    题型: types,
    难度: levels,
    含待复核: mapped.filter((q) => q.needsReview).length,
    仅标签候选: bank.filter((q) => !q.tested.length && q.suggested?.some((id) => ids.has(id)))
      .length,
  };
}

async function notes(database: Database, subject: string, terms: string[]) {
  try {
    const root = checkVault(await new SettingsRepo(database.db).get<string>("notes.vaultPath"));
    const hits = openingNotes(root, subject, terms);
    return hits.length ? hits : "未命中，按考纲或附件继续";
  } catch {
    return "未设置或无法访问笔记库，按考纲或附件继续";
  }
}

/** 开场快照只随当前请求链传递，不写进消息，不计作答。整组缩减，不截断 id。 */
export async function studyBrief(
  database: Database,
  sessionId: string,
  parts: MessagePart[],
  now: number,
  filesDir?: string,
  arranged = false,
  allowNotes?: boolean,
  fileOnly = false,
) {
  const row = database.sqlite
    .prepare("SELECT subject,setup FROM sessions WHERE id=?")
    .get(sessionId);
  const setup = JSON.parse(String(row?.setup ?? "null")) as StudySetupV2 | null;
  if (setup?.version !== 2) return "";
  const text = parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
  const enabled = allowNotes ?? studentNotePreference(text) ?? notesAllowed(database, sessionId);
  const attached = attachmentText(parts, filesDir);
  const images = parts.filter((p) => p.type === "image").length;
  const subject = String(row?.subject ?? "");
  const mode = setup.mode;
  const ref = bankReference(text);
  const limits = text
    .match(
      /只讲(?:这道|原题)|只批改|只测(?:底|水平)?|不(?:用|要)?练习|直接开始|[一二三四五六七八九十百两\d]+(?:分钟|小时|道题?)/g,
    )
    ?.slice(0, 5);
  const original =
    mode === "explain" ||
    mode === "paper-review" ||
    setup.scope === "question" ||
    setup.scope === "paper" ||
    (!mode && (images || ref.no));
  const info = {
    科目: subject || "待确认",
    学习情况: mode ? STUDY_MODES[mode] : "按原话和材料判断",
    要求: limits,
    材料用途: original ? questionMaterial(`${text}\n${attached}`, mode, images) : undefined,
    题量: setup.questionCount,
    测底: mode === "refresh" ? (setup.probeOnly ? "只测" : setup.probe) : undefined,
    允许: !mode ? "按原话和材料判断用途" : !arranged && mode === "learn" ? "先讲后练" : undefined,
    材料: [
      images ? `${images} 张图片，直接看图核对科目、题面和作答` : "",
      attached ? "文本附件" : "",
      enabled && text.includes("笔记") ? "笔记" : "",
    ].filter(Boolean),
    题号: ref.no ? { 年: ref.year, 卷: ref.volume, 题: ref.no, 问: ref.part } : undefined,
  };
  if (original || !subject) return images || original || attached ? JSON.stringify(info) : "";
  let matches = studyTopics(subject, text);
  const fromFile = !matches.length && !!attached;
  if (fromFile) matches = studyTopics(subject, attached.slice(0, 2000));
  if (!matches.length)
    return mode || images || attached
      ? JSON.stringify({ ...info, 范围: "未匹配考纲，先按原话和材料判断。" })
      : "";
  // “线性代数里的行列式”取具体章，不把整个模块带进来。
  matches = matches.filter(
    (m) =>
      !matches.some(
        (n) =>
          n !== m &&
          n.points.some((p) => p.leaf.split("/").slice(1, 3).includes(m.term)) &&
          n.points.length < m.points.length,
      ),
  );
  const terms = matches.map((m) => m.term);
  const selected = new Set(matches.flatMap((m) => m.points.map((p) => p.id)));
  const points = POINTS.filter((p) => selected.has(p.id));
  const ids = points.map((p) => p.id);
  const groups: ScopeGroup[] = [];
  for (const p of points) {
    let g = groups.at(-1);
    if (g?.leaf !== p.leaf) {
      g = { leaf: p.leaf, name: p.leaf.split("/").at(-1) ?? "", role: "core", points: [] };
      groups.push(g);
    }
    g.points.push({ id: p.id, name: p.name });
  }
  const term = terms.join("与");
  const scope = topicScope(subject, term);
  const header = {
    ...info,
    依据: fromFile ? "附件标题或正文命中考纲" : "开场白命中考纲",
    命中: terms.slice(0, 8),
    章节: [...new Set(groups.map((g) => g.leaf.split("/")[2]))].slice(0, 8),
    歧义: matches.flatMap((m) => m.choices).slice(0, 6),
    路线:
      ids.length &&
      scope.points.length === ids.length &&
      scope.points.every((p) => selected.has(p.id))
        ? { topic: term }
        : "只用确认过的细点填 points",
  };
  if (!ids.length || ids.length > 64)
    return JSON.stringify({
      ...header,
      下一步: ids.length ? "范围较大，按章补查 exam_focus。" : "仍有歧义才确认范围。",
    });
  const bank = readQuestionKnowledge(database.sqlite, { subject });
  const counts = questionCounts(bank);
  const evidence = answerEvidence(database);
  const { learned, last } = routeHistory(
    database,
    { session_id: sessionId, created_at: now, seq: Number.MAX_SAFE_INTEGER },
    { stem: "", scope: groups },
    subject,
    evidence,
  );
  const lesson =
    !mode || mode === "learn" || mode === "refresh"
      ? matchingLesson(database, subject, ids, sessionId)
      : undefined;
  const depth =
    openingOptions(text, mode ?? "learn").choice.depth ??
    setup.depth ??
    (mode === "refresh" ? lesson?.link.depth : (lesson?.link.next ?? lesson?.link.depth));
  const priors = pointPriors(database, ids, now, depth, { evidence, learned });
  const assessed =
    lesson && depth
      ? evaluatedUnits(database, lesson.a.units, now, depth, lesson, evidence)
      : undefined;
  const previous =
    lesson && assessed && depth
      ? {
          上次: new Date(lesson.link.at).toLocaleDateString("zh-CN"),
          学完: lesson.link.depth,
          本次参考: depth,
          ...historyBrief(assessed, depth),
        }
      : undefined;
  if (assessed)
    for (const u of assessed) {
      if (u.tier === "known") continue;
      for (const id of u.pointIds) {
        const p = priors[id];
        if (p?.tier === "known") p.tier = "likely";
      }
    }
  const recent = evidence
    .filter(
      (e) =>
        e.at <= now &&
        now - e.at <= 30 * DAY_MS &&
        (isWrong(e) || e.result === "partial" || e.result === "careless") &&
        e.ids.some((id) => selected.has(id)),
    )
    .slice(-3);
  const required = requiredPoints(subject, ids, bank, true);
  const base = {
    ...header,
    接着学: previous,
    细点格式:
      "完整id、掌握档（known已会/likely大概会/weak已知不会/none待确认）、主考标注题数（0为缺口）",
    按考纲分组: groups.map((g) =>
      g.points.map(({ id }) => [id, priors[id]?.tier, counts.tested.get(id) ?? 0]),
    ),
    必要前置: [...new Set(Object.values(required).flatMap((set) => [...set]))].filter((id) =>
      POINT_BY_ID.has(id),
    ),
    依据摘录: ids
      .filter((id) => priors[id]?.at !== undefined)
      .slice(0, 4)
      .map((id) => [id, priors[id]?.why, priors[id]?.eventId]),
    近月错题: recent.map((e) => [
      e.question_id,
      e.unknown ? "不会" : e.result,
      e.ids.filter((id) => selected.has(id)).slice(0, 2),
    ]),
    上次未完: unfinished(database, sessionId, subject, selected, last?.id),
    题库: distribution(database, bank, selected),
  };
  const 笔记 = !enabled
    ? "本轮不用笔记"
    : fileOnly
      ? "仅限学生指定的笔记"
      : await notes(database, subject, terms);
  const result = JSON.stringify({ ...base, 笔记 });
  const numbered = arranged && mode === "learn";
  if (result.length <= 4800) return numbered ? numberPoints(result) : result;
  const compact = JSON.stringify({
    ...base,
    依据摘录: base.依据摘录.slice(0, 2),
    近月错题: base.近月错题.slice(-2),
    上次未完: base.上次未完?.slice(0, 4),
    笔记:
      typeof 笔记 === "string"
        ? 笔记
        : 笔记.map((n) => ({
            path: n.path,
            version: n.version,
            命中: n.命中.slice(0, 2),
            目录: n.目录.slice(0, 3),
            重点: n.重点.map(([at, kind]) => [at, kind]),
          })),
  });
  if (compact.length <= 4800) return numbered ? numberPoints(compact) : compact;
  const fallback = { ...header, 下一步: "按章用 exam_focus 展开完整细点。" };
  const withLesson = JSON.stringify({ ...fallback, 接着学: previous });
  return withLesson.length <= 4800 ? withLesson : JSON.stringify(fallback);
}
