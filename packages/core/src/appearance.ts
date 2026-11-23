/** 配色模板。色值在 @vesper/ui 的 tokens.css 里，这里只放名字，前后端共用。 */
export const THEMES = [
  { id: "guance", name: "观测", note: "默认" },
  { id: "xizhao", name: "夕照", note: "暖色" },
  { id: "zhiben", name: "纸本", note: "" },
  { id: "shimo", name: "石墨", note: "" },
  { id: "yehang", name: "夜航", note: "" },
] as const;

export type ThemeId = (typeof THEMES)[number]["id"];
export type ColorMode = "system" | "light" | "dark";
/** 夜航的强调色候选 */
export type NightAccent = "violet" | "slate" | "none";

export interface Appearance {
  theme: ThemeId;
  mode: ColorMode;
  accent: NightAccent;
}

export const DEFAULT_APPEARANCE: Appearance = { theme: "guance", mode: "system", accent: "violet" };

/** 校验并补全外观设置，坏值退回默认。 */
export function normalizeAppearance(v: unknown): Appearance {
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const theme = THEMES.some((t) => t.id === o.theme)
    ? (o.theme as ThemeId)
    : DEFAULT_APPEARANCE.theme;
  const mode = ["system", "light", "dark"].includes(o.mode as string)
    ? (o.mode as ColorMode)
    : DEFAULT_APPEARANCE.mode;
  const accent = ["violet", "slate", "none"].includes(o.accent as string)
    ? (o.accent as NightAccent)
    : DEFAULT_APPEARANCE.accent;
  return { theme, mode, accent };
}
