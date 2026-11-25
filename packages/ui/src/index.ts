import type { Appearance } from "@vesper/core";

/** 把主题写到 <html data-theme> 上。三套主题都是浅色，不跟随系统明暗。返回空的清理函数，方便放进 useEffect。 */
export function applyAppearance(a: Appearance, root: HTMLElement = document.documentElement) {
  root.dataset.theme = a.theme;
  delete root.dataset.mode;
  delete root.dataset.accent;
  return () => {};
}

/** 每套主题的窗口底色，给 Electron 建窗口时用（和 tokens.css 的 --bg 一致） */
export const THEME_BG: Record<Appearance["theme"], string> = {
  yuzutsu: "#faf9f5",
  yumebanchi: "#fafaf8",
  sparkle: "#f9f9fb",
};
