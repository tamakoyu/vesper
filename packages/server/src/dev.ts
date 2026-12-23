/**
 * 开发用：不开 Electron，单独把本地服务跑起来，前端用 Vite 开发服务器连过来。
 *   pnpm dev   （根目录，会同时启动这个和 Vite）
 * 数据放在仓库的 data/dev/（已在 .gitignore 里）。
 * 密钥在这里是明文 JSON —— 只用于开发，正式应用里由 Electron 主进程用系统钥匙串加密。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SecretStore } from "@vesper/models";
import { startServer } from "./start.ts";

class DevFileSecretStore implements SecretStore {
  readonly plaintext = true;
  async keys() {
    return Object.keys(this.read());
  }
  constructor(private readonly path: string) {}
  private read(): Record<string, string> {
    return existsSync(this.path) ? JSON.parse(readFileSync(this.path, "utf8")) : {};
  }
  private write(v: Record<string, string>) {
    writeFileSync(this.path, JSON.stringify(v, null, 2), { mode: 0o600 });
  }
  async get(key: string) {
    return this.read()[key];
  }
  async set(key: string, value: string) {
    this.write({ ...this.read(), [key]: value });
  }
  async delete(key: string) {
    const v = this.read();
    delete v[key];
    this.write(v);
  }
}

const repo = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const dataDir = process.env.VESPER_DATA_DIR ?? join(repo, "data/dev");
const { version } = JSON.parse(readFileSync(join(repo, "apps/desktop/package.json"), "utf8")) as {
  version: string;
};
mkdirSync(dataDir, { recursive: true });

const server = await startServer({
  dataDir,
  port: Number(process.env.VESPER_PORT ?? 4321),
  token: process.env.VESPER_TOKEN ?? "dev",
  secrets: new DevFileSecretStore(join(dataDir, "dev-secrets.json")),
  dev: true,
  release: { current: process.env.VESPER_DEV_VERSION ?? version },
  logger: false,
  openExternal: (url) => console.log(`\n请在浏览器里打开：${url}\n`),
});
console.log(`夕星本地服务：http://127.0.0.1:${server.port}  数据：${dataDir}`);
if (server.applied.length) console.log(`执行了迁移：${server.applied.join(", ")}`);
