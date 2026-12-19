/**
 * 弹层（docs/motion.md「弹层」）：只在少数确实要弹的地方用（换笔记位置、看大图）。
 * 遮罩 180ms 淡入，面板 220ms 进场，关闭 150ms；打开时焦点移进面板并锁在里面，Esc 和点遮罩关闭，
 * 关闭后焦点回到打开前的元素。
 */
import { type ReactNode, useEffect, useRef, useState } from "react";
import { prefersReduced } from "./motion.tsx";

function tabStops(root: HTMLElement) {
  return Array.from(
    root.querySelectorAll<HTMLElement>(
      "input, textarea, select, button, a[href], summary, [tabindex]",
    ),
  ).filter(
    (el) =>
      el.tabIndex >= 0 &&
      !el.matches(":disabled") &&
      !el.closest("[hidden], [inert]") &&
      el.getClientRects().length > 0,
  );
}

export function Dialog({
  className,
  title,
  onClose,
  children,
}: {
  className?: string;
  title: string;
  /** 关掉（动画放完之后才调用） */
  onClose: () => void;
  children: (close: () => void) => ReactNode;
}) {
  const [closing, setClosing] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const from = useRef<HTMLElement | null>(null);

  useEffect(() => {
    from.current = document.activeElement as HTMLElement | null;
    const frame = requestAnimationFrame(() => {
      const el = panel.current;
      if (!el) return;
      const stops = tabStops(el);
      const first = stops.find((stop) => stop.matches("input, textarea, select, button"));
      (first ?? stops[0] ?? el).focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  const close = () => {
    if (closing) return;
    const done = () => {
      onClose();
      from.current?.focus({ preventScroll: true });
    };
    if (prefersReduced()) return done();
    setClosing(true);
    setTimeout(done, 150);
  };

  return (
    <div
      className={className ? `lightbox dlg ${className}` : "lightbox dlg"}
      data-closing={closing || undefined}
    >
      <button className="lb-scrim" type="button" aria-label="关闭" tabIndex={-1} onClick={close} />
      <div
        className="lb-panel dlg-panel"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        ref={panel}
        tabIndex={-1}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            close();
          } else if (e.key === "Tab") {
            const f = tabStops(e.currentTarget);
            const active = document.activeElement;
            if (
              !f.length ||
              active === e.currentTarget ||
              (e.shiftKey ? active === f[0] : active === f.at(-1))
            ) {
              e.preventDefault();
              (e.shiftKey ? f.at(-1) : f[0])?.focus();
            }
          }
        }}
      >
        <h2 className="dlg-title">{title}</h2>
        {children(close)}
      </div>
    </div>
  );
}
