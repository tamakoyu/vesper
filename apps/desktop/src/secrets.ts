/**
 * 密钥存储：值用 Electron safeStorage 加密（macOS 是钥匙串里的一把密钥，Windows 是 DPAPI），
 * 密文写在数据目录的 secrets.json。没有可用的系统加密时拒绝保存，不退回明文。
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { safeStorage } from "electron";

export class SafeSecretFile {
  constructor(private readonly path: string) {}

  private read(): Record<string, string> {
    if (!existsSync(this.path)) return {};
    try {
      return JSON.parse(readFileSync(this.path, "utf8"));
    } catch {
      return {};
    }
  }

  private write(data: Record<string, string>) {
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    renameSync(tmp, this.path);
  }

  get(key: string): string | undefined {
    const enc = this.read()[key];
    if (!enc) return undefined;
    return safeStorage.decryptString(Buffer.from(enc, "base64"));
  }

  set(key: string, value: string) {
    if (!safeStorage.isEncryptionAvailable()) throw new Error("系统钥匙串不可用，不能保存密钥");
    const data = this.read();
    data[key] = safeStorage.encryptString(value).toString("base64");
    this.write(data);
  }

  delete(key: string) {
    const data = this.read();
    if (!(key in data)) return;
    delete data[key];
    this.write(data);
  }
}
