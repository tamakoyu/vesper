/** 过渡用：旧入口固定估时表保留到安排卡接入。学习设置的档位见 docs/plan.md 的「H4 档位和规则」。 */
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
export type StudyMinutes = number | null;
export const STUDY_MODES = {
  learn: "从零学习",
  refresh: "复习查漏",
  challenge: "拔高训练",
  practice: "专项练习",
  explain: "题目讲解",
  "paper-review": "批改讲评",
} as const;
export type StudyMode = keyof typeof STUDY_MODES;

interface StudyOptions {
  depth?: StudyDepth;
  /** 缺省未指定，null 不限。 */
  minutes?: StudyMinutes;
}

export interface LegacyStudySetup extends StudyOptions {
  version?: never;
  kind?: StudyKind;
}

export interface StudySetupV2 extends StudyOptions {
  version: 2;
  kind?: never;
  /** 未选时按开场白判断，仍有歧义则留空。 */
  mode?: StudyMode;
  scope?: "topic" | "chapter" | "question" | "paper";
  probe?: "none" | "quick" | "full";
  questionCount?: number;
  /** 复习只测或试卷只批改。 */
  probeOnly?: boolean;
}

export type StudySetup = LegacyStudySetup | StudySetupV2;

const positive = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v > 0;

export function isStudySetup(value: unknown): value is StudySetup | null {
  if (value === null) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  const v2 = raw.version === 2;
  const keys = Object.keys(raw);
  return (
    keys.length > 0 &&
    keys.every((key) => {
      const entry = raw[key];
      switch (key) {
        case "version":
          return v2;
        case "kind":
          return !v2 && typeof entry === "string" && Object.hasOwn(STUDY_SETUP.kinds, entry);
        case "mode":
          return v2 && typeof entry === "string" && Object.hasOwn(STUDY_MODES, entry);
        case "scope":
          return (
            v2 &&
            typeof entry === "string" &&
            ["topic", "chapter", "question", "paper"].includes(entry)
          );
        case "depth":
          return typeof entry === "string" && Object.hasOwn(STUDY_SETUP.depths, entry);
        case "minutes":
          return (
            entry === null ||
            (v2 ? positive(entry) : STUDY_SETUP.times.some((t) => t.minutes === entry))
          );
        case "probe":
          return (
            v2 &&
            (entry === "none" ||
              (raw.mode === "refresh" && (entry === "quick" || entry === "full")))
          );
        case "probeOnly":
          return (
            v2 &&
            typeof entry === "boolean" &&
            (!entry ||
              raw.mode === "paper-review" ||
              (raw.mode === "refresh" && raw.probe !== "none"))
          );
        case "questionCount":
          return v2 && raw.mode === "practice" && positive(entry);
        default:
          return false;
      }
    })
  );
}

export function spokenMode(text: string): StudyMode | undefined {
  if (/不(?:要|用|想)?(?:批改|判卷|打分)/.test(text))
    return /讲|怎么做/.test(text) ? "explain" : undefined;
  if (/批改|帮我打分|判卷|给.{0,6}打分|只打分/.test(text)) return "paper-review";
  if (/只讲(?:这一?道|原题|这题|[一1]道)/.test(text)) return "explain";
  if (
    /没学过|从零|零基础|带我学|教我|按.{0,8}笔记.{0,12}(?:教|讲)|接着学|继续学|新学|第一次学/.test(
      text,
    )
  )
    return "learn";
  if (
    /复习|回顾|过一遍|再过|巩固|重温|查漏|摸底|测底|测水平|只.{0,4}测一下|学过了.{0,8}哪里不会/.test(
      text,
    )
  )
    return "refresh";
  if (/练综合题|拔高训练/.test(text)) return "challenge";
  if (/专项练习|出[一二三四五六七八九十百两\d]+道/.test(text)) return "practice";
  if (/这道题怎么做|我的草稿|这道题.{0,10}卡在|讲讲这道题/.test(text)) return "explain";
  if (/学习|新学|自学|没学|入门|教一?下|学一?下|(?:想|要|来|开始)学/.test(text)) return "learn";
  return undefined;
}

/** 旧路线仍使用 H7 的类型。 */
export function spokenKind(text: string): "chapter-study" | "chapter-review" | undefined {
  const mode = spokenMode(text);
  if (mode === "refresh") return "chapter-review";
  if (mode === "learn" || /讲讲/.test(text)) return "chapter-study";
}

/** 只转换读取结果。未指定的范围、程度和时间不从历史补齐。 */
export function normalizeStudySetup(value: unknown, opening = "", graded = false): StudySetupV2 {
  const setup = isStudySetup(value) ? value : null;
  let result: StudySetupV2 = { version: 2 };
  if (setup?.version === 2) result = { ...setup };
  else if (setup) {
    const { kind, depth, minutes } = setup;
    if (depth !== undefined) result.depth = depth;
    if (minutes !== undefined) result.minutes = minutes;
    if (kind === "chapter-study" || kind === "chapter-review") {
      result.mode = kind === "chapter-study" ? "learn" : "refresh";
      result.scope = "chapter";
    } else if (kind === "question") {
      result.mode = graded ? "paper-review" : "explain";
      result.scope = graded ? "paper" : "question";
    } else if (kind === "topic") result.scope = "topic";
  }
  // 老界面新建的讲题在存盘时已经过第一次转换，批改表可能稍后才生成。
  if (graded && result.mode === "explain" && result.scope === "question") {
    result.mode = "paper-review";
    result.scope = "paper";
  }
  const mode =
    result.mode ??
    spokenMode(opening) ??
    (result.scope === "topic" && /讲讲/.test(opening) ? "learn" : undefined);
  if (mode) {
    result.mode = mode;
    result.probe ??= mode === "refresh" ? "quick" : "none";
    if (
      mode === "refresh" &&
      result.probe !== "none" &&
      /只.{0,4}(?:摸底|测底|测一下|测水平)/.test(opening)
    )
      result.probeOnly ??= true;
  }
  return result;
}

/** 续学入口会自动填「接着学」，这句话本身不与复习冲突。 */
export function studyConflict(
  setup: StudySetup | null | undefined,
  text: string,
  allModes = false,
) {
  const chosen = normalizeStudySetup(setup).mode;
  const request = spokenMode(text);
  if (!chosen || !request || chosen === request) return;
  if (
    allModes &&
    !(["learn", "refresh"].includes(chosen) && ["learn", "refresh"].includes(request))
  )
    return !/^接着学|不(?:用|要|想)?(?:测|摸底|复习|批改)/.test(text);
  if (chosen === "learn" && request === "refresh" && !/不(?:用|要|想)?(?:测|摸底|复习)/.test(text))
    return true;
  if (chosen === "refresh" && request === "learn" && !/^接着学/.test(text)) return true;
}

export function routeKind(setup?: StudySetup | null): StudyKind | undefined {
  if (setup?.version !== 2) return setup?.kind;
  if (setup.mode === "learn") return "chapter-study";
  if (setup.mode === "refresh") return "chapter-review";
  if (setup.mode === "explain" || setup.mode === "paper-review") return "question";
  return setup.scope === "topic" ? "topic" : undefined;
}

/** 老界面仍编辑原来的三个选择，不把智能判断的结果当作点选。 */
export function setupForControls(value: unknown): LegacyStudySetup | null {
  if (!isStudySetup(value) || !value) return null;
  if (value.version !== 2) return value;
  const { scope, depth } = value;
  // 当前三行控件只认原档位。自定时间留在 v2，不能回送成非法旧值。
  const minutes = STUDY_SETUP.times.find((t) => t.minutes === value.minutes)?.minutes;
  const kind = scope === "topic" ? "topic" : scope ? routeKind(value) : undefined;
  if (!kind && !depth && minutes === undefined) return null;
  return {
    ...(kind ? { kind } : {}),
    ...(depth ? { depth } : {}),
    ...(minutes === undefined ? {} : { minutes }),
  };
}

export function studyDepthLabel(depth: StudyDepth, kind?: StudyKind): string {
  const option = STUDY_SETUP.depths[depth];
  return kind === "question" ? option.questionLabel : option.label;
}

export function studySetupLabel(setup: StudySetup | null, context = false): string {
  if (!setup) return "";
  const { depth, minutes } = setup;
  const kind = routeKind(setup);
  const label = depth && studyDepthLabel(depth, kind);
  const time =
    STUDY_SETUP.times.find((option) => option.minutes === minutes)?.label ??
    (minutes ? `${minutes} 分钟` : undefined);
  const parts = [
    setup.version === 2 && setup.mode
      ? STUDY_MODES[setup.mode]
      : kind && STUDY_SETUP.kinds[kind].label,
    depth && context ? `${label}（难度 ${STUDY_SETUP.depths[depth].difficulty}）` : label,
  ].filter(Boolean);
  const scope = parts.join(" · ");
  if (!time) return scope;
  const duration = context && minutes !== null ? `大概 ${time}` : time;
  return scope ? `${scope}${context && depth ? "· " : " · "}${duration}` : duration;
}

export const studySetupMessage = (setup: StudySetup | null) =>
  `【设置】这次改成：${studySetupLabel(setup) || "未设置"}`;

export type StudyTier = "known" | "weak" | "likely" | "none";

// 过渡用：以下每点估时、测底和收尾常量仅供旧路线和计时器。
const POINT_MINUTES = {
  "chapter-study": { intro: 6, solid: 12, deep: 18, advanced: 28 },
  "chapter-review": { intro: 3, solid: 5, deep: 8, advanced: 13 },
} as const;

export const PROBE_MINUTES = 2.5;
export const ROUTE_WRAP_UP = 1.1;

/** 过渡用。只算讲练，测底另计。大概会的短时确认已包含在内。 */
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
