/**
 * 密钥存储：值用 Electron safeStorage 加密（macOS 是钥匙串里的一把密钥，Windows 是 DPAPI），
 * 密文写在数据目录的 secrets.json。没有可用的系统加密时拒绝保存，不退回明文。
 * 用异步接口（同步接口已被 Electron 标为弃用）；旧的同步密文异步接口也能解开。
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { safeStorage } from "electron";

const recovery = "退出夕星后备份并移走数据目录里的 secrets.json，再重新登录。";

export class SafeSecretFile {
  /** 读改写排队执行，免得两次写入互相覆盖 */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly path: string) {}

  private read(): Record<string, string> {
    try {
      const data = JSON.parse(readFileSync(this.path, "utf8"));
      if (
        !data ||
        typeof data !== "object" ||
        Array.isArray(data) ||
        Object.values(data).some((value) => typeof value !== "string" || !value)
      )
        throw new Error("密钥文件格式无效");
      return data;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw new Error(`无法读取密钥文件。请检查文件权限。若文件已损坏，可${recovery}`, {
        cause: err,
      });
    }
  }

  private write(data: Record<string, string>) {
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600, flush: true });
    renameSync(tmp, this.path);
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  private async encrypt(value: string): Promise<string> {
    try {
      if (!(await safeStorage.isAsyncEncryptionAvailable())) throw new Error("系统加密不可用");
      const encrypted = await safeStorage.encryptStringAsync(value);
      if (!encrypted.length) throw new Error("系统加密返回了空数据");
      return encrypted.toString("base64");
    } catch (err) {
      const storage = process.platform === "win32" ? "Windows 系统加密（DPAPI）" : "系统密钥存储";
      throw new Error(`${storage}暂时无法保存密钥，请重新打开夕星后重试。`, { cause: err });
    }
  }

  keys() {
    return this.serial(async () => Object.keys(this.read()));
  }

  get(key: string): Promise<string | undefined> {
    return this.serial(async () => {
      const data = this.read();
      const encoded = Object.hasOwn(data, key) ? data[key] : undefined;
      if (encoded === undefined) return undefined;
      let decrypted: Awaited<ReturnType<typeof safeStorage.decryptStringAsync>>;
      try {
        const ciphertext = Buffer.from(encoded, "base64");
        if (!ciphertext.length) throw new Error("密文无效");
        decrypted = await safeStorage.decryptStringAsync(ciphertext);
      } catch (err) {
        // Electron 45 用拒绝 Promise 表示暂时不可用。
        if (err instanceof Error && err.message.includes("temporarily unavailable"))
          throw new Error("系统密钥存储暂时无法读取密钥，请稍后重试。", { cause: err });
        const help =
          process.platform === "win32"
            ? `Windows 系统加密（DPAPI）无法读取保存的密钥。请在保存密钥的原电脑和 Windows 账户中重试。若要在当前账户重新登录，可${recovery}`
            : process.platform === "darwin"
              ? "系统钥匙串没有允许夕星读取保存的登录。重新打开夕星，在钥匙串弹窗里输入开机密码并点「始终允许」。"
              : "系统密钥存储无法读取保存的登录。请解锁系统密钥存储后重试。";
        throw new Error(help, { cause: err });
      }
      const { result, shouldReEncrypt } = decrypted;
      // 系统换了密钥时按新密钥重新加密存一遍
      if (shouldReEncrypt) {
        try {
          data[key] = await this.encrypt(result);
          this.write(data);
        } catch {
          // 密钥已成功解出。保留原密文，下次读到时再尝试轮换。
        }
      }
      return result;
    });
  }

  set(key: string, value: string): Promise<void> {
    return this.serial(async () => {
      const data = this.read();
      data[key] = await this.encrypt(value);
      this.write(data);
    });
  }

  delete(key: string): Promise<void> {
    return this.serial(async () => {
      const data = this.read();
      if (!Object.hasOwn(data, key)) return;
      delete data[key];
      this.write(data);
    });
  }
}
