import { readFile } from "node:fs/promises";
import { release } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { appendLog, errorLogger, type LogName } from "../diagnostic-log.ts";
import { errorFields, pageTemplate, toolFailureFields, validVersion } from "../diagnostic-text.ts";
import { safeTrace, validTrace } from "../paper-trace.ts";

interface Report {
  version: string;
  name: string;
  message: string;
  route: string;
  stack: string[];
  status?: number;
}
function report(value: unknown): value is Report {
  if (!value || typeof value !== "object") return false;
  const b = value as Report;
  return (
    validVersion(b.version) &&
    typeof b.name === "string" &&
    typeof b.message === "string" &&
    typeof b.route === "string" &&
    Array.isArray(b.stack) &&
    b.stack.length <= 8 &&
    b.stack.every((s) => typeof s === "string") &&
    (b.status === undefined || Number.isInteger(b.status))
  );
}

// 只导出已知字段，换行中断的记录单独计数。
function readRecord(log: LogName, row: unknown) {
  if (!row || typeof row !== "object") return;
  const { at, source, version, ...data } = row as Record<string, unknown>;
  if (typeof at !== "number" || !Number.isSafeInteger(at)) return;
  if (log === "paper-trace") {
    if (!validTrace(data)) return;
    return {
      at,
      version: validVersion(version) ? version : "unknown",
      source: source === "web" ? "web" : "ipad",
      ...safeTrace(data),
    };
  }
  if (log === "tools") {
    const { tool, phase, status, reason, count } = data;
    if (
      typeof tool !== "string" ||
      typeof phase !== "string" ||
      typeof status !== "string" ||
      typeof reason !== "string" ||
      !Number.isSafeInteger(count)
    )
      return;
    return {
      at,
      version: validVersion(version) ? version : "unknown",
      ...toolFailureFields({ tool, phase, status, output: reason, count: Number(count) }),
    };
  }
  const record = { version, ...data };
  if (
    !report(record) ||
    typeof source !== "string" ||
    !["web", "ipad", "server", "main"].includes(source)
  )
    return;
  const { route, name, message, stack, status } = record;
  if (source === "server" && route !== "process" && !/^\/api\/[\w/:*-]+$/.test(route)) return;
  if (source === "main" && !["renderer", "update:install", "process"].includes(route)) return;
  return {
    at,
    version,
    source,
    route: source === "web" || source === "ipad" ? pageTemplate(route) : route,
    ...errorFields(name, message, stack, status),
    ...(validVersion(data.clientVersion) ? { clientVersion: data.clientVersion } : {}),
  };
}
export async function recentLogs(dir: string | undefined, now: number) {
  const paper: object[] = [],
    app: object[] = [],
    tools: object[] = [];
  const logs = { "paper-trace": paper, app, tools };
  let skipped = 0;
  if (dir)
    for (const log of ["paper-trace", "app", "tools"] as const) {
      for (const suffix of [".1", ""]) {
        const text = await readFile(join(dir, "logs", `${log}.jsonl${suffix}`), "utf8").catch(
          (err: NodeJS.ErrnoException) => {
            if (err.code !== "ENOENT") throw err;
            return "";
          },
        );
        for (const line of text.split("\n")) {
          if (!line.trim()) continue;
          try {
            const record = readRecord(log, JSON.parse(line));
            if (!record) skipped++;
            else if (record.at >= now - 7 * 86400000 && record.at <= now) logs[log].push(record);
          } catch {
            skipped++;
          }
        }
      }
    }
  return { paper, app, tools, skipped };
}

export function diagnosticRoutes(
  app: FastifyInstance,
  db: DatabaseSync,
  dir: string | undefined,
  version: string,
) {
  const log = errorLogger(dir, version, "server");
  const errors = new WeakMap<FastifyRequest, Error>();
  app.addHook("onError", async (req, _reply, error) => {
    errors.set(req, error);
  });
  app.addHook("onResponse", async (req, reply) => {
    const route = req.routeOptions.url;
    if (reply.statusCode >= 500 && route?.startsWith("/api/") && route !== "/api/diagnostics/error")
      log(errors.get(req), route, reply.statusCode);
  });
  if (dir) {
    const monitor = (e: Error) => log(e, "process");
    process.on("uncaughtExceptionMonitor", monitor);
    app.addHook("onClose", async () => {
      process.off("uncaughtExceptionMonitor", monitor);
    });
  }
  app.post("/api/diagnostics/error", { bodyLimit: 8192 }, async (req, reply) => {
    const b = req.body;
    if (!report(b)) return reply.code(400).send({ error: "报错记录格式不对" });
    appendLog(dir, "app", {
      source: req.ipadDeviceId ? "ipad" : "web",
      version,
      clientVersion: b.version,
      route: pageTemplate(b.route),
      ...errorFields(b.name, b.message, b.stack, b.status),
    });
    return { ok: true };
  });
  app.get("/api/diagnostics/export", async (req, reply) => {
    if (req.ipadDeviceId) return reply.code(403).send({ error: "请在电脑上导出" });
    const now = new Date();
    const stamp = new Date(now.getTime() - now.getTimezoneOffset() * 60000)
      .toISOString()
      .slice(0, 16)
      .replace(/[-:]/g, "")
      .replace("T", "-");
    const file = encodeURIComponent(`夕星诊断-${stamp}.json`);
    reply
      .header("cache-control", "no-store")
      .header("content-disposition", `attachment; filename*=UTF-8''${file}`);
    return {
      exportedAt: now.toISOString(),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      version,
      platform: process.platform,
      osVersion: release(),
      arch: process.arch,
      electron: process.versions.electron ?? null,
      node: process.versions.node,
      migration: db.prepare("SELECT max(tag) AS tag FROM _migrations").get()?.tag ?? null,
      pairedIpads: db.prepare("SELECT count(*) AS n FROM ipad_devices").get()?.n,
      ...(await recentLogs(dir, now.getTime())),
    };
  });
}
