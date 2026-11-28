/** 设备判断（不依赖别的模块，测试里能直接引） */

/** 这台设备上给不给可编辑的手写板（iPad 上的 Safari / 主屏幕应用） */
export function penDevice(
  nav: Pick<Navigator, "userAgent" | "maxTouchPoints"> = navigator,
  desktopApp = !!(globalThis as { vesper?: unknown }).vesper,
): boolean {
  if (desktopApp) return false;
  const ua = nav.userAgent;
  // iPadOS 的 Safari 默认报成 Macintosh，只能靠触点数分辨
  return /iPad/.test(ua) || (/Macintosh/.test(ua) && nav.maxTouchPoints > 1);
}

export const inkInput = typeof navigator !== "undefined" && penDevice();
