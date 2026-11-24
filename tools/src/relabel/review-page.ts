/** 复核页的 HTML（静态文件，令牌由页面从地址的 # 后读取）。 */
import { readFileSync } from "node:fs";

export const reviewHtml = (_token: string) =>
  readFileSync(new URL("./review-page.html", import.meta.url), "utf8");
