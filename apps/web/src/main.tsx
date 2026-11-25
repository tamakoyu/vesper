import "@vesper/ui/fonts.css";
import "@vesper/ui/tokens.css";
import "./app.css";
import "./pages.css";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  createRootRoute,
  createRoute,
  createRouter,
  type ErrorComponentProps,
  RouterProvider,
  useParams,
} from "@tanstack/react-router";
import { applyAppearance } from "@vesper/ui";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BankPage } from "./pages/bank.tsx";
import { MistakesPage } from "./pages/mistakes.tsx";
import { Placeholder } from "./pages/placeholder.tsx";
import { PracticePage } from "./pages/practice.tsx";
import { SessionPage } from "./pages/session.tsx";
import { SettingsPage } from "./pages/settings.tsx";
import { SkyPage } from "./pages/sky.tsx";
import { SpecialPage } from "./pages/special.tsx";
import { TodayPage } from "./pages/today.tsx";
import { cachedAppearance, queryClient } from "./queries.ts";
import { Shell } from "./shell.tsx";

// 先用上次的配色，避免启动时闪一下默认色
applyAppearance(cachedAppearance());
// macOS 桌面窗口用了隐藏标题栏，左上角要给红绿灯留位置（见 app.css）
if (window.vesper) document.documentElement.dataset.platform = window.vesper.platform;

const root = createRootRoute({ component: Shell, errorComponent: PageError });

/** 页面出错时的兜底：说清楚出了什么错，给一个重新加载（默认的是英文 Something went wrong!） */
function PageError({ error }: ErrorComponentProps) {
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
  // 可选参数：新会话（/session）和已有会话（/session/xxx）是同一个组件，建好会话跳转时不会丢掉正在流式输出的回复
  createRoute({ getParentRoute: () => root, path: "/session/{-$id}", component: SessionRoute }),
  createRoute({ getParentRoute: () => root, path: "/settings", component: SettingsPage }),
  createRoute({ getParentRoute: () => root, path: "/bank", component: BankPage }),
  createRoute({ getParentRoute: () => root, path: "/practice", component: () => <PracticePage /> }),
  createRoute({ getParentRoute: () => root, path: "/practice/$id", component: PracticeRoute }),
  createRoute({ getParentRoute: () => root, path: "/mistakes", component: MistakesPage }),
  createRoute({ getParentRoute: () => root, path: "/special", component: SpecialPage }),
  createRoute({ getParentRoute: () => root, path: "/sky", component: SkyPage }),
  createRoute({
    getParentRoute: () => root,
    path: "/notes",
    component: () => <Placeholder page="notes" />,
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
    </QueryClientProvider>
  </StrictMode>,
);
