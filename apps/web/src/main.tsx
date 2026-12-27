import "@vesper/ui/fonts.css";
import "@vesper/ui/tokens.css";
import "./app.css";
import "./pages.css";
import "./notes.css";
import "./ipad.css";
import "./ipad-session.css";
import "./onboarding.css";
import "./settings-dialog.css";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  createRootRoute,
  createRoute,
  createRouter,
  type ErrorComponentProps,
  lazyRouteComponent,
  Outlet,
  RouterProvider,
  redirect,
  useParams,
  useRouterState,
} from "@tanstack/react-router";
import { applyAppearance } from "@vesper/ui";
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { checkDevice, isLanClient, isPairingPage } from "./api.ts";
import { reportError, watchErrors } from "./diagnostics.ts";
import { BankPage } from "./pages/bank.tsx";
import { MistakesPage } from "./pages/mistakes.tsx";
import { PairPage, RePairPage } from "./pages/pair.tsx";
import { PlanPage, planSearch } from "./pages/plan.tsx";
import { PracticePage } from "./pages/practice.tsx";
import { ReviewPage } from "./pages/review.tsx";
import { SessionPage } from "./pages/session.tsx";
import { IpadSessionPaper } from "./pages/session-paper.tsx";
import { SkyPage } from "./pages/sky.tsx";
import { SpecialPage } from "./pages/special.tsx";
import { TodayPage } from "./pages/today.tsx";
import { cachedAppearance, onboardingQuery, queryClient, useAppearance } from "./queries.ts";
import { QuestionFix } from "./question-fix.tsx";
import { isSettingsTab, openSettings, useSettingsTab } from "./settings-dialog.tsx";
import { Shell } from "./shell.tsx";
import { StartupWhatsNew } from "./whats-new-dialog.tsx";

watchErrors();
// 先用上次的配色，避免启动时闪一下默认色
applyAppearance(cachedAppearance());
// macOS 桌面窗口用了隐藏标题栏，左上角要给红绿灯留位置（见 app.css）
if (window.vesper) document.documentElement.dataset.platform = window.vesper.platform;
if (isLanClient) document.documentElement.dataset.device = "ipad";

function ThemedApp({ onboarding }: { onboarding: boolean }) {
  const { data: appearance } = useAppearance();
  const settingsOpen = useSettingsTab() !== null;
  useEffect(() => (appearance ? applyAppearance(appearance) : undefined), [appearance]);
  if (onboarding) return <Outlet />;
  return isLanClient ? (
    <IpadSessionPaper>
      <Shell />
    </IpadSessionPaper>
  ) : (
    <>
      <Shell />
      <StartupWhatsNew settingsOpen={settingsOpen} />
    </>
  );
}

function Root() {
  const path = useRouterState({ select: (s) => s.location.pathname });
  if (isPairingPage(path)) return <Outlet />;
  return <ThemedApp onboarding={path === "/onboarding"} />;
}

const root = createRootRoute({
  component: Root,
  errorComponent: PageError,
  pendingMs: 150,
  pendingMinMs: 0,
  pendingComponent: () => (
    <p className="stub" role="status">
      正在读取启动设置…
    </p>
  ),
  beforeLoad: async ({ location }) => {
    if (isLanClient && !isPairingPage(location.pathname) && !(await checkDevice()))
      throw redirect({ to: "/re-pair", replace: true });
    if (!isLanClient && !isPairingPage(location.pathname) && location.pathname !== "/onboarding") {
      const { status } = await queryClient.ensureQueryData(onboardingQuery);
      if (!status) throw redirect({ to: "/onboarding", replace: true });
    }
  },
});

function desktopOnly() {
  if (isLanClient) throw redirect({ to: "/", replace: true });
}

/** 页面出错时的兜底：说清楚出了什么错，给一个重新加载（默认的是英文 Something went wrong!） */
function PageError({ error }: ErrorComponentProps) {
  useEffect(() => reportError(error), [error]);
  return (
    <div className="stub" role="alert">
      <h2>这一页出错了</h2>
      <p>{(error as Error)?.message || String(error)}</p>
      <p className="faint">数据没有受影响。重新加载试试；还是不行就把这段报错发给开发者。</p>
      <button className="btn sec sm" type="button" onClick={() => location.reload()}>
        重新加载
      </button>
    </div>
  );
}

function PracticeRoute() {
  const { id } = useParams({ from: "/practice/$id" });
  return <PracticePage id={id} />;
}

function SessionRoute() {
  const { id } = useParams({ from: "/session/{-$id}" });
  return <SessionPage id={id} />;
}

const routes = [
  createRoute({ getParentRoute: () => root, path: "/", component: TodayPage }),
  createRoute({
    getParentRoute: () => root,
    path: "/plan",
    validateSearch: planSearch,
    component: PlanPage,
    beforeLoad: desktopOnly,
  }),
  createRoute({ getParentRoute: () => root, path: "/pair", component: PairPage }),
  createRoute({ getParentRoute: () => root, path: "/re-pair", component: RePairPage }),
  createRoute({
    getParentRoute: () => root,
    path: "/onboarding",
    component: lazyRouteComponent(() => import("./pages/onboarding.tsx"), "OnboardingPage"),
    beforeLoad: desktopOnly,
  }),
  // 可选参数：新会话（/session）和已有会话（/session/xxx）是同一个组件，建好会话跳转时不会丢掉正在流式输出的回复
  createRoute({
    getParentRoute: () => root,
    path: "/session/{-$id}",
    component: SessionRoute,
  }),
  createRoute({
    getParentRoute: () => root,
    path: "/settings",
    // 设置是弹窗：旧链接 /settings?tab=ipad 打开对应一类，回到今日
    validateSearch: (s: Record<string, unknown>) => ({
      tab: isSettingsTab(s.tab) ? s.tab : undefined,
    }),
    beforeLoad: (ctx) => {
      desktopOnly();
      openSettings(ctx.search.tab);
      throw redirect({ to: "/" });
    },
  }),
  createRoute({ getParentRoute: () => root, path: "/bank", component: BankPage }),
  createRoute({ getParentRoute: () => root, path: "/review/$week", component: ReviewPage }),
  createRoute({ getParentRoute: () => root, path: "/practice", component: () => <PracticePage /> }),
  createRoute({ getParentRoute: () => root, path: "/practice/$id", component: PracticeRoute }),
  createRoute({
    getParentRoute: () => root,
    path: "/mistakes",
    validateSearch: (s: Record<string, unknown>): { minimum?: boolean } =>
      s.minimum === true ? { minimum: true } : {},
    component: MistakesPage,
  }),
  createRoute({ getParentRoute: () => root, path: "/special", component: SpecialPage }),
  createRoute({
    getParentRoute: () => root,
    path: "/sky",
    component: SkyPage,
    beforeLoad: desktopOnly,
  }),
  createRoute({
    getParentRoute: () => root,
    path: "/notes",
    validateSearch: (s: Record<string, unknown>): { path?: string } =>
      typeof s.path === "string" ? { path: s.path } : {},
    component: lazyRouteComponent(() => import("./pages/notes.tsx"), "NotesPage"),
    beforeLoad: desktopOnly,
  }),
];

const router = createRouter({ routeTree: root.addChildren(routes) });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

const el = document.getElementById("root");
if (!el) throw new Error("找不到 #root");
createRoot(el).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
      <QuestionFix />
    </QueryClientProvider>
  </StrictMode>,
);
