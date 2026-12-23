/**
 * 密钥存储（ChatGPT 令牌、API Key、墨墨 token）。
 * 桌面版里由 Electron 主进程用系统钥匙串（safeStorage）加密后保存；测试用内存版。
 */
export interface SecretStore {
  keys?(): Promise<string[]>;
  readonly plaintext?: boolean;
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export class MemorySecretStore implements SecretStore {
  private readonly map = new Map<string, string>();
  async keys() {
    return [...this.map.keys()];
  }
  async get(key: string) {
    return this.map.get(key);
  }
  async set(key: string, value: string) {
    this.map.set(key, value);
  }
  async delete(key: string) {
    this.map.delete(key);
  }
}
