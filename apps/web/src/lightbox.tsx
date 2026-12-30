/**
 * 看大图（docs/motion.md「弹层」）：遮罩 180ms 淡入，面板 220ms 进场，关闭 150ms；
 * 打开时焦点移进面板并锁在里面，Esc 和点遮罩关闭，关闭后焦点回到打开前的元素。
 */
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { fileUrl, type ImageRef } from "./images.ts";
import { currentImage, openImages, setShown, subscribe } from "./lightbox-state.ts";
import { prefersReduced } from "./motion.tsx";

export { openFigure, openImages } from "./lightbox-state.ts";

export function Lightbox() {
  const cur = useSyncExternalStore(subscribe, currentImage);
  const [closing, setClosing] = useState(false);
  const panel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!cur) return;
    setClosing(false);
    requestAnimationFrame(() => panel.current?.querySelector<HTMLElement>("[data-first]")?.focus());
  }, [cur]);

  if (!cur) return null;
  const img = cur.images[cur.index];
  const many = cur.images.length > 1;
  const close = () => {
    if (closing) return;
    const from = cur.from;
    const done = () => {
      setShown(null);
      setClosing(false);
      from?.focus();
    };
    if (prefersReduced()) return done();
    setClosing(true);
    setTimeout(done, 150);
  };
  const go = (d: number) =>
    setShown({ ...cur, index: (cur.index + d + cur.images.length) % cur.images.length });

  return (
    <div className="lightbox" data-closing={closing || undefined}>
      <button
        className="lb-scrim"
        type="button"
        aria-label="关闭大图"
        tabIndex={-1}
        onClick={close}
      />
      <div
        className="lb-panel"
        role="dialog"
        aria-modal="true"
        aria-label={
          cur.figure ? "放大图示" : many ? `图片 ${cur.index + 1} / ${cur.images.length}` : "图片"
        }
        ref={panel}
        onKeyDown={(e) => {
          if (e.key === "Escape") close();
          else if (many && e.key === "ArrowRight") go(1);
          else if (many && e.key === "ArrowLeft") go(-1);
          else if (e.key === "Tab") {
            // 焦点锁在面板里
            const f = [...(panel.current?.querySelectorAll<HTMLElement>("button") ?? [])];
            const first = f[0];
            const last = f.at(-1);
            if (e.shiftKey && document.activeElement === first) {
              e.preventDefault();
              last?.focus();
            } else if (!e.shiftKey && document.activeElement === last) {
              e.preventDefault();
              first?.focus();
            }
          }
        }}
      >
        {cur.figure}
        {img && <img src={fileUrl(img.path)} alt="" />}
        <div className="lb-bar">
          {many && (
            <>
              <button className="btn txt sm" type="button" onClick={() => go(-1)}>
                上一张
              </button>
              <span className="n faint">
                {cur.index + 1} / {cur.images.length}
              </span>
              <button className="btn txt sm" type="button" onClick={() => go(1)}>
                下一张
              </button>
            </>
          )}
          <span className="sp" />
          <button className="btn sec sm" type="button" data-first onClick={close}>
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}

/** 一排缩略图，点开看大图 */
export function Thumbs({ images, className = "shot" }: { images: ImageRef[]; className?: string }) {
  if (!images.length) return null;
  return (
    <div className={className}>
      {images.map((im, i) => (
        <button
          key={im.path}
          type="button"
          aria-label={`看大图 ${i + 1}`}
          onClick={() => openImages(images, i)}
        >
          <img src={fileUrl(im.path)} alt="" loading="lazy" />
        </button>
      ))}
    </div>
  );
}
