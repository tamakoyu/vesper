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

const stroke = {
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.3,
  strokeLinejoin: "round",
  strokeLinecap: "round",
} as const;

/** 整理到笔记：一页纸，右上角折角，两行字 */
export function NoteIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      <path d="M4 1.9h5.2L12.4 5v9.1H4z" {...stroke} />
      <path d="M9.1 2v3.1h3.2M6 8.2h4.3M6 10.9h3" {...stroke} />
    </svg>
  );
}

/** 结算：一颗星（结算的结果计入拾星）；结过了是实心 */
export function StarIcon({ filled = false }: { filled?: boolean }) {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      <path
        d="M8 2.2l1.75 3.6 3.95.55-2.87 2.77.7 3.93L8 11.2l-3.53 1.85.7-3.93L2.3 6.35l3.95-.55z"
        {...stroke}
        fill={filled ? "currentColor" : "none"}
      />
    </svg>
  );
}

/** 加号：添加附件 */
export function PlusIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      <path d="M8 3v10M3 8h10" {...stroke} strokeWidth={1.5} />
    </svg>
  );
}

/** 附件里的文本文件 */
export function FileIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path d="M4 1.9h5.2L12.4 5v9.1H4z M9.1 2v3.1h3.2" {...stroke} />
    </svg>
  );
}

/** 回车：发送（和键盘上的回车键一个样子） */
export function ReturnIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      <path d="M13 3.5v4.5a2 2 0 0 1-2 2H3.5M6 7.5 3.5 10 6 12.5" {...stroke} strokeWidth={1.4} />
    </svg>
  );
}

/** 停止生成：一个圆角方块 */
export function StopIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      <rect x="4.5" y="4.5" width="7" height="7" rx="1.5" fill="currentColor" />
    </svg>
  );
}

/** 笔：切到手写白板 */
export function PenIcon() {
  return (
    <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
      <path d="M10.5 2.5l3 3L6 13H3v-3z" {...stroke} />
    </svg>
  );
}

/** 键盘：切回打字 */
export function KeyboardIcon() {
  return (
    <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
      <rect x="1.8" y="4" width="12.4" height="8" rx="1.5" {...stroke} />
      <path d="M4.5 6.6h.01M7 6.6h.01M9.5 6.6h.01M12 6.6h.01M5 9.4h6" {...stroke} />
    </svg>
  );
}

/** 对话气泡：「补充一句」 */
export function SayIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path
        d="M3 4.5A1.5 1.5 0 0 1 4.5 3h7A1.5 1.5 0 0 1 13 4.5v5a1.5 1.5 0 0 1-1.5 1.5H7l-3 2.5V11A1.5 1.5 0 0 1 3 9.5z"
        {...stroke}
        strokeWidth={1.2}
      />
    </svg>
  );
}
