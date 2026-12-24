import { expect } from "@playwright/test";
import { test } from "./desktop.ts";

test.use({ seedNotes: true });

test("在临时笔记库新建、按段编辑、全文搜索并打开反向链接", async ({ desktopPage: page }) => {
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("link", { name: "笔记", exact: true })
    .click();
  const main = page.getByRole("main");
  await expect(main.getByRole("heading", { name: "笔记", exact: true })).toBeVisible();

  await main.getByRole("button", { name: "新建笔记", exact: true }).click();
  const title = main.getByRole("textbox", { name: "笔记名" });
  await title.fill("合成结论");
  await title.press("Enter");
  await expect(main.getByRole("heading", { name: "合成结论", exact: true })).toBeVisible();

  await main.getByRole("button", { name: "新增一段" }).click();
  const source = main.getByRole("textbox", { name: "编辑这一段" });
  await source.fill("## 例子\n\n合成全文标记 $x^2$");
  await source.press("Escape");
  await expect(main.getByText("已保存", { exact: true })).toBeVisible();
  await expect(main.getByText("合成全文标记", { exact: false })).toBeVisible();
  await expect(main.locator(".nb-blk .katex")).toHaveCount(1);
  await main.getByText("合成全文标记", { exact: false }).click();
  await expect(source).toContainText("合成全文标记");
  await source.press("Escape");

  const search = main.getByRole("textbox", { name: "搜索笔记" });
  await search.fill("全文标记");
  await expect(main.locator(".nt-hit")).toHaveCount(1);
  await main.locator(".nt-hit").getByText("合成结论", { exact: true }).click();

  const sideButton = main.getByRole("button", { name: /^反向链接/ });
  if (await sideButton.isVisible()) await sideButton.click();
  const side = main.getByRole("complementary", { name: "笔记旁栏" });
  await side.getByRole("button", { name: "合成索引", exact: true }).click();
  await expect(main.getByRole("heading", { name: "合成索引", exact: true })).toBeVisible();
  await main.getByRole("button", { name: "这条例子", exact: true }).click();
  await expect(main.getByRole("heading", { name: "合成结论", exact: true })).toBeVisible();
});

test("从会话点开笔记时直接到那一篇", async ({ desktopPage: page }) => {
  const url = new URL(page.url());
  url.pathname = "/notes";
  url.search = `?path=${encodeURIComponent("合成索引.md")}`;
  await page.goto(url.href);
  await expect(
    page.getByRole("main").getByRole("heading", { name: "合成索引", exact: true }),
  ).toBeVisible();
});
