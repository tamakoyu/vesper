/**
 * docs/motion.md 里的通用交互：提交按钮、提示条、屏幕阅读器播报。时长和曲线见 tokens.css 的 --t-* / --e-*。
 */
import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

export const prefersReduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
const wait = (ms: number) => new Promise((r) => setTimeout(r, prefersReduced() ? 0 : ms));

/* ───────── 屏幕阅读器播报 ───────── */

let liveEl: HTMLElement | null = null;
/** 用一个隐藏的 aria-live 区域播报「处理中 / 完成 / 失败」 */
export function announce(text: string) {
  if (!liveEl) {
    liveEl = document.createElement("div");
    liveEl.className = "sr";
    liveEl.setAttribute("aria-live", "polite");
    document.body.append(liveEl);
  }
  liveEl.textContent = text;
}

/* ───────── 提交按钮 ───────── */

export type Outcome = "ok" | "bad" | null;
type Phase = "idle" | "shrink" | "load" | "ok" | "bad" | "done";

/**
 * idle →（点击）shrink：文字 170ms 淡出 → load：转圈等结果 → ok：对勾 280ms 描出，停 700ms → done：换成结果文字
 * load → bad：叉号描出，停 700ms → idle（恢复原文字，可以重试）。`run` 返回 null 表示没提交（比如还没填），直接回 idle。
 * 宽度在点击那一刻锁死；全程不设 disabled（会丢焦点），用状态挡重复点击。
 */
export function SubmitButton({
  label,
  doneLabel,
  run,
  done = false,
  ready = true,
  onNotReady,
  className = "btn sec sm",
}: {
  label: string;
  doneLabel: string;
  run: () => Promise<Outcome>;
  /** 已经交过了（打开旧会话时）：直接显示结果文字 */
  done?: boolean;
  /** 还不能交（没填、没选）：点了不播动画，交给 onNotReady（比如把焦点放回输入框） */
  ready?: boolean;
  onNotReady?: () => void;
  className?: string;
}) {
  const [phase, setPhase] = useState<Phase>(done ? "done" : "idle");
  const [width, setWidth] = useState<number>();
  const ref = useRef<HTMLButtonElement>(null);
  const alive = useRef(true);
  // 开发模式的 StrictMode 会先卸载再装一次，所以装上时要重新置 true
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  // 别处（另一个窗口、刷新）把它变成已交：只在空闲时直接跳到结果文字，正在播的对勾动画不打断
  useEffect(() => {
    if (done) setPhase((p) => (p === "idle" ? "done" : p));
  }, [done]);

  async function click() {
    if (phase !== "idle") return;
    if (!ready) {
      onNotReady?.();
      return;
    }
    setWidth(ref.current?.offsetWidth);
    setPhase("shrink");
    announce(`${label}：处理中`);
    await wait(170);
    if (!alive.current) return;
    setPhase("load");
    const res = await run().catch((): Outcome => "bad");
    if (!alive.current) return;
    if (!res) {
      setPhase("idle");
      setWidth(undefined);
      return;
    }
    setPhase(res);
    announce(res === "bad" ? `${label}：失败，请重试` : `${label}：完成`);
    await wait(280 + 700);
    if (!alive.current) return;
    if (res === "bad") {
      setPhase("idle");
      setWidth(undefined);
    } else setPhase("done");
  }

  const busy = phase === "shrink" || phase === "load";
  return (
    <button
      ref={ref}
      type="button"
      className={`${className} mbtn`}
      data-phase={phase}
      style={width ? { width } : undefined}
      aria-busy={busy || undefined}
      aria-disabled={phase === "done" || undefined}
      onClick={click}
    >
      <span className="lbl">{phase === "done" ? doneLabel : label}</span>
      <svg className="spin" viewBox="0 0 16 16" aria-hidden="true">
        <circle
          cx="8"
          cy="8"
          r="6"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeDasharray="2.2 4"
          strokeLinecap="round"
        />
      </svg>
      <span className="mk">
        {(phase === "ok" || phase === "bad") && (
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path
              pathLength={1}
              d={phase === "ok" ? "M3.5 8.5l3 3 6-7" : "M4.5 4.5l7 7M11.5 4.5l-7 7"}
              fill="none"
              stroke="currentColor"
              strokeWidth="1.7"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        )}
      </span>
    </button>
  );
}

/* ───────── 提示条 ───────── */

interface ToastItem {
  undoKey?: string | undefined;
  id: number;
  slot: number;
  text: string;
  undo?: (() => void) | undefined;
  action?: { label: string; run: () => void } | undefined;
  exiting?: boolean;
}

const SLOTS = 3;
let toasts: ToastItem[] = [];
let nextId = 1;
const subs = new Set<() => void>();
const emit = () => {
  for (const s of subs) s();
};
const set = (next: ToastItem[]) => {
  toasts = next;
  emit();
};

/**
 * 右下角提示条：最多 3 条，槽位固定（一条走了别的不挪）；4.2 秒后自动退场；同样的文字还在屏上不重复推。
 * 能撤销的操作不弹确认框，直接做，提示条给「撤销」。
 */
export function toast(
  text: string,
  opts: {
    undo?: () => void;
    undoKey?: string;
    action?: { label: string; run: () => void };
    ms?: number;
  } = {},
) {
  // 同时撤销不同操作时，即使用同一句文案，也要保留各自的撤销按钮。
  if (toasts.some((t) => t.text === text && t.undoKey === opts.undoKey && !t.exiting)) return;
  const used = new Set(toasts.map((t) => t.slot));
  const slot = [...Array(SLOTS).keys()].find((s) => !used.has(s));
  if (slot === undefined) return;
  const id = nextId++;
  set([...toasts, { id, slot, text, undo: opts.undo, undoKey: opts.undoKey, action: opts.action }]);
  setTimeout(() => dismiss(id), opts.ms ?? 4200);
}

function dismiss(id: number) {
  const t = toasts.find((x) => x.id === id);
  if (!t || t.exiting) return;
  if (prefersReduced()) return remove(id);
  set(toasts.map((x) => (x.id === id ? { ...x, exiting: true } : x)));
  setTimeout(() => remove(id), 500); // 兜底：动画事件没来时
}
function remove(id: number) {
  if (toasts.some((x) => x.id === id)) set(toasts.filter((x) => x.id !== id));
}

export function Toasts() {
  const list = useSyncExternalStore(
    (cb) => {
      subs.add(cb);
      return () => subs.delete(cb);
    },
    () => toasts,
  );
  return (
    <div className="toasts">
      {list.map((t) => (
        <div
          key={t.id}
          className="toast"
          role="status"
          data-exiting={t.exiting || undefined}
          style={{ bottom: t.slot * 52 }}
          onAnimationEnd={(e) => {
            if (e.animationName === "toast-out") remove(t.id);
          }}
        >
          <span className="tx">{t.text}</span>
          {t.undo && (
            <ToastBtn
              onClick={() => {
                t.undo?.();
                dismiss(t.id);
              }}
            >
              撤销
            </ToastBtn>
          )}
          {t.action && (
            <ToastBtn
              onClick={() => {
                t.action?.run();
                dismiss(t.id);
              }}
            >
              {t.action.label}
            </ToastBtn>
          )}
          <button className="x" type="button" aria-label="关闭提示" onClick={() => dismiss(t.id)}>
            ×
          </button>
        </div>
      ))}
    </div>
  );
}

function ToastBtn({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button className="btn txt sm" type="button" onClick={onClick}>
      {children}
    </button>
  );
}

/* ───────── 标签页 ───────── */

/**
 * 一组标签只有一条下划线，left / width 260ms 滑到选中项；第一次显示、尺寸变化时直接落位，不播动画。
 * 左右方向键在标签之间移动。
 */
export function Tabs<T extends string>({
  tabs,
  value,
  onChange,
  label,
  end,
}: {
  tabs: { id: T; label: ReactNode; controls?: string; tabId?: string }[];
  value: T;
  onChange: (id: T) => void;
  label: string;
  /** 标签右边的东西（比如窄窗口的「收起」） */
  end?: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const ind = useRef<HTMLSpanElement>(null);
  const placed = useRef(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: 选中项变了要重新落位（滑过去），value 就是触发条件
  useLayoutEffect(() => {
    const el = box.current;
    const bar = ind.current;
    if (!el || !bar) return;
    const place = (animate: boolean) => {
      const b = el.querySelector<HTMLElement>('[aria-selected="true"]');
      if (!b?.offsetWidth) return;
      const still = !animate || !placed.current || prefersReduced();
      if (still) bar.style.transition = "none";
      bar.style.left = `${b.offsetLeft + 10}px`;
      bar.style.width = `${b.offsetWidth - 20}px`;
      if (still) {
        void bar.offsetWidth; // 先落位，再恢复过渡
        bar.style.transition = "";
      }
      placed.current = true;
    };
    place(true);
    const ro = new ResizeObserver(() => place(false));
    ro.observe(el);
    return () => ro.disconnect();
  }, [value]);

  return (
    <div className="tabs has-ind" role="tablist" aria-label={label} ref={box}>
      {tabs.map((t, i) => (
        <button
          key={t.id}
          type="button"
          role="tab"
          id={t.tabId}
          aria-selected={t.id === value}
          aria-controls={t.controls}
          tabIndex={t.id === value ? 0 : -1}
          onClick={() => onChange(t.id)}
          onKeyDown={(e) => {
            if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
            e.preventDefault();
            const next = tabs[(i + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
            if (!next) return;
            onChange(next.id);
            requestAnimationFrame(() =>
              box.current
                ?.querySelector<HTMLElement>('[aria-selected="true"]')
                ?.focus({ preventScroll: true }),
            );
          }}
        >
          {t.label}
        </button>
      ))}
      <span className="ind" ref={ind} aria-hidden="true" />
      {end && (
        <>
          <span className="sp" />
          {end}
        </>
      )}
    </div>
  );
}

/* ───────── 数字滚轴（全应用只在确认结算时用） ───────── */

/** cubic-bezier 曲线（和 CSS 的一样），给 rAF 动画用 */
function bezier(x1: number, y1: number, x2: number, y2: number) {
  const cx = 3 * x1;
  const bx = 3 * (x2 - x1) - cx;
  const ax = 1 - cx - bx;
  const cy = 3 * y1;
  const by = 3 * (y2 - y1) - cy;
  const ay = 1 - cy - by;
  return (x: number) => {
    let t = x;
    for (let k = 0; k < 8; k++) {
      const f = ((ax * t + bx) * t + cx) * t - x;
      const d = (3 * ax * t + 2 * bx) * t + cx;
      if (Math.abs(f) < 1e-6 || !d) break;
      t -= f / d;
    }
    return ((ay * t + by) * t + cy) * t;
  };
}
const rollEase = bezier(0.16, 1, 0.3, 1);
const ROW = 1.16; // 每个数字的高度（em）
const DIGITS = Array.from({ length: 50 }, (_, k) => k % 10);

/**
 * 每一位是一根 0–9 重复 5 遍的轨道。`value` 变了：位数没变就每位至少滚一整圈，900ms 停稳，相邻错开 45ms
 * （上限总时长的 45%）；位数变了、或者不要动画时直接落到新值。
 */
export function Roller({ value, animate }: { value: string; animate: boolean }) {
  const tracks = useRef<(HTMLSpanElement | null)[]>([]);
  const shown = useRef<string>(value);
  const chars = [...value];

  // 只在数值变了的时候滚；animate 是那一刻的开关，不是触发条件
  // biome-ignore lint/correctness/useExhaustiveDependencies: 见上
  useLayoutEffect(() => {
    const from = [...shown.current].filter((c) => /\d/.test(c));
    const to = [...value].filter((c) => /\d/.test(c));
    shown.current = value;
    const set = (el: HTMLSpanElement | null, off: number) => {
      if (el) el.style.transform = `translate3d(0, ${-off * ROW}em, 0)`;
    };
    if (!animate || prefersReduced() || from.length !== to.length || from.join() === to.join()) {
      for (const [i, d] of to.entries()) set(tracks.current[i] ?? null, Number(d));
      return;
    }
    // 先摆在旧值上（这一帧还没画），再开始滚
    for (const [i, d] of from.entries()) set(tracks.current[i] ?? null, Number(d));
    const dur = 900;
    const n = to.length;
    const maxDelay = n > 1 ? Math.min(45 * (n - 1), dur * 0.45) : 0;
    const span = dur - maxDelay;
    let raf = 0;
    const t0 = performance.now();
    const frame = (now: number) => {
      let running = false;
      to.forEach((dStr, i) => {
        const d = Number(dStr);
        const f = Number(from[i]) % 10;
        const target = d + 10 * Math.ceil((f + 10 - d) / 10); // 至少一整圈
        const delay = n > 1 ? (maxDelay * i) / (n - 1) : 0;
        const p = Math.min(1, Math.max(0, (now - t0 - delay) / span));
        if (p < 1) running = true;
        set(tracks.current[i] ?? null, p >= 1 ? d : f + (target - f) * rollEase(p));
      });
      if (running) raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [value]);

  let di = 0;
  return (
    <b className="roller" role="img" aria-label={value}>
      {chars.map((c, i) => {
        if (!/\d/.test(c))
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: 字符位置就是身份
            <span key={i} className="s" aria-hidden="true">
              {c}
            </span>
          );
        const k = di++;
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: 字符位置就是身份
          <span key={i} className="w" aria-hidden="true">
            <span
              className="t"
              ref={(el) => {
                tracks.current[k] = el;
              }}
            >
              {DIGITS.map((d, j) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: 轨道上的第几个数字
                <span key={j}>{d}</span>
              ))}
            </span>
          </span>
        );
      })}
    </b>
  );
}
