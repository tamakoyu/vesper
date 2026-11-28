import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, Outlet, useNavigate, useRouterState } from "@tanstack/react-router";
import type { ReleaseNotice, SessionSummary } from "@vesper/server";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { api, isLanClient, socket } from "./api.ts";
import { PanelIcon } from "./icons.tsx";
import { Lightbox } from "./lightbox.tsx";
import { Toasts, toast } from "./motion.tsx";
import { closeQuestion, QuestionSheet } from "./pages/question-sheet.tsx";
import { useStoredFlag } from "./prefs.ts";
import { queryClient, useSessions } from "./queries.ts";
import { SessionActions, type SessionMenu } from "./session-actions.tsx";
import { openSettings, SettingsDialog, useSettingsTab } from "./settings-dialog.tsx";

const MENU = [
  { to: "/", label: "今日" },
  { to: "/bank", label: "题库" },
  { to: "/practice", label: "练习" },
  { to: "/mistakes", label: "错题本" },
  { to: "/special", label: "专项" },
  { to: "/sky", label: "拾星" },
  { to: "/notes", label: "笔记" },
] as const;

const visibleMenu = isLanClient
  ? MENU.filter((item) => item.to !== "/sky" && item.to !== "/notes")
  : MENU;

const ipadNarrow = isLanClient ? matchMedia("(width < 900px)") : undefined;
const narrow = () => ipadNarrow?.matches ?? false;
const watchWidth = (listener: () => void) => {
  ipadNarrow?.addEventListener("change", listener);
  return () => ipadNarrow?.removeEventListener("change", listener);
};

function IpadStatus({ compact = false }: { compact?: boolean }) {
  const connected = useSyncExternalStore(socket.onConnection, socket.isConnected);
  return (
    <div
      className={`nav-status${compact ? " compact" : ""}`}
      data-connected={connected}
      role="status"
    >
      {connected ? "已连上电脑" : "没连上电脑"}
    </div>
  );
}

function DesktopIpadStatus() {
  const [online, setOnline] = useState(() => socket.ipadOnlineDevices);
  useEffect(() => {
    const offPresence = socket.on((message) => {
      if (message.type === "ipad.presence") setOnline(message.onlineDevices);
    });
    setOnline(socket.ipadOnlineDevices);
    const offConnection = socket.onConnection(() => {
      if (!socket.isConnected()) setOnline(0);
    });
    return () => {
      offPresence();
      offConnection();
    };
  }, []);
  return (
    <button
      type="button"
      className="ni desktop-ipad-status"
      data-connected={online > 0}
      onClick={() => openSettings("ipad")}
    >
      {online > 0 ? "iPad 已连接" : "iPad 未连接"}
    </button>
  );
}

function groupSessions(list: SessionSummary[]) {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const week = today - 6 * 86_400_000;
  const groups: { name: string; items: SessionSummary[] }[] = [
    { name: "今天", items: [] },
    { name: "本周", items: [] },
    { name: "更早", items: [] },
  ];
  for (const s of list) {
    const g = s.updatedAt >= today ? groups[0] : s.updatedAt >= week ? groups[1] : groups[2];
    g?.items.push(s);
  }
  return groups.filter((g) => g.items.length);
}

function when(ts: number) {
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString())
    return d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}

export function Shell() {
  const path = useRouterState({ select: (s) => s.location.pathname });
  const settingsOpen = useSettingsTab() !== null;
  // 换页面时收起题目详情
  useEffect(() => {
    void path;
    closeQuestion();
  }, [path]);
  const navigate = useNavigate();
  const { data: sessions = [], isPending: sessionsLoading, isError: sessionsError } = useSessions();
  const [q, setQ] = useState("");
  const [sessionMenu, setSessionMenu] = useState<SessionMenu | null>(null);
  const mac = window.vesper ? window.vesper.platform === "darwin" : /mac/i.test(navigator.platform);
  const newSession = () => navigate({ to: "/session/{-$id}", params: { id: undefined } });
  // 左栏可以收起（⌘\ / Ctrl \），记住上次的状态
  const [desktopNavOff, setDesktopNavOff] = useStoredFlag("vesper-nav-off");
  const isNarrow = useSyncExternalStore(watchWidth, narrow);
  const width = isNarrow ? "narrow" : "wide";
  const [ipadNav, setIpadNav] = useState<Partial<Record<typeof width, boolean>>>({});
  const navOff = isLanClient ? (ipadNav[width] ?? isNarrow) : desktopNavOff;
  const navToggle = useRef<HTMLButtonElement>(null);
  // 焦点所在的侧栏控件消失时，把焦点交给切换后显示的按钮。
  const restoreNavFocus = useRef(false);
  const setNavToggle = useCallback((button: HTMLButtonElement | null) => {
    navToggle.current = button;
    if (button && restoreNavFocus.current) {
      restoreNavFocus.current = false;
      button.focus({ preventScroll: true });
    }
  }, []);
  const toggleNav = useCallback(() => {
    const active = document.activeElement;
    const button = navToggle.current;
    restoreNavFocus.current = active === button || !!button?.closest("nav")?.contains(active);
    if (isLanClient) setIpadNav((v) => ({ ...v, [width]: !navOff }));
    else setDesktopNavOff((v) => !v);
  }, [navOff, setDesktopNavOff, width]);
  // ⌘N / Ctrl+N 开新会话（浏览器里 ⌘N 会被浏览器自己拦走，桌面版里有效）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (
        !isLanClient &&
        (e.metaKey || e.ctrlKey) &&
        !e.shiftKey &&
        !e.altKey &&
        e.key.toLowerCase() === "n"
      ) {
        e.preventDefault();
        navigate({ to: "/session/{-$id}", params: { id: undefined } });
      }
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key === "\\") {
        e.preventDefault();
        toggleNav();
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [navigate, toggleNav]);
  const groups = useMemo(
    () => groupSessions(q ? sessions.filter((s) => s.title.includes(q)) : sessions),
    [sessions, q],
  );

  const key = mac ? "⌘\\" : "Ctrl \\";
  return (
    <div className={`app${navOff ? " nav-off" : ""}`}>
      {navOff && (
        <button
          className="icon-btn nav-show"
          type="button"
          ref={setNavToggle}
          aria-label={`展开左栏（${key}）`}
          title={`展开左栏（${key}）`}
          onClick={toggleNav}
        >
          <PanelIcon side="left" />
        </button>
      )}
      <nav className="nav" aria-label="主导航" hidden={navOff}>
        <div className="brand">
          <BrandMark />
          <b>夕星</b>
          <span>Vesper</span>
          <button
            className="icon-btn"
            type="button"
            ref={navOff ? null : setNavToggle}
            aria-label={`收起左栏（${key}）`}
            title={`收起左栏（${key}）`}
            onClick={toggleNav}
          >
            <PanelIcon side="left" />
          </button>
        </div>
        {/* 新会话放在最顶上（和 Claude、Codex 一样）：最常用的动作，不用先找会话列表 */}
        <button className="new-sess" type="button" onClick={newSession}>
          <span className="plus" aria-hidden="true" />
          新会话
          {!isLanClient && <kbd>{mac ? "⌘N" : "Ctrl N"}</kbd>}
        </button>
        <div className="nmenu">
          {visibleMenu.map((m) => (
            <Link
              key={m.to}
              to={m.to}
              className="ni"
              aria-current={
                path === m.to || (m.to !== "/" && path.startsWith(`${m.to}/`)) ? "page" : undefined
              }
            >
              {m.label}
            </Link>
          ))}
        </div>
        <section className="nsess" aria-label="学习会话">
          <div className="nsess-h">
            <span>学习会话</span>
          </div>
          <input
            className="input search"
            placeholder={isLanClient ? undefined : "搜索会话"}
            aria-label="搜索会话"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
          <div className="scroll">
            {groups.length === 0 && (
              <div className="nsess-empty">
                {isLanClient && sessionsLoading
                  ? "加载中…"
                  : isLanClient && sessionsError
                    ? "读不到学习会话"
                    : q
                      ? "没有找到"
                      : "还没有会话"}
              </div>
            )}
            {groups.map((g) => (
              <div key={g.name}>
                <div className="grp">{g.name}</div>
                {g.items.map((s) => (
                  <Link
                    key={s.id}
                    to="/session/{-$id}"
                    params={{ id: s.id }}
                    className="si"
                    aria-haspopup="menu"
                    aria-current={path === `/session/${s.id}` ? "true" : undefined}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setSessionMenu({
                        session: s,
                        anchor: e.currentTarget,
                        x: e.clientX,
                        y: e.clientY,
                      });
                    }}
                    onKeyDown={(e) => {
                      if (e.key !== "ContextMenu" && !(e.shiftKey && e.key === "F10")) return;
                      e.preventDefault();
                      const rect = e.currentTarget.getBoundingClientRect();
                      setSessionMenu({
                        session: s,
                        anchor: e.currentTarget,
                        x: rect.left,
                        y: rect.bottom,
                      });
                    }}
                  >
                    <span className="a">{s.title}</span>
                    <span className="b">{when(s.updatedAt)}</span>
                  </Link>
                ))}
              </div>
            ))}
          </div>
        </section>
        {!isLanClient && (
          <div className="nb">
            <DesktopIpadStatus />
            <div className="nb-row">
              <button
                type="button"
                className="ni"
                aria-current={settingsOpen ? "page" : undefined}
                onClick={() => openSettings()}
              >
                设置
              </button>
              {window.vesper && <UpdateButton />}
            </div>
          </div>
        )}
        {isLanClient && !navOff && <IpadStatus />}
      </nav>
      {!isLanClient && <SettingsDialog />}
      <main className="main">
        <Outlet />
        <QuestionSheet />
      </main>
      {isLanClient && navOff && <IpadStatus compact />}
      <SessionActions
        menu={sessionMenu}
        closeMenu={() => setSessionMenu(null)}
        onDeleted={(id) => {
          if (path === `/session/${id}`) void newSession();
        }}
      />
      <Toasts />
      <Lightbox />
    </div>
  );
}

/** 设置旁边的「更新」：有新版本才出现，点了在应用里下载安装，装完夕星自己重新打开 */
function UpdateButton() {
  const { data } = useQuery({
    queryKey: ["release"],
    queryFn: () => api<ReleaseNotice | null>("/api/release"),
    refetchInterval: 15 * 60_000,
    retry: false,
  });
  const [state, setState] = useState<"idle" | "install" | number>("idle");
  const install = window.vesper?.installUpdate;

  useEffect(
    () =>
      window.vesper?.onUpdateProgress?.((p) =>
        setState(p.phase === "install" ? "install" : Math.floor((p.received / p.total) * 100)),
      ),
    [],
  );

  if (!data) return null;
  const label = `更新到 ${data.version}`;
  // 没有对应安装包（老发布）或老版本的桌面壳：打开 Release 页手动下载
  if (!data.asset || !install)
    return (
      <a
        className="btn pri sm nb-update"
        href={data.url}
        target="_blank"
        rel="noreferrer"
        title={label}
      >
        更新
      </a>
    );
  const asset = data.asset;
  const busy = state !== "idle";
  return (
    <button
      type="button"
      className="btn pri sm nb-update"
      title={label}
      aria-label={busy ? undefined : label}
      aria-disabled={busy || undefined}
      onClick={() => {
        if (busy) return;
        setState(0);
        install({ version: data.version, ...asset }).catch((error: Error) => {
          setState("idle");
          toast(error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ""));
        });
      }}
    >
      {state === "idle" ? "更新" : state === "install" ? "安装中…" : `${state}%`}
    </button>
  );
}

/** 左栏顶上的小标记，三套主题各一个，按 data-theme 显示（docs/plan.md 6.3）：
 *  夕星是地平线上一颗小星，夢番地是一块「夢」字门牌，スパークル是一颗四角星。 */
export function BrandMark() {
  return (
    <span className="mk" aria-hidden="true">
      <svg className="mk-yz" aria-hidden="true" width="18" height="18" viewBox="0 0 20 20">
        <line
          x1="2"
          y1="14.5"
          x2="18"
          y2="14.5"
          stroke="currentColor"
          strokeWidth="1.2"
          strokeLinecap="round"
          opacity=".5"
        />
        <circle cx="12.5" cy="8" r="2.4" fill="var(--star)" />
      </svg>
      <span className="mk-yb">夢</span>
      <svg className="mk-sp" aria-hidden="true" width="18" height="18" viewBox="0 0 20 20">
        <path
          d="M10 1.5C10.6 6.6 13.4 9.4 18.5 10C13.4 10.6 10.6 13.4 10 18.5C9.4 13.4 6.6 10.6 1.5 10C6.6 9.4 9.4 6.6 10 1.5Z"
          fill="var(--star)"
        />
      </svg>
    </span>
  );
}
