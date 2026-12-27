import { expect, type Page } from "@playwright/test";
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

async function openPlan(page: Page) {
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
  const row = (date: string) => main.locator(`section[data-date="${date}"]`);
  const task = (date: string, text: string) =>
    row(date).getByRole("button", { name: text, exact: true });
  await expect(task("2030-12-16", "合成行列式")).toBeVisible();

  return { main, row, task, box: main.getByRole("textbox", { name: "任务文字" }) };
}

test("计划页：拖动改期、撤销、就地编辑、连续添加，月视图能点进那一周", async ({
  desktopPage: page,
}) => {
  const { main, row, task, box } = await openPlan(page);
  const writes: unknown[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/api/plan/edit")) writes.push(request.postDataJSON());
  });
  await task("2030-12-16", "合成行列式").dragTo(row("2030-12-16").locator("time"));
  await task("2030-12-16", "合成行列式").dragTo(row("2030-12-18").locator("time"));
  await expect(task("2030-12-18", "合成行列式")).toBeVisible();
  await expect(task("2030-12-16", "合成行列式")).toHaveCount(0);
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({ edits: [{ op: "update", date: "2030-12-18" }] });
  await expect(row("2030-12-18").getByText("数学")).toBeVisible();
  await page.getByRole("button", { name: "撤销" }).first().click();
  await expect(task("2030-12-16", "合成行列式")).toBeVisible();

  await task("2030-12-17", "合成矩阵").click();
  await box.fill("合成矩阵的秩");
  await box.press("Enter");
  await expect(task("2030-12-17", "合成矩阵的秩")).toBeVisible();

  await row("2030-12-19").hover();
  const add = main.getByRole("button", { name: "添加12/19任务" });
  await expect(add).toHaveCSS("opacity", "1");
  await add.click();
  for (const text of ["合成新任务一", "合成新任务二"]) {
    await box.fill(text);
    await box.press("Enter");
    await expect(task("2030-12-19", text)).toBeVisible();
    await expect(box).toHaveValue("");
    await expect(box).toBeFocused();
  }
  await box.press("Escape");
  await expect(box).toHaveCount(0);
  await expect(add).toBeFocused();

  await main.getByRole("button", { name: "月", exact: true }).click();
  await main.getByRole("button", { name: /^19/ }).click();
  await expect(row("2030-12-19")).toBeFocused();
  await expect(row("2030-12-19")).toBeInViewport();
  await expect(task("2030-12-19", "合成新任务二")).toBeVisible();
});

test("计划页：键盘定位、逐日勾选、取消和下拉改期，复盘失焦保存", async ({ desktopPage: page }) => {
  const { main, row, task, box } = await openPlan(page);
  const wednesday = row("2030-12-18");
  const jump = main.getByRole("button", { name: /12\/18 周三，完成 0 项，共 1 项/ });
  await jump.press("Enter");
  await expect(wednesday).toBeFocused();
  await expect(wednesday.getByRole("button", { name: "添加12/18任务" })).toHaveCSS("opacity", "1");
  await page.keyboard.press("Tab");
  const tick = wednesday.getByRole("checkbox");
  await expect(tick).toBeFocused();
  await tick.press("Space");
  await expect(tick).toBeChecked();
  await expect(row("2030-12-19").getByRole("checkbox")).not.toBeChecked();
  await expect(main.getByRole("button", { name: /12\/18 周三，完成 1 项，共 1 项/ })).toBeVisible();

  const matrix = task("2030-12-17", "合成矩阵");
  await matrix.press("Enter");
  await box.fill("不要保存");
  await box.press("Escape");
  await expect(matrix).toBeVisible();
  await expect(row("2030-12-17").getByRole("button", { name: "添加12/17任务" })).toBeFocused();
  await matrix.press("Enter");
  await main.getByLabel("任务日期").selectOption("2030-12-19");
  await main.getByLabel("任务科目").selectOption("政治");
  await box.press("Enter");
  await expect(task("2030-12-19", "合成矩阵")).toBeVisible();
  await expect(row("2030-12-19").getByText("政治")).toBeVisible();
  await expect(matrix).toHaveCount(0);

  const reflection = main.getByRole("textbox", { name: "完成了什么" });
  await reflection.fill("第一行\n第二行");
  await reflection.press("Tab");
  await expect(page.getByText("已保存复盘")).toBeVisible();
  await main.getByRole("button", { name: "月", exact: true }).click();
  await main.getByRole("button", { name: /^18/ }).click();
  await expect(reflection).toHaveValue("第一行\n第二行");
  await expect(tick).toBeChecked();
});

test("计划页：页面还没刷新时连着改几处，都存上且不报冲突", async ({ desktopPage: page }) => {
  const { main, row, task, box } = await openPlan(page);
  // 拖慢重新读取，后几处修改拿到的一定是旧版本号。
  await page.evaluate(() => {
    const original = window.fetch;
    window.fetch = async (input, init) => {
      if (/^\/api\/(plan|today)(\?|$)/.test(String(input)))
        await new Promise((resolve) => setTimeout(resolve, 1200));
      return original(input, init);
    };
  });
  const answers: number[] = [];
  page.on("response", (response) => {
    if (response.url().endsWith("/api/plan/edit")) answers.push(response.status());
  });
  await row("2030-12-16").getByRole("checkbox", { name: "完成 合成行列式" }).click();
  await row("2030-12-16").getByRole("checkbox", { name: "完成 合成线性表" }).click();
  await task("2030-12-17", "合成矩阵").click();
  await box.fill("合成矩阵的秩");
  await box.press("Enter");
  const reflection = main.getByRole("textbox", { name: "完成了什么" });
  await reflection.fill("连着写的复盘");
  await reflection.press("Tab");
  await expect.poll(() => answers).toEqual([200, 200, 200, 200]);
  await expect(task("2030-12-17", "合成矩阵的秩")).toBeVisible();
  await expect(box).toHaveCount(0);
  await expect(row("2030-12-16").getByRole("checkbox", { name: "完成 合成行列式" })).toBeChecked();
  await expect(row("2030-12-16").getByRole("checkbox", { name: "完成 合成线性表" })).toBeChecked();
  await expect(reflection).toHaveValue("连着写的复盘");
  expect(answers).toHaveLength(4);
});

test("计划页：外部改期冲突后重新读，原稿保留且不在失焦时重写", async ({ desktopPage: page }) => {
  const { main, task, box } = await openPlan(page);
  await task("2030-12-17", "合成矩阵").click();
  await box.fill("尚未保存的原稿");
  // 让另一个写入先落在临时周计划上，当前编辑收到冲突响应。随后照常请求真实的周计划。
  await page.evaluate(() => {
    const original = window.fetch;
    window.fetch = async (input, init) => {
      if (input !== "/api/plan/edit") return original(input, init);
      window.fetch = original;
      const body = JSON.parse(String(init?.body));
      body.edits[0].text = "外部改写";
      body.edits[0].date = "2030-12-20";
      const external = await original(input, { ...init, body: JSON.stringify(body) });
      if (!external.ok) throw new Error("模拟外部修改失败");
      return Response.json({ error: "周计划文件改过了，请刷新后再试" }, { status: 409 });
    };
  });
  await box.press("Enter");
  await expect(page.getByText("周计划文件改过了，请刷新后再试")).toBeVisible();
  await expect(task("2030-12-20", "外部改写")).toBeVisible();
  await expect(box).toBeFocused();
  await expect(box).toHaveValue("尚未保存的原稿");
  const edits: string[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/api/plan/edit")) edits.push(request.url());
  });
  await main.getByRole("textbox", { name: "卡在哪里" }).focus();
  await expect(box).toHaveValue("尚未保存的原稿");
  await box.press("Escape");
  await expect(box).toHaveCount(0);
  await main.getByRole("button", { name: "月", exact: true }).click();
  await expect(main.getByText("外部改写")).toBeVisible();
  await expect(main.getByText("尚未保存的原稿")).toHaveCount(0);
  expect(edits).toHaveLength(0);
});

test("计划页：三套主题在 720px 和平板宽度都没有横向滚动或格线", async ({ desktopPage: page }) => {
  const { main, row } = await openPlan(page);
  for (const width of [720, 1024]) {
    await page.setViewportSize({ width, height: 768 });
    for (const theme of ["yuzutsu", "yumebanchi", "sparkle"]) {
      await page.evaluate((name) => {
        document.documentElement.dataset.theme = name;
      }, theme);
      const plan = main.locator(".plan-page");
      const check = async () => {
        expect(await plan.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      };
      await expect(row("2030-12-16")).toHaveCSS("border-bottom-width", "0px");
      if (width === 720) await expect(row("2030-12-16").locator("time")).toHaveCSS("width", "44px");
      await check();
      await main.getByRole("button", { name: "月", exact: true }).click();
      await expect(main.getByRole("button", { name: /^19/ })).toHaveCSS("border-top-width", "0px");
      await check();
      await main.getByRole("button", { name: "周", exact: true }).click();
    }
  }
});
