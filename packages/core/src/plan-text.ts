/** 计划页月视图和系统小组件的格子都很窄：去掉章节号、书名号、括号里的补充，只留这天真正学什么 */
export function briefTask(text: string) {
  const brief = text
    .replace(/\*\*/g, "")
    .replace(/（[^（）]*(?:视频|，|、|分钟)[^（）]*）/g, "")
    .replace(/^《[^》]*》\s*/, "")
    .replace(/^数据结构\s+/, "")
    .replace(
      /^第\s*[\d一二三四五六七八九十]+\s*章(?:\s*[-—]\s*第[\d一二三四五六七八九十]+节)?\s*(?=[^\s（(：:，,复习错题])/,
      "",
    )
    .replace(/^(?:每日|每天)\s*/, "")
    .replace(/^周日小测[：:].*$/, "周日小测")
    .trim();
  return brief || text;
}
