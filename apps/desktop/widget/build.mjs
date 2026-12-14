/**
 * 编译系统小组件（WidgetKit 扩展），只在 Mac 上做。命令行工具就够，不需要完整 Xcode。
 * 用法：node widget/build.mjs <arm64|x64> <输出目录> [--id 应用 id] [--version 版本号] [--sign 签名身份]
 * 产物：VesperWidget.appex（放进 Contents/PlugIns）和 vesper-widget-reload（放进 Contents/MacOS）。
 *
 * extract.actionsdata 是「勾选」用到的 AppIntents 元数据。Xcode 会自动生成，命令行工具没有那个程序，
 * 所以写死在这里；改了 ToggleTaskIntent 的名字或参数，要同步改它（build.test.ts 会核对）。
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const MIN_OS = "14.0";

export function buildWidget({ arch, out, appId, version, identity = "-" }) {
  const target = `${arch === "x64" ? "x86_64" : "arm64"}-apple-macosx${MIN_OS}`;
  const run = (cmd, args) => execFileSync(cmd, args, { stdio: ["ignore", "inherit", "inherit"] });
  const appex = join(out, "VesperWidget.appex");
  rmSync(appex, { recursive: true, force: true });
  const contents = join(appex, "Contents");
  const meta = join(contents, "Resources", "Metadata.appintents");
  mkdirSync(join(contents, "MacOS"), { recursive: true });
  mkdirSync(meta, { recursive: true });
  run("xcrun", [
    "swiftc",
    "-parse-as-library",
    "-application-extension",
    "-O",
    "-module-name",
    "VesperWidget",
    "-target",
    target,
    "-Xlinker",
    "-e",
    "-Xlinker",
    "_NSExtensionMain",
    join(here, "VesperWidget.swift"),
    "-o",
    join(contents, "MacOS", "VesperWidget"),
  ]);
  const plist = {
    CFBundleDevelopmentRegion: "zh_CN",
    CFBundleDisplayName: "夕星",
    CFBundleExecutable: "VesperWidget",
    CFBundleIdentifier: `${appId}.widget`,
    CFBundleInfoDictionaryVersion: "6.0",
    CFBundleName: "VesperWidget",
    CFBundlePackageType: "XPC!",
    CFBundleShortVersionString: version,
    CFBundleSupportedPlatforms: ["MacOSX"],
    CFBundleVersion: version,
    LSMinimumSystemVersion: MIN_OS,
    NSExtension: { NSExtensionPointIdentifier: "com.apple.widgetkit-extension" },
  };
  const plistFile = join(contents, "Info.plist");
  writeFileSync(plistFile, JSON.stringify(plist));
  run("plutil", ["-convert", "xml1", plistFile]);
  copyFileSync(join(here, "extract.actionsdata"), join(meta, "extract.actionsdata"));
  writeFileSync(
    join(meta, "version.json"),
    JSON.stringify({ toolsVersion: "16E6052g", version: "3.0" }),
  );
  const reload = join(out, "vesper-widget-reload");
  run("xcrun", ["swiftc", "-O", "-target", target, join(here, "reload.swift"), "-o", reload]);
  // 扩展必须带自己的沙箱权限签名；外层应用签名时不能再动它（见 scripts/after-sign.mjs）
  const entitlements = join(here, "widget.entitlements");
  run("codesign", ["--force", "--sign", identity, "--entitlements", entitlements, appex]);
  run("codesign", ["--force", "--sign", identity, reload]);
  return { appex, reload };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [arch = process.arch, out = join(here, "out"), ...rest] = process.argv.slice(2);
  const opt = (name, fallback) => {
    const i = rest.indexOf(`--${name}`);
    return i >= 0 ? rest[i + 1] : fallback;
  };
  mkdirSync(out, { recursive: true });
  console.log(
    buildWidget({
      arch,
      out,
      appId: opt("id", "io.github.tamakoyu.vesper"),
      version: opt("version", "0.0.0"),
      identity: opt("sign", "-"),
    }),
  );
}
