import type { Appearance } from "@vesper/core";

const media = () =>
  typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : undefined;

/** 把外观设置写到 <html> 上。mode = system 时跟随系统，系统切换时自动跟着变。返回取消监听的函数。 */
export function applyAppearance(a: Appearance, root: HTMLElement = document.documentElement) {
  const set = () => {
    const dark = a.mode === "dark" || (a.mode === "system" && media()?.matches === true);
    root.dataset.theme = a.theme;
    root.dataset.mode = dark ? "dark" : "light";
    root.dataset.accent = a.accent;
  };
  set();
  if (a.mode !== "system") return () => {};
  const m = media();
  m?.addEventListener("change", set);
  return () => m?.removeEventListener("change", set);
}
