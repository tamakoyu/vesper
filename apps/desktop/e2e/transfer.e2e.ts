import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { test } from "./desktop.ts";

const folder = mkdtempSync(join(tmpdir(), "vesper-export-"));
test.afterAll(() => rmSync(folder, { recursive: true, force: true, maxRetries: 3 }));
test.use({ seedPlan: "合成周计划", pickFolder: folder });

test("带笔记库导出到选好的文件夹", async ({ desktopPage: page }, testInfo) => {
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "设置" });
  await settings.getByRole("button", { name: "数据", exact: true }).click();
  const row = settings.locator(".data-list > *").filter({ hasText: "迁移到新设备" });
  await row.getByRole("button", { name: "导出", exact: true }).first().click();
  await expect(row.getByRole("checkbox", { name: "笔记库" })).toBeChecked();
  await row.getByRole("button", { name: "选文件夹…" }).click();
  await expect(row.getByText(folder)).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("export.png") });
  await row.locator("button[type=submit]").click();
  await expect(row.getByText(/^已导出到 .*夕星迁移-.*\.vesper$/)).toBeVisible();
  await expect(row.getByRole("alert")).toHaveCount(0);

  const names = readdirSync(folder);
  expect(names).toHaveLength(1);
  // 文件名在 ZIP 目录里不压缩，直接找得到。
  const zip = readFileSync(join(folder, names[0] ?? ""));
  expect(zip.includes("notes/计划/2030-12/2030-12-第3周-周计划.md")).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("done.png") });
});
