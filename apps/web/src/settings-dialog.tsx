/**
 * 设置：照 Claude 桌面版的设置做成一个大弹窗，盖在当前页面上，关掉回到原处。
 * 左边搜索 + 分组的分类（图标 + 名字），右边分类标题和内容。Esc、右上角 ×、点遮罩都能关。
 * 任何地方用 openSettings("ipad") 之类打开到某一类；/settings 路由只是兼容旧链接，打开弹窗后回今日。
 */
import { type ReactNode, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { prefersReduced } from "./motion.tsx";
import {
  AppearancePanel,
  DataPanel,
  IpadPanel,
  ModelsPanel,
  MomoPanel,
  NotesPanel,
  StudyPanel,
  UsagePanel,
} from "./pages/settings.tsx";

export type SettingsTab =
  | "models"
  | "usage"
  | "appearance"
  | "study"
  | "notes"
  | "momo"
  | "ipad"
  | "data";

/* ───────── 打开 / 关闭（全局一个） ───────── */

let current: SettingsTab | null = null;
const listeners = new Set<() => void>();
const emit = () => {
  for (const l of listeners) l();
};
export function openSettings(tab: SettingsTab = "models") {
  current = tab;
  emit();
}
export function closeSettings() {
  current = null;
  emit();
}
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
export const useSettingsTab = () => useSyncExternalStore(subscribe, () => current);

export const isSettingsTab = (v: unknown): v is SettingsTab =>
  typeof v === "string" && CATEGORIES.some((c) => c.id === v);

/* ───────── 分类 ───────── */

const icon = (d: ReactNode) => (
  <svg
    width="16"
    height="16"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.3"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    {d}
  </svg>
);

interface Category {
  id: SettingsTab;
  label: string;
  /** 搜索时也认这些词 */
  keys: string;
  icon: ReactNode;
  group: number;
  panel: (leave: () => void) => ReactNode;
}

const CATEGORIES: Category[] = [
  {
    id: "models",
    label: "模型",
    keys: "槽位 提供商 ChatGPT 登录 API Key DeepSeek OpenAI 思考 上下文",
    icon: icon(
      <>
        <rect x="3" y="3" width="10" height="10" rx="2" />
        <path d="M6 1.5v1.5M10 1.5v1.5M6 13v1.5M10 13v1.5M1.5 6h1.5M1.5 10h1.5M13 6h1.5M13 10h1.5" />
      </>,
    ),
    group: 0,
    panel: () => <ModelsPanel />,
  },
  {
    id: "usage",
    label: "使用情况",
    keys: "用量 token 缓存 调用",
    icon: icon(<path d="M3 13.5V8.5M8 13.5V3M13 13.5V6M1.5 13.5h13" />),
    group: 0,
    panel: () => <UsagePanel />,
  },
  {
    id: "appearance",
    label: "外观",
    keys: "主题 夕星 夢番地 スパークル 字体 颜色",
    icon: icon(
      <>
        <path d="M8 1.8a6.2 6.2 0 1 0 0 12.4c.9 0 1.3-.6 1.1-1.3-.3-1 .3-1.8 1.3-1.8h1.6a2.2 2.2 0 0 0 2.2-2.2C14.2 4.9 11.4 1.8 8 1.8Z" />
        <circle cx="5" cy="7" r=".6" fill="currentColor" />
        <circle cx="8" cy="4.8" r=".6" fill="currentColor" />
        <circle cx="11" cy="6.4" r=".6" fill="currentColor" />
      </>,
    ),
    group: 1,
    panel: () => <AppearancePanel />,
  },
  {
    id: "study",
    label: "科目与考试",
    keys: "科目 数学 英语 408 政治 考试日期 倒计时",
    icon: icon(
      <>
        <rect x="2" y="3" width="12" height="11" rx="1.5" />
        <path d="M2 6.5h12M5 1.5v3M11 1.5v3" />
      </>,
    ),
    group: 1,
    panel: () => <StudyPanel />,
  },
  {
    id: "notes",
    label: "笔记库",
    keys: "笔记 Obsidian 仓库 文件夹 整理到笔记",
    icon: icon(
      <>
        <path d="M3.5 1.8h6.5l2.5 2.5v9.9h-9z" />
        <path d="M6 7h4.5M6 9.5h4.5M6 12h2.5" />
      </>,
    ),
    group: 1,
    panel: () => <NotesPanel />,
  },
  {
    id: "momo",
    label: "墨墨背单词",
    keys: "墨墨 单词 词汇 token 同步",
    icon: icon(
      <>
        <path d="M2 3.2c2-.8 4-.8 6 .6v10c-2-1.4-4-1.4-6-.6zM14 3.2c-2-.8-4-.8-6 .6v10c2-1.4 4-1.4 6-.6z" />
      </>,
    ),
    group: 2,
    panel: () => <MomoPanel />,
  },
  {
    id: "ipad",
    label: "iPad",
    keys: "iPad 连接 配对 二维码 局域网 手写",
    icon: icon(
      <>
        <rect x="3" y="1.5" width="10" height="13" rx="1.8" />
        <path d="M7 12.5h2" />
      </>,
    ),
    group: 2,
    panel: () => <IpadPanel />,
  },
  {
    id: "data",
    label: "数据",
    keys: "题库包 导入 导出 LearnHarness 首次启动 向导",
    icon: icon(
      <>
        <ellipse cx="8" cy="3.8" rx="5.2" ry="2" />
        <path d="M2.8 3.8v8.4c0 1.1 2.3 2 5.2 2s5.2-.9 5.2-2V3.8M2.8 8c0 1.1 2.3 2 5.2 2s5.2-.9 5.2-2" />
      </>,
    ),
    group: 3,
    panel: (leave) => <DataPanel onLeave={leave} />,
  },
];

/* ───────── 弹窗 ───────── */

export function SettingsDialog() {
  const tab = useSettingsTab();
  if (!tab) return null;
  return <SettingsPanel tab={tab} />;
}

function SettingsPanel({ tab }: { tab: SettingsTab }) {
  const [closing, setClosing] = useState(false);
  const [q, setQ] = useState("");
  const panel = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const from = useRef<HTMLElement | null>(null);

  useEffect(() => {
    from.current = document.activeElement as HTMLElement | null;
    panel.current?.focus();
  }, []);
  // 换分类时内容回到顶上
  useEffect(() => {
    void tab;
    body.current?.scrollTo(0, 0);
  }, [tab]);

  const close = () => {
    if (closing) return;
    const done = () => {
      closeSettings();
      from.current?.focus?.();
    };
    if (prefersReduced()) return done();
    setClosing(true);
    setTimeout(done, 150);
  };

  const shown = useMemo(() => {
    const k = q.trim().toLowerCase();
    if (!k) return CATEGORIES;
    return CATEGORIES.filter((c) => `${c.label} ${c.keys}`.toLowerCase().includes(k));
  }, [q]);
  const cur = CATEGORIES.find((c) => c.id === tab) ?? (CATEGORIES[0] as Category);

  return (
    <div className="sdlg" data-closing={closing || undefined}>
      <button
        className="lb-scrim"
        type="button"
        aria-label="关闭设置"
        tabIndex={-1}
        onClick={close}
      />
      <div
        className="sdlg-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="sdlg-title"
        tabIndex={-1}
        ref={panel}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            close();
          } else if (e.key === "Tab") {
            const f = [
              ...(panel.current?.querySelectorAll<HTMLElement>(
                "a[href], input:not([disabled]), textarea, select:not([disabled]), button:not([disabled]):not([tabindex='-1'])",
              ) ?? []),
            ].filter((el) => el.offsetParent !== null);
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
        <header className="sdlg-top">
          <h2 id="sdlg-title">设置</h2>
          <button className="icon-btn" type="button" aria-label="关闭设置" onClick={close}>
            <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
              <path
                d="M3 3l8 8M11 3l-8 8"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
              />
            </svg>
          </button>
        </header>
        <div className="sdlg-main">
          <nav className="sdlg-side" aria-label="设置分类">
            <label className="sdlg-search">
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <circle cx="7" cy="7" r="4.6" stroke="currentColor" strokeWidth="1.4" />
                <path
                  d="M10.5 10.5 14 14"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                />
              </svg>
              <input
                className="input"
                type="search"
                aria-label="搜索设置"
                placeholder="搜索"
                value={q}
                onChange={(e) => setQ(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && shown[0]) openSettings(shown[0].id);
                }}
              />
            </label>
            <div className="sdlg-cats">
              {shown.map((c, i) => (
                <div key={c.id} className="sdlg-cat-wrap">
                  {i > 0 && shown[i - 1]?.group !== c.group && <hr />}
                  <button
                    type="button"
                    className="sdlg-cat"
                    aria-current={c.id === tab ? "page" : undefined}
                    onClick={() => openSettings(c.id)}
                  >
                    {c.icon}
                    {c.label}
                  </button>
                </div>
              ))}
              {!shown.length && <p className="sdlg-none">没有找到</p>}
            </div>
          </nav>
          <div className="sdlg-body" ref={body}>
            <h3 className="sdlg-h">{cur.label}</h3>
            <div className="sdlg-content" key={cur.id}>
              {cur.panel(close)}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
