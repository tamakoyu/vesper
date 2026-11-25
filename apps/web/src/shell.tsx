import { Link, Outlet, useNavigate, useRouterState } from "@tanstack/react-router";
import type { SessionSummary } from "@vesper/server";
import { applyAppearance } from "@vesper/ui";
import { useEffect, useMemo, useState } from "react";
import { PanelIcon } from "./icons.tsx";
import { Lightbox } from "./lightbox.tsx";
import { Toasts } from "./motion.tsx";
import { closeQuestion, QuestionSheet } from "./pages/question-sheet.tsx";
import { useStoredFlag } from "./prefs.ts";
import { useAppearance, useSessions } from "./queries.ts";
import { SessionActions, type SessionMenu } from "./session-actions.tsx";

const MENU = [
  { to: "/", label: "今日" },
  { to: "/bank", label: "题库" },
  { to: "/practice", label: "练习" },
  { to: "/mistakes", label: "错题本" },
  { to: "/special", label: "专项" },
  { to: "/sky", label: "拾星" },
  { to: "/notes", label: "笔记" },
] as const;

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
  const { data: appearance } = useAppearance();
  useEffect(() => (appearance ? applyAppearance(appearance) : undefined), [appearance]);

  const path = useRouterState({ select: (s) => s.location.pathname });
  // 换页面时收起题目详情
  useEffect(() => {
    void path;
    closeQuestion();
  }, [path]);
  const navigate = useNavigate();
  const { data: sessions = [] } = useSessions();
  const [q, setQ] = useState("");
  const [sessionMenu, setSessionMenu] = useState<SessionMenu | null>(null);
  const mac =
    (window.vesper?.platform ?? navigator.platform).toLowerCase().startsWith("darwin") ||
    /mac/i.test(navigator.platform);
  const newSession = () => navigate({ to: "/session/{-$id}", params: { id: undefined } });
  // 左栏可以收起（⌘\ / Ctrl \），记住上次的状态
  const [navOff, setNavOff] = useStoredFlag("vesper-nav-off");
  // ⌘N / Ctrl+N 开新会话（浏览器里 ⌘N 会被浏览器自己拦走，桌面版里有效）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "n") {
        e.preventDefault();
        navigate({ to: "/session/{-$id}", params: { id: undefined } });
      }
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key === "\\") {
        e.preventDefault();
        setNavOff((v) => !v);
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [navigate, setNavOff]);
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
          aria-label={`展开左栏（${key}）`}
          title={`展开左栏（${key}）`}
          onClick={() => setNavOff(false)}
        >
          <PanelIcon side="left" />
        </button>
      )}
      <nav className="nav" aria-label="主导航" hidden={navOff}>
        <div className="brand">
          <i aria-hidden="true" />
          <b>夕星</b>
          <span>Vesper</span>
          <button
            className="icon-btn"
            type="button"
            aria-label={`收起左栏（${key}）`}
            title={`收起左栏（${key}）`}
            onClick={() => setNavOff(true)}
          >
            <PanelIcon side="left" />
          </button>
        </div>
        {/* 新会话放在最顶上（和 Claude、Codex 一样）：最常用的动作，不用先找会话列表 */}
        <button className="new-sess" type="button" onClick={newSession}>
          <span className="plus" aria-hidden="true" />
          新会话
          <kbd>{mac ? "⌘N" : "Ctrl N"}</kbd>
        </button>
        <div className="nmenu">
          {MENU.map((m) => (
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
            placeholder="搜索会话"
            aria-label="搜索会话"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
          <div className="scroll">
            {groups.length === 0 && (
              <div className="nsess-empty">{q ? "没有找到" : "还没有会话"}</div>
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
        <div className="nb">
          <div className="st">
            <i aria-hidden="true" />
            iPad 未连接
          </div>
          <Link
            to="/settings"
            className="ni"
            aria-current={path === "/settings" ? "page" : undefined}
          >
            设置
          </Link>
        </div>
      </nav>
      <main className="main">
        <Outlet />
        <QuestionSheet />
      </main>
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
