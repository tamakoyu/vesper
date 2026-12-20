// @vitest-environment jsdom
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { fixture } from "./arrangement-fixture.ts";
import { ArrangementWidget } from "./pages/widgets/arrangement.tsx";

vi.mock("./api.ts", () => ({ api: vi.fn() }));

it("学习安排在档位、范围、预览和确认后渲染矩阵公式，切档仍可用", () => {
  const a = fixture();
  const text = "看懂 $m\\times n$ 和 $a_{ij}$，认出方阵。";
  for (const u of [...a.units, ...a.source]) {
    u.additions.intro = text;
    u.goal = "读出 $a_{ij}$";
  }
  const host = document.createElement("div");
  const root = createRoot(host);
  const actions = {
    sessionId: "s",
    current: a,
    progress: null,
    busy: false,
    saving: false,
    choose: vi.fn(),
    submit: vi.fn(),
    refresh: vi.fn(),
  };
  const render = () =>
    flushSync(() =>
      root.render(<ArrangementWidget a={a} actions={actions} expired={false} direct={false} />),
    );
  try {
    render();
    const row = host.querySelector<HTMLButtonElement>(".tier");
    expect(
      Array.from(row?.querySelectorAll(".benefit annotation") ?? [], (el) => el.textContent),
    ).toEqual(["m\\times n", "a_{ij}"]);
    expect(row?.querySelector(".benefit msub")).not.toBeNull();
    expect(host.querySelector(".scope-edit .katex")).not.toBeNull();
    expect(host.querySelector(".plan-preview .katex")).not.toBeNull();
    flushSync(() => row?.click());
    expect(row?.getAttribute("aria-pressed")).toBe("true");
    expect(host.querySelector(".katex-error")).toBeNull();
    actions.current = { ...a, confirmed: true };
    render();
    expect(host.querySelector(".split .katex")).not.toBeNull();
  } finally {
    root.unmount();
  }
});
