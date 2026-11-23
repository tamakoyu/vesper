/** 记在本机浏览器里的界面开关（左栏、右栏收起没收起）。存不了（隐私模式）也照常能用，只是不记。 */
import { useCallback, useState } from "react";

export function useStoredFlag(key: string, initial = false) {
  const [v, setV] = useState<boolean>(() => {
    try {
      const raw = localStorage.getItem(key);
      return raw == null ? initial : raw === "1";
    } catch {
      return initial;
    }
  });
  const set = useCallback(
    (next: boolean | ((v: boolean) => boolean)) =>
      setV((cur) => {
        const n = typeof next === "function" ? next(cur) : next;
        try {
          localStorage.setItem(key, n ? "1" : "0");
        } catch {}
        return n;
      }),
    [key],
  );
  return [v, set] as const;
}
