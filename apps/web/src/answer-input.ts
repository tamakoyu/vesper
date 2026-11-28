/**
 * 作答区的两件公用事（A7）：
 * - 只有 iPad 这类用笔的设备才给可编辑的手写板；电脑上用打字、选图或粘贴照片。
 * - 作答区开着时，⌘V / Ctrl+V 粘贴的图片直接加进作答照片；粘贴文字照常。
 */
import { type RefObject, useEffect, useRef } from "react";
import { imagesFrom } from "./images.ts";

export { inkInput } from "./device.ts";

/** 剪贴板里的图片：截图复制时有的浏览器 files 是空的，只在 items 里 */
export function clipboardImages(data: DataTransfer | null): File[] {
  if (!data) return [];
  const files = imagesFrom(data);
  if (files.length) return files;
  return [...(data.items ?? [])]
    .filter((it) => it.kind === "file" && it.type.startsWith("image/"))
    .map((it) => it.getAsFile())
    .filter((f): f is File => !!f);
}

function editable(el: Element | null): boolean {
  if (!el) return false;
  if (el instanceof HTMLTextAreaElement) return true;
  if (el instanceof HTMLInputElement)
    return !["button", "checkbox", "radio", "file", "submit", "reset"].includes(el.type);
  return (el as HTMLElement).isContentEditable === true;
}

/**
 * 作答区开着时接管粘贴的图片。焦点在作答区外面的输入框里时不管（那是别的输入框的粘贴）；
 * 别的地方已经接管了（比如会话输入框粘贴附件）也不管。
 */
export function usePasteImages(
  enabled: boolean,
  onFiles: (files: File[]) => void,
  area?: RefObject<HTMLElement | null>,
) {
  const cb = useRef(onFiles);
  cb.current = onFiles;
  useEffect(() => {
    if (!enabled) return;
    const onPaste = (e: ClipboardEvent) => {
      if (e.defaultPrevented) return;
      const files = clipboardImages(e.clipboardData);
      if (!files.length) return;
      const focus = document.activeElement;
      if (editable(focus) && !(area?.current && focus && area.current.contains(focus))) return;
      e.preventDefault();
      cb.current(files);
    };
    addEventListener("paste", onPaste);
    return () => removeEventListener("paste", onPaste);
  }, [enabled, area]);
}

/* ───────── 作答草稿：记在本机，刷新后接着写（存不了就不记） ───────── */

export function loadDraft<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

/** value 为 null 时删掉草稿（交了、清空了） */
export function useSaveDraft(key: string, value: unknown) {
  const json = value == null ? null : JSON.stringify(value);
  useEffect(() => {
    try {
      if (json == null) localStorage.removeItem(key);
      else localStorage.setItem(key, json);
    } catch {}
  }, [key, json]);
}
