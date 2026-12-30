import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  type CompatibleProviderConfig,
  MemorySecretStore,
  type ModelRef,
  type ModelService,
  type SlotConfig,
} from "../../../packages/models/src/index.ts";

const fauxRef = { provider: "faux", model: "faux-echo" } satisfies ModelRef;
/** 多个回放共读设置时，给 SQLite 短暂持锁留出时间。 */
export function openReplaySource(file: string) {
  const uri = pathToFileURL(file);
  uri.search = "?mode=ro";
  return new DatabaseSync(uri.href, { readOnly: true, timeout: 5000 });
}
export async function openReplayModel(dry: boolean) {
  const workDir = dirname(fileURLToPath(import.meta.url));
  const secrets = new MemorySecretStore();
  let ref: ModelRef = fauxRef;
  let compatible: CompatibleProviderConfig[] = [];
  let source: DatabaseSync | undefined;
  try {
    if (!dry) {
      const { app, safeStorage } = await import("electron");
      app.setName("夕星");
      const dir = process.env.VESPER_DATA_DIR ?? join(app.getPath("appData"), "Vesper");
      const profile = join(workDir, "profile");
      mkdirSync(profile);
      app.setPath("userData", profile);
      app.setPath("sessionData", profile);
      await app.whenReady();
      source = openReplaySource(join(dir, "vesper.db"));
      const setting = <T>(key: string) => {
        const row = source?.prepare("SELECT value FROM settings WHERE key = ?").get(key);
        return row ? (JSON.parse(String(row.value)) as T) : undefined;
      };
      const main = setting<SlotConfig>("models.slots")?.main;
      if (!main) throw new Error("设置里还没选主模型");
      ref = main;
      compatible = setting<CompatibleProviderConfig[]>("models.compatible") ?? [];
      const key = `credential.${ref.provider}`;
      const encrypted = JSON.parse(readFileSync(join(dir, "secrets.json"), "utf8"));
      if (typeof encrypted?.[key] !== "string" || !encrypted[key])
        throw new Error(`未找到主模型提供商 ${ref.provider} 的登录凭据`);
      // 直接解密，避免 SafeSecretFile.get 在系统轮换密钥时回写源文件。
      const { result } = await safeStorage.decryptStringAsync(
        Buffer.from(encrypted[key], "base64"),
      );
      await secrets.set(key, result);
    } else {
      source = new DatabaseSync(":memory:");
    }
    return { secrets, ref, compatible, source };
  } catch (error) {
    source?.close();
    throw error;
  }
}
export type FauxStep = Parameters<ModelService["scriptFaux"]>[0][number];
type FauxReply = Exclude<FauxStep, (...args: never[]) => unknown>;
type FauxCall = Extract<FauxReply["content"][number], { type: "toolCall" }>;
export function fauxReplies() {
  let callId = 0;
  const prose = (text: string): FauxReply["content"][number] => ({ type: "text", text });
  const call = (name: string, args: FauxCall["arguments"]): FauxCall => ({
    type: "toolCall",
    id: `faux-tool-${++callId}`,
    name,
    arguments: args,
  });
  const reply = (...content: FauxReply["content"]): FauxReply => ({
    role: "assistant",
    api: "faux",
    ...fauxRef,
    content,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: content.some((part) => part.type === "toolCall") ? "toolUse" : "stop",
    timestamp: Date.now(),
  });
  return { prose, call, reply };
}

export const finish = async (code: number) => {
  process.exitCode = code;
  if (process.versions.electron) (await import("electron")).app.exit(code);
};

export async function replayQueue<T>(
  model: Awaited<ReturnType<typeof openReplayModel>>,
  dry: boolean,
  queue: T[],
  one: (job: T) => Promise<void>,
) {
  // 用例各有自己的库，真模型最多三个一起跑。登录凭据快过期时逐个跑，避免同时刷新互相作废。
  const credential = dry ? null : await model.secrets.get(`credential.${model.ref.provider}`);
  const expires = credential?.startsWith("{") ? JSON.parse(credential).expires : undefined;
  const fresh = typeof expires !== "number" || expires > Date.now() + 15 * 60_000;
  await Promise.all(
    Array.from({ length: !dry && fresh ? 3 : 1 }, async () => {
      for (let job = queue.shift(); job; job = queue.shift()) await one(job);
    }),
  );
}
