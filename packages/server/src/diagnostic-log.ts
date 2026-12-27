import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { errorFields, toolFailureFields } from "./diagnostic-text.ts";

export type LogName = "app" | "paper-trace" | "tools";

// 未捕获异常之后进程可能立刻退出，不能等异步队列。
export function appendLog(dataDir: string | undefined, log: LogName, record: object) {
  if (!dataDir) return;
  try {
    const dir = join(dataDir, "logs"),
      file = join(dir, `${log}.jsonl`);
    const line = `${JSON.stringify({ ...record, at: Date.now() })}\n`;
    mkdirSync(dir, { recursive: true });
    const size = statSync(file, { throwIfNoEntry: false })?.size;
    if (size && size + Buffer.byteLength(line) > 1024 * 1024) renameSync(file, `${file}.1`);
    appendFileSync(file, line, { mode: 0o600 });
  } catch {}
}

export function errorLogger(
  dataDir: string | undefined,
  version: string,
  source: "main" | "server",
) {
  return (error: unknown, route: string, status?: number) => {
    try {
      const e = error instanceof Error ? error : null;
      const model = /^\/api\/models(?:\/|$)|\/ai-fix/.test(route);
      const fields = errorFields(
        e?.name ?? "Error",
        e?.message ?? (status ? `HTTP ${status}` : "未捕获异常"),
        e?.stack?.split("\n", 24).slice(1) ?? [],
        status,
        model,
      );
      appendLog(dataDir, "app", { source, version, route, ...fields });
    } catch {}
  };
}

export function toolFailureLogger(dataDir: string | undefined, version: string) {
  return (failure: Parameters<typeof toolFailureFields>[0]) => {
    try {
      appendLog(dataDir, "tools", { version, ...toolFailureFields(failure) });
    } catch {}
  };
}
