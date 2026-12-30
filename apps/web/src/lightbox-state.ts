/** 讲解图只依赖弹层状态。离屏出图不加载图片接口，也不会启动会话连接。 */
import type { ReactNode } from "react";
import type { ImageRef } from "./images.ts";

interface Shown {
  images: ImageRef[];
  figure?: ReactNode;
  index: number;
  from: HTMLElement | null;
}

let shown: Shown | null = null;
const subs = new Set<() => void>();
export const setShown = (v: Shown | null) => {
  shown = v;
  for (const s of subs) s();
};

export function openImages(images: ImageRef[], index = 0) {
  setShown({ images, index, from: document.activeElement as HTMLElement | null });
}

export function openFigure(figure: ReactNode, from: HTMLElement) {
  setShown({ images: [], index: 0, from, figure });
}

export const currentImage = () => shown;
export function subscribe(cb: () => void) {
  subs.add(cb);
  return () => subs.delete(cb);
}
