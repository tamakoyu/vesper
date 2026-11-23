import type { Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";
import type { SecretStore } from "./secrets.ts";

const INDEX_KEY = "credentials.index";
const keyOf = (providerId: string) => `credential.${providerId}`;

/**
 * 把 pi-ai 的凭据（API Key、OAuth 令牌）存进 SecretStore。
 * 另存一份只有「哪个提供商、什么类型」的索引，列出状态时不用解密每条凭据。
 * 同一个提供商的写操作排队执行，避免两个请求同时刷新令牌。
 */
export class SecretCredentialStore implements CredentialStore {
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(private readonly secrets: SecretStore) {}

  async read(providerId: string): Promise<Credential | undefined> {
    const raw = await this.secrets.get(keyOf(providerId));
    return raw ? (JSON.parse(raw) as Credential) : undefined;
  }

  async list(): Promise<readonly CredentialInfo[]> {
    const index = await this.readIndex();
    return Object.entries(index).map(([providerId, type]) => ({ providerId, type }));
  }

  modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
  ): Promise<Credential | undefined> {
    return this.serialize(providerId, async () => {
      const current = await this.read(providerId);
      const next = await fn(current);
      if (next === undefined) return current;
      await this.secrets.set(keyOf(providerId), JSON.stringify(next));
      await this.writeIndex(providerId, next.type);
      return next;
    });
  }

  delete(providerId: string): Promise<void> {
    return this.serialize(providerId, async () => {
      await this.secrets.delete(keyOf(providerId));
      await this.writeIndex(providerId, undefined);
    });
  }

  private async readIndex(): Promise<Record<string, Credential["type"]>> {
    const raw = await this.secrets.get(INDEX_KEY);
    return raw ? JSON.parse(raw) : {};
  }

  private async writeIndex(providerId: string, type: Credential["type"] | undefined) {
    const index = await this.readIndex();
    if (type) index[providerId] = type;
    else delete index[providerId];
    await this.secrets.set(INDEX_KEY, JSON.stringify(index));
  }

  /** 同一个 key 的操作串行；索引是共享的，所以统一用一把锁。 */
  private serialize<T>(_providerId: string, fn: () => Promise<T>): Promise<T> {
    const key = "*";
    const prev = this.locks.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    this.locks.set(
      key,
      run.catch(() => {}),
    );
    return run;
  }
}
