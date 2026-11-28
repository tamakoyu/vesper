import { expect } from "@playwright/test";
import { exportPack } from "../../../packages/agent/src/study/pack.ts";
import { migrate, openDatabase } from "../../../packages/db/src/client.ts";
import { questionStem, test } from "./desktop.ts";

test.use({ freshStart: true });

function samplePack() {
  const db = openDatabase(":memory:");
  try {
    migrate(db.sqlite);
    db.sqlite
      .prepare(`
      INSERT INTO questions (id, subject, source, type, stem, book, number)
      VALUES ('e3-sample', '数学', '习题', '单选', ?, '合成练习册', '1')
    `)
      .run(questionStem);
    return exportPack(db.sqlite, undefined, {
      subjects: ["数学"],
      labels: false,
      adapted: false,
    }).data;
  } finally {
    db.close();
  }
}

test("全新数据目录走完向导，保存设置、导入数据并进入今日", async ({ desktopPage: page }) => {
  await page.setViewportSize({ width: 720, height: 700 });
  const main = page.getByRole("main");
  const next = page.getByRole("button", { name: "下一步", exact: true });
  const skip = page.getByRole("button", { name: "跳过", exact: true });
  const noOverflow = async () => {
    expect(
      await page.evaluate(() => {
        const body = document.querySelector(".wiz-body");
        return (
          document.documentElement.scrollWidth <= innerWidth &&
          !!body &&
          body.scrollWidth <= body.clientWidth
        );
      }),
    ).toBe(true);
  };

  await expect(page).toHaveURL(/\/onboarding$/);
  await expect(page.getByRole("navigation", { name: "主导航" })).toHaveCount(0);
  await expect(main.getByRole("heading", { name: "考哪几门" })).toBeFocused();
  for (const name of ["数学二", "数学三", "英语二"])
    await expect(main.getByRole("button", { name, exact: true })).toBeDisabled();
  await main.getByRole("button", { name: "不用", exact: true }).focus();
  await page.keyboard.press("Space");
  await expect(main.getByRole("button", { name: "不用", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await noOverflow();
  await next.click();

  await expect(main.getByRole("heading", { name: "连上一个模型" })).toBeVisible();
  await expect(next).toBeDisabled();
  await skip.click();
  await page.getByRole("button", { name: "科目（已完成）", exact: true }).click();
  await expect(main.getByRole("button", { name: "不用", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await page.getByRole("button", { name: "笔记库", exact: true }).click();
  await main.getByRole("button", { name: /用已有的 Obsidian 仓库/ }).click();
  await expect(main.getByRole("button", { name: /已有笔记$/ })).toBeVisible();
  await expect(main.getByRole("button", { name: "选择文件夹…", exact: true })).toBeVisible();
  await main.getByRole("button", { name: /新建一个/ }).click();
  await next.click();

  await expect(main.getByRole("heading", { name: "导入题库包" })).toBeVisible();
  const chooser = page.waitForEvent("filechooser");
  await main.getByRole("button", { name: "选择题库包…", exact: true }).click();
  await (await chooser).setFiles({
    name: "合成题库.vpack",
    mimeType: "application/zip",
    buffer: samplePack(),
  });
  await main.getByRole("button", { name: "导入 1 题", exact: true }).click();
  await expect(main.getByText("✓ 导入完成 · 新增 1 题", { exact: true })).toBeVisible();
  await noOverflow();
  await next.click();

  await main.getByLabel("考试日期").fill("2028-12-23");
  await next.click();
  await expect(main.getByRole("heading", { name: "还有这些可以接上" })).toBeVisible();
  await main.getByRole("button", { name: "导入", exact: true }).click();
  await expect(main.getByText(/^✓ 已导入 .*条作答、.*道错题、.*个会话$/)).toBeVisible();
  await page.getByRole("button", { name: "完成", exact: true }).click();

  await expect(main.getByRole("heading", { name: "准备好了" })).toBeVisible();
  await expect(main.locator(".recap li")).toHaveCount(6);
  await expect(main.getByText("设置 → 模型", { exact: true })).toBeVisible();
  await expect(main.getByText("2028-12-23", { exact: true })).toBeVisible();
  await noOverflow();
  await page.getByRole("button", { name: "开始", exact: true }).click();

  await expect(page).toHaveURL((url) => url.pathname === "/");
  await expect(main.getByRole("heading", { name: "今日任务" })).toBeVisible();
  await page.reload();
  await expect(main.getByRole("heading", { name: "今日任务" })).toBeVisible();
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "设置" });
  await settings.getByRole("button", { name: "科目与考试", exact: true }).click();
  await expect(settings.getByLabel("考试日期")).toHaveValue("2028-12-23");
  await settings.getByRole("button", { name: "数据", exact: true }).click();
  await settings.getByRole("link", { name: "重新运行首次启动向导", exact: true }).click();
  await expect(main.getByRole("heading", { name: "考哪几门" })).toBeVisible();
});

test("全跳过也能进入今日，刷新后继续打开今日", async ({ desktopPage: page }) => {
  const skip = page.getByRole("button", { name: "跳过", exact: true });
  const main = page.getByRole("main");
  for (const name of [
    "考哪几门",
    "连上一个模型",
    "笔记放在哪里",
    "导入题库包",
    "哪天考试",
    "还有这些可以接上",
  ]) {
    await expect(main.getByRole("heading", { name })).toBeVisible();
    await skip.click();
  }
  await expect(main.getByRole("heading", { name: "准备好了" })).toBeVisible();
  await expect(main.getByText(/^设置 → /)).toHaveCount(6);
  await page.getByRole("button", { name: "开始", exact: true }).click();
  await expect(main.getByRole("heading", { name: "今日任务" })).toBeVisible();
  await page.reload();
  await expect(main.getByRole("heading", { name: "今日任务" })).toBeVisible();
});
