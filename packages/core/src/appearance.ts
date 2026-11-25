/** 主题。色值、字体、形状在 @vesper/ui 的 tokens.css 里（规格见 docs/plan.md 6.3），这里只放名字，前后端共用。
 *  三套都是浅色，没有明暗模式；拾星星空用每套主题自己的夜色。 */
export const THEMES = [
  { id: "yuzutsu", name: "夕星" },
  { id: "yumebanchi", name: "夢番地" },
  { id: "sparkle", name: "スパークル" },
] as const;

export type ThemeId = (typeof THEMES)[number]["id"];

export interface Appearance {
  theme: ThemeId;
}

export const DEFAULT_APPEARANCE: Appearance = { theme: "yuzutsu" };

/** 2026-11-25 以前的五套配色模板：夕照对应夕星，其余退回默认 */
const LEGACY: Record<string, ThemeId> = { xizhao: "yuzutsu" };

/** 校验并补全外观设置，坏值和旧值退回默认。旧设置里的 mode / accent 直接丢掉。 */
export function normalizeAppearance(v: unknown): Appearance {
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const id = typeof o.theme === "string" ? o.theme : "";
  if (THEMES.some((t) => t.id === id)) return { theme: id as ThemeId };
  return { theme: LEGACY[id] ?? DEFAULT_APPEARANCE.theme };
}
