import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { Dialog } from "./dialog.tsx";

vi.mock("./motion.tsx", () => ({ prefersReduced: () => true }));
const source = (name: string) => readFileSync(new URL(name, import.meta.url), "utf8");

it("公用弹窗外层命中全屏固定定位，调用方不重复补 lightbox", () => {
  const css = source("./styles/images.css");
  for (const className of [
    "",
    "study-setup-dialog",
    "arrangement-dialog",
    "question-card-dialog",
    "whats-new-dialog",
  ]) {
    const html = renderToStaticMarkup(
      <Dialog title="学习设置" className={className} onClose={vi.fn()}>
        {() => null}
      </Dialog>,
    );
    const classes = html.match(/^<div class="([^"]+)"/)?.[1]?.split(" ") ?? [];
    const fixed = classes.filter((c) =>
      css.match(new RegExp(`\\.${c}\\s*\\{[^}]*position:\\s*fixed;[^}]*inset:\\s*0;`)),
    );
    expect(fixed).toEqual(["lightbox"]);
  }
  for (const path of [
    "pages/mistakes.tsx",
    "whats-new-dialog.tsx",
    "pages/study-setup.tsx",
    "pages/session-arrangement.tsx",
    "pages/widgets/note-draft.tsx",
  ])
    expect(source(path)).not.toMatch(/<Dialog\b[^>]*className="[^"]*lightbox/);
});

it("右栏无计划时不预告测底", () => {
  const text = source("pages/session.tsx");
  expect(text).toMatch(/className="side-empty">\s*还没有计划图\s*<\/p>/);
  expect(text).not.toContain("摸完底之后");
});
