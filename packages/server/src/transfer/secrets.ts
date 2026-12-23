import { createCipheriv, createDecipheriv, randomBytes, scrypt } from "node:crypto";
import type { SecretStore } from "@vesper/models";
import { check, MAX_SECRET, TransferError } from "./zip.ts";

const params = { N: 2 ** 17, r: 8, p: 1 };
const derive = (password: string, salt: Buffer) =>
  new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, 32, { ...params, maxmem: 256 * 1024 * 1024 }, (err, key) =>
      err ? reject(err) : resolve(key),
    );
  });
type Keys = { providers: Record<string, string>; momo?: string };
const indexKey = "credentials.index";
async function index(store: SecretStore): Promise<Record<string, string>> {
  return JSON.parse((await store.get(indexKey)) ?? "{}");
}
function validId(id: string) {
  return !!id && !Object.hasOwn(Object.prototype, id) && id.length <= 256;
}
export async function encrypt(store: SecretStore, password: string, repeat: unknown) {
  check(typeof password === "string" && [...password].length >= 8, "密码至少 8 位");
  check(password === repeat, "两次密码不一致");
  const keys: Keys = { providers: {} };
  try {
    const known = await index(store);
    const names = store.keys
      ? (await store.keys()).filter((k) => k.startsWith("credential.")).map((k) => k.slice(11))
      : Object.keys(known);
    for (const id of names) {
      if (!validId(id) || known[id] === "oauth") continue;
      const credential = JSON.parse((await store.get(`credential.${id}`)) ?? "null");
      if (credential?.type === "api_key" && typeof credential.key === "string")
        keys.providers[id] = credential.key;
    }
    const momo = await store.get("momo.token");
    if (momo) keys.momo = momo;
  } catch {
    throw new TransferError("无法读取本机密钥");
  }
  const salt = randomBytes(16),
    iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", await derive(password, salt), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(keys)), cipher.final()]);
  const encoded = Buffer.from(
    JSON.stringify({
      kdf: "scrypt",
      ...params,
      cipher: "aes-256-gcm",
      salt: salt.toString("base64"),
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: data.toString("base64"),
    }),
  );
  check(encoded.length <= MAX_SECRET, "密钥文件过大");
  return encoded;
}
export async function decrypt(encoded: Buffer, password: unknown): Promise<Keys> {
  check(typeof password === "string" && password, "请输入密码");
  try {
    const v = JSON.parse(encoded.toString());
    check(
      v.kdf === "scrypt" &&
        v.N === params.N &&
        v.r === params.r &&
        v.p === params.p &&
        v.cipher === "aes-256-gcm" &&
        [v.salt, v.iv, v.tag, v.data].every((value) => typeof value === "string"),
    );
    const salt = Buffer.from(v.salt, "base64"),
      iv = Buffer.from(v.iv, "base64"),
      tag = Buffer.from(v.tag, "base64");
    check(salt.length === 16 && iv.length === 12 && tag.length === 16);
    const decipher = createDecipheriv("aes-256-gcm", await derive(password, salt), iv);
    decipher.setAuthTag(tag);
    const keys = JSON.parse(
      Buffer.concat([decipher.update(Buffer.from(v.data, "base64")), decipher.final()]).toString(),
    );
    check(
      keys.providers &&
        typeof keys.providers === "object" &&
        !Array.isArray(keys.providers) &&
        Object.entries(keys.providers).every(([id, k]) => validId(id) && typeof k === "string") &&
        (!keys.momo || typeof keys.momo === "string"),
    );
    return keys;
  } catch {
    throw new TransferError("密码不对");
  }
}

// 启动时在数据库迁移成功后才发布。中断后从系统加密的暂存项幂等重放。
export async function publish(store: SecretStore, keys: Keys) {
  const known = await index(store);
  for (const [id, key] of Object.entries(keys.providers)) {
    const name = `credential.${id}`;
    if (known[id] === "oauth" || JSON.parse((await store.get(name)) ?? "null")?.type === "oauth")
      continue;
    await store.set(name, JSON.stringify({ type: "api_key", key }));
    known[id] = "api_key";
  }
  await store.set(indexKey, JSON.stringify(known));
  if (keys.momo) await store.set("momo.token", keys.momo);
}
