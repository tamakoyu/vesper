/** electron-builder 打好目录、签名之前：编译系统小组件，放进 夕星.app。 */
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildWidget } from "../widget/build.mjs";

/** electron-builder 的 Arch 枚举 */
const ARCH = { 1: "x64", 3: "arm64" };

export default async function afterPack(context) {
  if (context.electronPlatformName !== "darwin") return;
  const { appInfo } = context.packager;
  const contents = join(context.appOutDir, `${appInfo.productFilename}.app`, "Contents");
  const out = mkdtempSync(join(tmpdir(), "vesper-widget-"));
  try {
    const { appex, reload } = buildWidget({
      arch: ARCH[context.arch],
      out,
      appId: appInfo.id,
      version: appInfo.version,
    });
    mkdirSync(join(contents, "PlugIns"), { recursive: true });
    cpSync(appex, join(contents, "PlugIns", "VesperWidget.appex"), { recursive: true });
    cpSync(reload, join(contents, "MacOS", "vesper-widget-reload"));
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}
