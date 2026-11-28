import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeStorage } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SafeSecretFile } from "./secrets.ts";

vi.mock("electron", () => ({
  safeStorage: {
    isAsyncEncryptionAvailable: vi.fn(),
    encryptStringAsync: vi.fn(),
    decryptStringAsync: vi.fn(),
  },
}));

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vesper-secrets-"));
  file = join(dir, "secrets.json");
  vi.resetAllMocks();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("桌面密钥文件", () => {
  it("系统加密不可用时直接报错，恢复后可以保存", async () => {
    const store = new SafeSecretFile(file);
    vi.mocked(safeStorage.isAsyncEncryptionAvailable).mockResolvedValueOnce(false);
    await expect(store.set("test", "模拟密钥")).rejects.toThrow("暂时无法保存密钥");
    expect(existsSync(file)).toBe(false);
    expect(safeStorage.encryptStringAsync).not.toHaveBeenCalled();

    vi.mocked(safeStorage.isAsyncEncryptionAvailable).mockResolvedValueOnce(true);
    const encrypted = Buffer.from("模拟密文");
    vi.mocked(safeStorage.encryptStringAsync).mockResolvedValueOnce(encrypted);
    await store.set("test", "模拟密钥");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ test: encrypted.toString("base64") });
  });

  it("无法解密时保留文件，轮换失败时仍能使用已经读取的密钥", async () => {
    const original = JSON.stringify({ test: Buffer.from("旧密文").toString("base64") });
    writeFileSync(file, original);
    const store = new SafeSecretFile(file);

    vi.mocked(safeStorage.decryptStringAsync).mockRejectedValueOnce(
      new Error("safeStorage.decryptStringAsync is temporarily unavailable. Please try again."),
    );
    await expect(store.get("test")).rejects.toThrow("请稍后重试");
    expect(readFileSync(file, "utf8")).toBe(original);

    vi.mocked(safeStorage.decryptStringAsync).mockResolvedValueOnce({
      result: "模拟密钥",
      shouldReEncrypt: true,
    });
    vi.mocked(safeStorage.isAsyncEncryptionAvailable).mockResolvedValueOnce(true);
    vi.mocked(safeStorage.encryptStringAsync).mockRejectedValueOnce(new Error("模拟轮换失败"));
    await expect(store.get("test")).resolves.toBe("模拟密钥");
    expect(readFileSync(file, "utf8")).toBe(original);
  });

  it("存储文件损坏时提示恢复并保留原文件", async () => {
    const original = "{";
    writeFileSync(file, original);
    const store = new SafeSecretFile(file);
    await expect(store.get("test")).rejects.toThrow("无法读取密钥文件");
    await expect(store.set("test", "模拟密钥")).rejects.toThrow("无法读取密钥文件");
    expect(readFileSync(file, "utf8")).toBe(original);
  });
});
