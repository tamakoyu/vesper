/** 整理笔记的规划：解析模型给的目标，把篇名和科目整理成笔记库能用的路径。 */
import { SYLLABUS_LEAVES } from "@vesper/core";
import { cleanNotePath, NOTE_SUBJECTS } from "./notes.ts";

// 文件名里不能有这些字符，换成长得一样的全角字，「A*的计算」照样看得懂
const FULL_WIDTH: Record<string, string> = {
  ":": "：",
  "*": "＊",
  "?": "？",
  '"': "＂",
  "<": "＜",
  ">": "＞",
  "|": "｜",
};
const RESERVED = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?=\.|$)/i;

/** 模型起的篇名 → 各系统都能用的相对路径（带 .md）。什么都不剩时返回空串。 */
export function legalNotePath(raw: string) {
  const names = raw
    .trim()
    .replace(/^\[\[|\]\]$/g, "")
    // 公式里的反斜杠不是路径分隔符
    .replace(/\$([^$]*)\$/g, (_, formula: string) => formula.replace(/\\/g, ""))
    .replace(/\\/g, "/")
    .replace(/\.md$/i, "")
    .split("/")
    .map((name) =>
      Array.from(name)
        .filter((char) => char.charCodeAt(0) >= 32)
        .map((char) => FULL_WIDTH[char] ?? char)
        .join("")
        .trim()
        .replace(/^\.+\s*|[. ]+$/g, "")
        .replace(RESERVED, "$&_"),
    )
    .filter(Boolean);
  return names.length ? `${names.join("/")}.md` : "";
}

const COURSES: Record<string, string> = {
  高数: "高等数学",
  线代: "线性代数",
  概率论: "概率论与数理统计",
  概率: "概率论与数理统计",
  计网: "计算机网络",
  计组: "计算机组成原理",
};
const SUBJECT_NAMES: [RegExp, string][] = [
  [/^(?:考研)?数学[一二三123]?$/, "数学"],
  [/^(?:计算机)?(?:考研)?408(?:计算机.*)?$|^计算机(?:学科)?专业基础(?:综合)?$/, "408"],
  [/^(?:考研)?英语[一二12]?$/, "英语"],
  [/^(?:考研)?(?:思想)?政治(?:理论)?$/, "政治"],
];
const subjectOf = (name: string) => SUBJECT_NAMES.find(([re]) => re.test(name))?.[1];

/** 去掉科目上面多写的文件夹，「数学一」这类写法统一成科目名。没写科目的原样返回。 */
export function legalSubjectPath(raw: string) {
  const path = legalNotePath(raw);
  const names = path.split("/");
  const at = names.slice(0, -1).findIndex(subjectOf);
  return at < 0 ? path : [subjectOf(names[at] ?? ""), ...names.slice(at + 1)].join("/");
}

/**
 * 模型给的路径 → 笔记库里的位置。已有的笔记原样用；多写了上级文件夹的去掉，漏了科目的按课程补上，
 * 课程也认不出时归到会话的科目。看不出放哪时返回 null。
 */
export function targetPath(raw: string, existing: string[], sessionSubject: string) {
  const exact = cleanNotePath(raw);
  if (existing.includes(exact)) return exact;
  const path = legalSubjectPath(raw);
  const names = path.split("/");
  const [first = ""] = names;
  if (!first || legalNotePath(raw).startsWith("笔记规范/")) return null;
  if (names.length > 1 && NOTE_SUBJECTS.includes(first)) return path;
  if (names.length < 2) {
    const same = existing.filter((path) => path.endsWith(`/${first}`));
    return same.length === 1 ? (same[0] ?? null) : null;
  }
  const course = COURSES[first] ?? first;
  const subject =
    NOTE_SUBJECTS.find((s) => existing.some((path) => path.startsWith(`${s}/${first}/`))) ??
    SYLLABUS_LEAVES.find((leaf) => leaf.path[0] === course)?.subject ??
    (NOTE_SUBJECTS.includes(sessionSubject) ? sessionSubject : undefined);
  return subject ? [subject, ...names].join("/") : null;
}

export interface PlanTarget {
  path: string;
  kind: string;
  reason: string;
}

/**
 * 规划的 JSON。理由里常有没转义的 LaTeX 反斜杠，先补上再解析；
 * 引号没转义、没写完这类解析不了的，逐项把路径找出来。一项都没有时返回空数组。
 */
export function parsePlan(raw: string): PlanTarget[] {
  const text = raw.replace(/\\(["\\/]|u[0-9a-f]{4})?/gi, (all, ok) => (ok ? all : "\\\\"));
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  try {
    const { targets } = JSON.parse(text.slice(start, end + 1)) as { targets?: unknown };
    if (!Array.isArray(targets)) return [];
    return targets.flatMap((t) =>
      t?.path
        ? [{ path: String(t.path), kind: String(t.kind ?? ""), reason: String(t.reason ?? "") }]
        : [],
    );
  } catch {
    const items = text.split(/(?="path"\s*:)/).slice(1);
    return items.flatMap((item) => {
      const path = /^"path"\s*:\s*"([^"\n]+)"/.exec(item)?.[1];
      if (!path) return [];
      const kind = /"kind"\s*:\s*"([^"\n]*)"/.exec(item)?.[1] ?? "";
      const reason = /"reason"\s*:\s*"(.*?)"?\s*(?:\}[\s\S]*)?$/.exec(item)?.[1] ?? "";
      return [{ path: path.replace(/\\\\/g, "\\"), kind, reason: reason.replace(/\\\\/g, "\\") }];
    });
  }
}
