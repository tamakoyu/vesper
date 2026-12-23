import { expect, type Page } from "@playwright/test";
import { questionStem, test } from "./desktop.ts";

async function expectNoPageError(page: Page) {
  await expect(
    page.getByRole("heading", { name: /^(这一页出错了|Something went wrong!)$/ }),
  ).toHaveCount(0);
}

test("从左栏打开所有页面，并通过本地假模型完成一轮会话", async ({ desktopPage: page }) => {
  const nav = page.getByRole("navigation", { name: "主导航" });
  const main = page.getByRole("main");
  const pages = [
    { name: "今日", path: "/", ready: main.getByRole("heading", { name: "今日任务" }) },
    { name: "题库", path: "/bank", ready: main.getByRole("heading", { name: "题库" }) },
    { name: "练习", path: "/practice", ready: main.getByRole("heading", { name: "练习" }) },
    { name: "错题本", path: "/mistakes", ready: main.getByRole("heading", { name: "错题本" }) },
    { name: "专项", path: "/special", ready: main.getByRole("heading", { name: "专项" }) },
    { name: "拾星", path: "/sky", ready: main.getByRole("button", { name: "怎么读这片星系" }) },
    { name: "笔记", path: "/notes", ready: main.getByRole("heading", { name: "笔记" }) },
  ];
  for (const { name, path, ready } of pages) {
    await test.step(`打开「${name}」`, async () => {
      await nav.getByRole("link", { name, exact: true }).click();
      await expect(page).toHaveURL((url) => url.pathname + url.hash === path);
      await expect(ready).toBeVisible();
      await expectNoPageError(page);
    });
  }

  const settings = page.getByRole("dialog", { name: "设置" });
  await test.step("设置是弹窗：分类切换、iPad 入口不跟着高亮、Esc 关掉回原页", async () => {
    await nav.getByRole("button", { name: "设置", exact: true }).click();
    await expect(settings).toBeVisible();
    await expect(settings.getByRole("heading", { name: "模型", exact: true })).toBeVisible();
    await expect(nav.getByRole("button", { name: "iPad 未连接" })).not.toHaveAttribute(
      "aria-current",
      "page",
    );
    for (const name of ["使用情况", "外观", "科目与考试", "笔记库", "墨墨背单词", "数据"]) {
      await settings.getByRole("button", { name, exact: true }).click();
      await expect(settings.getByRole("heading", { name, exact: true })).toBeVisible();
      await expectNoPageError(page);
    }
    await settings.getByRole("searchbox", { name: "搜索设置" }).fill("配对");
    await expect(settings.getByRole("button", { name: "iPad", exact: true })).toBeVisible();
    await expect(settings.getByRole("button", { name: "模型", exact: true })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(settings).toHaveCount(0);
    await expect(page).toHaveURL((url) => url.pathname === "/notes");

    await nav.getByRole("button", { name: "iPad 未连接" }).click();
    await expect(settings.getByRole("switch", { name: "允许 iPad 连接" })).toBeVisible();
    await settings.getByRole("button", { name: "模型", exact: true }).click();
  });

  await test.step("新建会话并从左栏重新打开", async () => {
    const slot = settings.getByRole("combobox", { name: "主模型", exact: true });
    const [saved] = await Promise.all([
      page.waitForResponse(
        (res) => res.url().endsWith("/api/models/slots") && res.request().method() === "PUT",
      ),
      slot.selectOption("faux::faux-echo"),
    ]);
    expect(saved.ok()).toBe(true);
    await settings.getByRole("button", { name: "关闭设置" }).click();
    await expect(settings).toHaveCount(0);

    await nav.getByRole("button", { name: /^新会话/ }).click();
    await expect(main.getByRole("heading", { name: "开始一个学习会话" })).toBeVisible();
    await expectNoPageError(page);
    const composer = main.locator(".composer");
    await expect(composer.getByText("这次想学什么", { exact: true })).toHaveCount(0);
    const send = composer
      .locator(".box")
      .getByRole("button", { name: "发送（回车）", exact: true });
    await expect(send).toBeDisabled();
    await expect(send.locator("svg")).toBeVisible();
    await expect(send).toHaveText("");
    await composer.getByRole("textbox", { name: "这次想学什么", exact: true }).fill("界面冒烟会话");
    await expect(send).toHaveClass("ret on");
    await send.click();
    await expect(page).toHaveURL(/\/session\/[^/]+$/);
    // 假模型回显的是模型收到的全文，后面带着程序附的学习安排说明，只认开头。
    const reply = main.getByText(/^（假模型，不联网）收到：「界面冒烟会话/);
    await expect(main.locator(".bub")).toHaveText("界面冒烟会话");
    await expect(reply).toBeVisible();
    await expect(main.getByRole("button", { name: "停止", exact: true })).toHaveCount(0);

    const sessionPath = new URL(page.url()).pathname;
    await nav.getByRole("link", { name: "今日", exact: true }).click();
    await expect(main.getByRole("heading", { name: "今日任务" })).toBeVisible();
    await nav.locator(`a[href="${sessionPath}"]`).click();
    await expect(reply).toBeVisible();
    await expectNoPageError(page);
  });
});

test("会话页收起左栏后，展开按钮不会被标题栏的拖动区盖住", async ({ desktopPage: page }) => {
  test.skip(process.platform !== "darwin", "只有 macOS 的标题栏能拖动窗口");
  const nav = page.getByRole("navigation", { name: "主导航" });
  await nav.getByRole("button", { name: /^新会话/ }).click();
  await nav.getByRole("button", { name: /^收起左栏/ }).click();
  const show = page.getByRole("button", { name: /^展开左栏/ });
  await expect(show).toBeVisible();
  // 模拟点击不经过系统的拖动判断。照 Electron 的做法按文档顺序叠加，看按钮中心最后算不算拖动区。
  const dragged = await show.evaluate((button) => {
    const box = button.getBoundingClientRect();
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    // 新会话页没有标题栏，补一条和会话页同样位置、同样规则的。
    const head = document.createElement("header");
    head.className = "chead";
    head.style.cssText = "position:fixed;top:0;left:0;right:0;height:100px";
    document.querySelector("main")?.append(head);
    let drag = false;
    let seen = false;
    const apply = (region: string, inside: boolean) => {
      if (!inside || region === "none") return;
      drag = region === "drag";
      seen ||= drag;
    };
    const visit = (el: Element) => {
      const r = el.getBoundingClientRect();
      const inside = x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
      apply(getComputedStyle(el).getPropertyValue("-webkit-app-region"), inside && r.width > 0);
      for (const child of el.children) visit(child);
      const after = getComputedStyle(el, "::after");
      if (after.content === "none" || after.position !== "fixed") return;
      const [left, top, width, height] = [after.left, after.top, after.width, after.height].map(
        Number.parseFloat,
      ) as [number, number, number, number];
      apply(
        after.getPropertyValue("-webkit-app-region"),
        x >= left && x <= left + width && y >= top && y <= top + height,
      );
    };
    visit(document.body);
    head.remove();
    return { drag, seen };
  });
  expect(dragged).toEqual({ drag: false, seen: true });
  await show.click();
  await expect(nav).toBeVisible();
});

test("在设置中切换三套主题", async ({ desktopPage: page }) => {
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "设置", exact: true })
    .click();
  const html = page.locator("html");
  const main = page.getByRole("dialog", { name: "设置" });
  await main.getByRole("button", { name: "外观", exact: true }).click();
  await expect(html).toHaveAttribute("data-theme", "yuzutsu");

  for (const [name, theme] of [
    ["夢番地", "yumebanchi"],
    ["スパークル", "sparkle"],
    ["夕星", "yuzutsu"],
  ] as const) {
    await test.step(`切换到「${name}」`, async () => {
      const button = main.getByRole("button", { name, exact: true });
      const [saved] = await Promise.all([
        page.waitForResponse(
          (res) => res.url().endsWith("/api/appearance") && res.request().method() === "PUT",
        ),
        button.click(),
      ]);
      expect(saved.ok()).toBe(true);
      await expect(html).toHaveAttribute("data-theme", theme);
      await expect(button).toHaveAttribute("aria-pressed", "true");
      await expectNoPageError(page);
    });
  }
});

test("快练交卷后显示合成单选题的作答和判分", async ({ desktopPage: page }) => {
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("link", { name: "练习", exact: true })
    .click();
  const main = page.getByRole("main");
  await expect(main.getByText("范围里只有 1 题", { exact: true })).toBeVisible();
  await main.getByRole("button", { name: "开始", exact: true }).click();
  await expect(main.getByText(questionStem, { exact: true })).toBeVisible();
  const choice = main.getByRole("button", { name: /^B\s*两张$/ });
  await choice.click();
  await expect(choice).toHaveAttribute("aria-pressed", "true");
  await main.getByRole("button", { name: "交卷", exact: true }).click();

  const result = main.getByRole("table");
  await expect(result.getByRole("cell", { name: "B", exact: true })).toBeVisible();
  await expect(result.getByRole("button", { name: "✓ 对，点一下纠正" })).toBeVisible();
  await expect(main.getByText(/^2\s*\/\s*2$/)).toBeVisible();
  await expectNoPageError(page);
});
