/** 两个侧栏开关用的小图标：一个圆角框，竖线在哪边就是哪边的栏 */
export function PanelIcon({ side }: { side: "left" | "right" }) {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      <rect
        x="1.75"
        y="2.75"
        width="12.5"
        height="10.5"
        rx="2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
      />
      <line
        x1={side === "left" ? 6 : 10}
        x2={side === "left" ? 6 : 10}
        y1="3"
        y2="13"
        stroke="currentColor"
        strokeWidth="1.3"
      />
    </svg>
  );
}
