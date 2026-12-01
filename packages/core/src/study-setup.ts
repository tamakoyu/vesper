/** 学习设置的档位见 docs/plan.md 的「H4 档位和规则」。 */
export const STUDY_SETUP = {
  kinds: {
    topic: { label: "小项", estimates: { intro: 20, solid: 40, deep: 60, advanced: 90 } },
    question: { label: "讲题", estimates: { intro: 10, solid: 20, deep: 30, advanced: 45 } },
    "chapter-study": {
      label: "整章学习",
      estimates: { intro: 120, solid: 240, deep: 360, advanced: 600 },
    },
    "chapter-review": {
      label: "整章复习",
      estimates: { intro: 60, solid: 120, deep: 180, advanced: 300 },
    },
  },
  depths: {
    intro: { label: "入门", questionLabel: "只讲这道", difficulty: "1–2" },
    solid: { label: "扎实", questionLabel: "讲透同类", difficulty: "2–3" },
    deep: { label: "深入", questionLabel: "再加变式", difficulty: "3–4" },
    advanced: { label: "拔高", questionLabel: "延伸到难题", difficulty: "4–5" },
  },
  times: [
    { minutes: 30, label: "30 分钟" },
    { minutes: 60, label: "1 小时" },
    { minutes: 120, label: "2 小时" },
    { minutes: 240, label: "半天（约 4 小时）" },
    { minutes: null, label: "不限" },
  ],
  /** 每一行默认「智能判断」：不指定，交给夕星按学生的话和掌握情况自己定 */
  smartLabel: "智能判断",
  overflowHint: "这次学不完，夕星会分几次排",
} as const;

export type StudyKind = keyof typeof STUDY_SETUP.kinds;
export type StudyDepth = keyof typeof STUDY_SETUP.depths;
export type StudyMinutes = (typeof STUDY_SETUP.times)[number]["minutes"];

export interface StudySetup {
  kind?: StudyKind;
  depth?: StudyDepth;
  /** 空值表示「不限」，缺省表示没选时间。 */
  minutes?: StudyMinutes;
}

export function isStudySetup(value: unknown): value is StudySetup | null {
  if (value === null) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return (
    keys.length > 0 &&
    keys.every((key) => {
      const entry = (value as Record<string, unknown>)[key];
      switch (key) {
        case "kind":
          return typeof entry === "string" && Object.hasOwn(STUDY_SETUP.kinds, entry);
        case "depth":
          return typeof entry === "string" && Object.hasOwn(STUDY_SETUP.depths, entry);
        case "minutes":
          return STUDY_SETUP.times.some((time) => time.minutes === entry);
        default:
          return false;
      }
    })
  );
}

export function studyDepthLabel(depth: StudyDepth, kind?: StudyKind): string {
  const option = STUDY_SETUP.depths[depth];
  return kind === "question" ? option.questionLabel : option.label;
}

export function studySetupLabel(setup: StudySetup | null, context = false): string {
  if (!setup) return "";
  const { kind, depth, minutes } = setup;
  const label = depth && studyDepthLabel(depth, kind);
  const time = STUDY_SETUP.times.find((option) => option.minutes === minutes)?.label;
  const parts = [
    kind && STUDY_SETUP.kinds[kind].label,
    depth && context ? `${label}（难度 ${STUDY_SETUP.depths[depth].difficulty}）` : label,
  ].filter(Boolean);
  const scope = parts.join(" · ");
  if (!time) return scope;
  const duration = context && minutes !== null ? `大概 ${time}` : time;
  return scope ? `${scope}${context && depth ? "· " : " · "}${duration}` : duration;
}

export const studySetupMessage = (setup: StudySetup | null) =>
  `【设置】这次改成：${studySetupLabel(setup) || "未设置"}`;

/** 学生话里说的是学还是复习；没说清返回 undefined。「复习」里也有「习」，先看复习。 */
export function spokenKind(text: string): "chapter-study" | "chapter-review" | undefined {
  if (/复习|回顾|过一遍|再过|巩固|重温/.test(text)) return "chapter-review";
  if (
    /学习|新学|自学|没学|从零|零基础|入门|教我|教一?下|讲讲|学一?下|(?:带我|想|要|来|开始)学/.test(
      text,
    )
  )
    return "chapter-study";
  return undefined;
}

export type StudyTier = "known" | "weak" | "likely" | "none";

const POINT_MINUTES = {
  "chapter-study": { intro: 6, solid: 12, deep: 18, advanced: 28 },
  "chapter-review": { intro: 3, solid: 5, deep: 8, advanced: 13 },
} as const;

export const PROBE_MINUTES = 2.5;
export const ROUTE_WRAP_UP = 1.1;

/** 只算讲练，测底另计。大概会的短时确认已包含在内。 */
export function pointMinutes(tier: StudyTier, kind: StudyKind, depth: StudyDepth, factor = 1) {
  if (tier === "known") return 0;
  if (tier === "likely") return 3 * factor;
  return POINT_MINUTES[kind === "chapter-review" ? kind : "chapter-study"][depth] * factor;
}

export function defaultBudget(setup?: StudySetup | null): StudyMinutes {
  return setup?.minutes === undefined ? 60 : setup.minutes;
}

export function routeMinutesText(minutes: number) {
  const rounded = Math.round(minutes / 5) * 5 || Math.ceil(minutes);
  if (rounded < 60) return `${rounded} 分钟`;
  const rest = rounded % 60;
  return `${Math.floor(rounded / 60)} 小时${rest ? ` ${rest} 分` : ""}`;
}
