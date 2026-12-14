import { expect } from "@playwright/test";
import { test } from "./desktop.ts";

test.use({
  seedPlan: `# 2030-12 第 3 周（12/16–12/22）｜合成主题

## 📋 本周任务

### 数学
- [ ] 12/16 合成行列式
- [ ] 12/17 合成矩阵

### 408
- [ ] 12/16 合成线性表

### 英语
- [ ] 每日 150 词

## 📅 每日安排

| 日期 | 数学 | 408 | 英语 |
| :--- | :--- | :--- | :--- |
| 周一 12/16 | 合成行列式 | 合成线性表 | 150 词 |
| 周二 12/17 | 合成矩阵 | — | 150 词 |
`,
});

test("计划页：拖动改期、撤销、就地编辑、连续添加，月视图能点进那一周", async ({
  desktopPage: page,
}) => {
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("link", { name: "计划", exact: true })
    .click();
  const main = page.getByRole("main");
  await expect(main.getByText("这一周还没有计划")).toBeVisible();
  await page.evaluate(() => {
    history.pushState(null, "", "/plan?view=week&date=2030-12-16");
    dispatchEvent(new PopStateEvent("popstate"));
  });
  const row = (date: string) => main.locator(`tr[data-date="${date}"]`);
  const task = (date: string, text: string) =>
    row(date).getByRole("button", { name: text, exact: true });
  await expect(task("2030-12-16", "合成行列式")).toBeVisible();

  await task("2030-12-16", "合成行列式").dragTo(
    row("2030-12-18").locator('td[data-subject="数学"]'),
  );
  await expect(task("2030-12-18", "合成行列式")).toBeVisible();
  await expect(task("2030-12-16", "合成行列式")).toHaveCount(0);
  await page.getByRole("button", { name: "撤销" }).first().click();
  await expect(task("2030-12-16", "合成行列式")).toBeVisible();

  await task("2030-12-17", "合成矩阵").click();
  const box = main.getByRole("textbox", { name: "任务文字" });
  await box.fill("合成矩阵的秩");
  await box.press("Enter");
  await expect(task("2030-12-17", "合成矩阵的秩")).toBeVisible();

  await row("2030-12-19").hover();
  await main.getByRole("button", { name: "添加12/19 数学任务" }).click();
  for (const text of ["合成新任务一", "合成新任务二"]) {
    await box.fill(text);
    await box.press("Enter");
    await expect(task("2030-12-19", text)).toBeVisible();
  }
  await box.press("Escape");
  await expect(box).toHaveCount(0);

  await main.getByRole("button", { name: "月", exact: true }).click();
  await main.getByRole("button", { name: /^19/ }).click();
  await expect(task("2030-12-19", "合成新任务二")).toBeVisible();
});
