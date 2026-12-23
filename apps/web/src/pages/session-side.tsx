import { useLayoutEffect, useRef } from "react";

export function sideLimits(available: number) {
  // 窄时为正文留出约四成，宽时至少 480。两栏始终共用同一行。
  const max = available - Math.min(480, Math.round(available * 0.42));
  return { min: Math.min(318, max), max };
}

export function SideDivider({ full }: { full: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const preferred = useRef<number | null>(null);
  useLayoutEffect(() => {
    const handle = ref.current;
    const side = handle?.parentElement;
    const session = side?.parentElement;
    if (!handle || !side || !session || full) return;
    let drag: { id: number; x: number; width: number } | undefined;
    const bounds = () => sideLimits(session.clientWidth);
    function fit() {
      if (!side?.offsetWidth || !handle || !session) return;
      const { min, max } = bounds();
      const target = preferred.current;
      if (target == null) session.style.removeProperty("--side-width");
      else session.style.setProperty("--side-width", `${Math.min(max, Math.max(min, target))}px`);
      handle.setAttribute("aria-valuemin", String(min));
      handle.setAttribute("aria-valuemax", String(max));
      handle.setAttribute("aria-valuenow", String(side.offsetWidth));
      handle.setAttribute("aria-valuetext", `${side.offsetWidth} 像素`);
    }
    const resize = (size: number) => {
      const { min, max } = bounds();
      preferred.current = Math.min(max, Math.max(min, Math.round(size)));
      fit();
    };
    handle.onpointerdown = (e) => {
      if (e.button !== 0 || drag) return;
      e.preventDefault();
      handle.setPointerCapture(e.pointerId);
      drag = { id: e.pointerId, x: e.clientX, width: side.offsetWidth };
      handle.classList.add("dragging");
    };
    handle.onpointermove = (e) => {
      if (drag?.id === e.pointerId) resize(drag.width + drag.x - e.clientX);
    };
    handle.onlostpointercapture = (e) => {
      if (drag?.id !== e.pointerId) return;
      drag = undefined;
      handle.classList.remove("dragging");
    };
    handle.onkeydown = (e) => {
      const { min, max } = bounds();
      const sizes: Record<string, number> = {
        ArrowLeft: side.offsetWidth + 24,
        ArrowRight: side.offsetWidth - 24,
        Home: min,
        End: max,
      };
      const width = sizes[e.key];
      if (width === undefined) return;
      e.preventDefault();
      resize(width);
    };
    const observer = new ResizeObserver(fit);
    observer.observe(session);
    observer.observe(side);
    fit();
    return () => {
      observer.disconnect();
      handle.onpointerdown =
        handle.onpointermove =
        handle.onlostpointercapture =
        handle.onkeydown =
          null;
      handle.classList.remove("dragging");
      session.style.removeProperty("--side-width");
    };
  }, [full]);
  if (full) return null;
  return (
    // biome-ignore lint/a11y/useSemanticElements: 可聚焦的分栏手柄，需要方向和数值范围。
    <div
      ref={ref}
      className="side-divider"
      role="separator"
      aria-valuenow={342}
      tabIndex={0}
      aria-orientation="vertical"
      aria-controls="rside"
      aria-label="调整右栏宽度"
      title="调整右栏宽度"
    />
  );
}

export function SideExpandIcon({ full }: { full: boolean }) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path
        d={full ? "M2 6h4V2m8 4h-4V2M2 10h4v4m8-4h-4v4" : "M6 2H2v4m8-4h4v4M6 14H2v-4m8 4h4v-4"}
      />
    </svg>
  );
}
