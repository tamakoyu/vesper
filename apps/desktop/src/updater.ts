/**
 * 应用内更新：左栏「更新」按钮把服务端查到的安装包信息交过来，这里下载、校验、安装、重启。
 * Mac 没有 Apple 签名，用不了 Squirrel 的自动更新：挂载 DMG 取出新的 .app，
 * 写一个小脚本等夕星退出后替换旧的 .app 再打开。Windows 静默运行 NSIS 安装程序，装完由它重新打开夕星。
 * 安装包是夕星自己下载的，不带「来自网络」的标记，不会再被 Gatekeeper / SmartScreen 拦。
 */
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  createWriteStream,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { app, net } from "electron";

const run = promisify(execFile);

export interface UpdateRequest {
  version: string;
  name: string;
  url: string;
  size: number;
  sha256?: string;
}

export type UpdateProgress =
  | { phase: "download"; received: number; total: number }
  | { phase: "install" };

const suffix =
  process.platform === "darwin"
    ? `-mac-${process.arch === "arm64" ? "arm64" : "x64"}.dmg`
    : process.platform === "win32"
      ? "-win-x64.exe"
      : null;

function versionParts(v: string) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(v);
  return m ? m.slice(1, 4).map(Number) : null;
}

function isNewer(next: string, current: string) {
  const a = versionParts(next);
  const b = versionParts(current.replace(/[-+].*$/, ""));
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return (a[i] ?? 0) > (b[i] ?? 0);
  return false;
}

/** 只接受本仓库 Releases 里、这台电脑对应平台的安装包 */
export function checkRequest(req: UpdateRequest, repo: string, current: string): string | null {
  if (!app.isPackaged) return "开发版不能自动更新";
  if (!suffix) return "这个系统不支持自动更新";
  if (!req || typeof req !== "object") return "更新信息无效";
  const { version, name, url, size, sha256 } = req;
  if (typeof version !== "string" || !isNewer(version, current)) return "已经是最新版本";
  if (typeof name !== "string" || !name.endsWith(suffix) || basename(name) !== name)
    return "安装包和这台电脑不匹配";
  const prefix = `https://github.com/${repo.toLowerCase()}/releases/download/`;
  if (typeof url !== "string" || !url.toLowerCase().startsWith(prefix) || !url.endsWith(`/${name}`))
    return "安装包地址不对";
  if (typeof size !== "number" || !(size > 0) || size > 2 ** 31) return "安装包大小不对";
  if (sha256 !== undefined && !/^[0-9a-f]{64}$/.test(String(sha256))) return "校验值无效";
  return null;
}

async function download(req: UpdateRequest, file: string, progress: (p: UpdateProgress) => void) {
  const response = await net.fetch(req.url, { redirect: "follow" });
  if (!response.ok || !response.body) throw new Error(`下载失败（HTTP ${response.status}）`);
  const out = createWriteStream(file);
  const hash = createHash("sha256");
  let received = 0;
  let reported = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > req.size) throw new Error("下载的安装包比预期大，已停止");
      hash.update(value);
      if (!out.write(value)) await new Promise((r) => out.once("drain", r));
      if (received - reported > 256 * 1024 || received === req.size) {
        reported = received;
        progress({ phase: "download", received, total: req.size });
      }
    }
  } finally {
    await new Promise<void>((r, j) => out.end((e?: Error | null) => (e ? j(e) : r())));
  }
  if (received !== req.size) throw new Error("下载不完整，请重试");
  if (req.sha256 && hash.digest("hex") !== req.sha256) throw new Error("安装包校验失败，请重试");
}

/** Mac：当前 .app 的位置，比如 /Applications/夕星.app */
function currentBundle() {
  const bundle = resolve(app.getPath("exe"), "../../..");
  if (!bundle.endsWith(".app")) throw new Error("找不到当前应用的位置");
  return bundle;
}

async function prepareMac(dmg: string, work: string) {
  const bundle = currentBundle();
  try {
    accessSync(dirname(bundle), constants.W_OK);
  } catch {
    throw new Error(`没有权限写入「${dirname(bundle)}」，请从 Releases 手动下载安装`);
  }
  const mount = join(work, "mnt");
  await run("hdiutil", [
    "attach",
    dmg,
    "-nobrowse",
    "-readonly",
    "-noautoopen",
    "-mountpoint",
    mount,
  ]);
  const staged = join(work, "new.app");
  try {
    const found = readdirSync(mount).find((f) => f.endsWith(".app"));
    if (!found) throw new Error("安装包里没有找到应用");
    await run("ditto", [join(mount, found), staged]);
  } finally {
    await run("hdiutil", ["detach", mount, "-force"]).catch(() => {});
  }
  // 等夕星退出后替换：先把旧的挪开，复制失败就挪回去，最后打开新版本
  const script = join(work, "install.sh");
  writeFileSync(
    script,
    `#!/bin/sh
pid="$1"; src="$2"; dst="$3"; work="$4"
i=0
while kill -0 "$pid" 2>/dev/null && [ $i -lt 300 ]; do sleep 0.2; i=$((i+1)); done
rm -rf "$dst.old"
if mv "$dst" "$dst.old"; then
  if ditto "$src" "$dst"; then rm -rf "$dst.old"; else rm -rf "$dst"; mv "$dst.old" "$dst"; fi
fi
xattr -dr com.apple.quarantine "$dst" 2>/dev/null
open "$dst"
rm -rf "$work"
`,
    { mode: 0o755 },
  );
  return () =>
    spawn("/bin/sh", [script, String(process.pid), staged, bundle, work], {
      detached: true,
      stdio: "ignore",
    }).unref();
}

function prepareWindows(exe: string) {
  // /S 静默安装到原来的位置；--updated 跳过首次安装的页面；--force-run 装完重新打开夕星
  return () =>
    spawn(exe, ["/S", "--updated", "--force-run"], { detached: true, stdio: "ignore" }).unref();
}

let busy = false;

/** 下载并安装；成功时退出夕星（由安装脚本或安装程序重新打开），失败抛出原因 */
export async function installUpdate(
  req: UpdateRequest,
  opts: { repo: string; progress: (p: UpdateProgress) => void; quit: () => void },
) {
  const problem = checkRequest(req, opts.repo, app.getVersion());
  if (problem) throw new Error(problem);
  if (busy) throw new Error("正在更新");
  busy = true;
  const work = mkdtempSync(join(tmpdir(), "vesper-update-"));
  try {
    const file = join(work, req.name);
    await download(req, file, opts.progress);
    opts.progress({ phase: "install" });
    const launch =
      process.platform === "darwin" ? await prepareMac(file, work) : prepareWindows(file);
    launch();
    opts.quit();
  } catch (error) {
    busy = false;
    rmSync(work, { recursive: true, force: true });
    throw error;
  }
}
