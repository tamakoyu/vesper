/**
 * 密钥存储：值用 Electron safeStorage 加密（macOS 是钥匙串里的一把密钥，Windows 是 DPAPI），
 * 密文写在数据目录的 secrets.json。没有可用的系统加密时拒绝保存，不退回明文。
 * 用异步接口（同步接口已被 Electron 标为弃用）；旧的同步密文异步接口也能解开。
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { safeStorage } from "electron";

export class SafeSecretFile {
  /** 读改写排队执行，免得两次写入互相覆盖 */
  private queue: Promise<unknown> = Promise.resolve();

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

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  get(key: string): Promise<string | undefined> {
    return this.serial(async () => {
      const enc = this.read()[key];
      if (!enc) return undefined;
      let decrypted: { result: string; shouldReEncrypt: boolean };
      try {
        decrypted = await safeStorage.decryptStringAsync(Buffer.from(enc, "base64"));
      } catch (err) {
        // 常见原因：夕星重新打包后签名变了，钥匙串里的「夕星 Safe Storage」还只认旧版本
        throw new Error(
          `系统钥匙串没有允许夕星读取保存的登录（${(err as Error).message}）。重新打开夕星，在钥匙串弹窗里输入开机密码并点「始终允许」`,
          { cause: err },
        );
      }
      const { result, shouldReEncrypt } = decrypted;
      // 系统换了密钥时按新密钥重新加密存一遍
      if (shouldReEncrypt) {
        const data = this.read();
        data[key] = (await safeStorage.encryptStringAsync(result)).toString("base64");
        this.write(data);
      }
      return result;
    });
  }

  set(key: string, value: string): Promise<void> {
    return this.serial(async () => {
      if (!(await safeStorage.isAsyncEncryptionAvailable()))
        throw new Error("系统钥匙串不可用，不能保存密钥");
      const enc = (await safeStorage.encryptStringAsync(value)).toString("base64");
      const data = this.read();
      data[key] = enc;
      this.write(data);
    });
  }

  delete(key: string): Promise<void> {
    return this.serial(async () => {
      const data = this.read();
      if (!(key in data)) return;
      delete data[key];
      this.write(data);
    });
  }
}
