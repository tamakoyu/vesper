import { randomUUID } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { SlotConfig } from "@vesper/models";
import type { FastifyRequest } from "fastify";
import desktop from "../../../../apps/desktop/package.json" with { type: "json" };
import type { AppOptions } from "../app.ts";
import { destination, noticePath, prepare, workspace } from "../transfer/recovery.ts";
import { counts, pack, type TransferPreview, unpack } from "../transfer/snapshot.ts";
import { check, sizeLimit, space, TransferError } from "../transfer/zip.ts";
import type { Ctx } from "./ctx.ts";

interface Task {
  id: string;
  controller: AbortController;
  text: string;
  running: boolean;
  filename?: string;
  cookie?: string;
  expiry?: ReturnType<typeof setTimeout>;
  manifest?: Awaited<ReturnType<typeof unpack>>;
  target?: string | null;
}
function filename() {
  const now = new Date();
  const date = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  return `夕星迁移-${date}.vesper`;
}
export function transferRoutes(ctx: Ctx, opts: AppOptions, busy: () => boolean, flush: () => void) {
  const { app, dataDir, settings, models } = ctx;
  const paths = opts.setupPaths ?? {};
  const work = workspace(dataDir ?? "");
  const journal = join(work, "state.json");
  let task: Task | undefined;
  const other = new Set<FastifyRequest>();
  const conflict = (text = "有其他导入或导出正在进行") => {
    throw new TransferError(text, 409);
  };
  function available() {
    if (busy()) conflict("会话正在回复或整理笔记，请稍后再试");
    if (other.size) conflict();
  }
  app.addHook("onRequest", async (req, reply) => {
    const route = req.routeOptions.url ?? "";
    if (
      route.startsWith("/api/bank/pack") ||
      (route === "/api/learnharness/import" && req.method === "POST")
    ) {
      if (task?.running && task.manifest) return reply.code(409).send({ error: "正在准备迁移" });
      other.add(req);
    }
  });
  app.addHook("onResponse", async (req) => {
    other.delete(req);
  });
  app.addHook("onRequestAbort", async (req) => {
    other.delete(req);
  });
  function release(t: Task) {
    if (task !== t || existsSync(journal)) return;
    clearTimeout(t.expiry);
    task = undefined;
    try {
      rmSync(work, { recursive: true, force: true });
    } catch {
      app.log.warn("未能清理迁移文件，将在重启时重试");
    }
  }
  function current(req: FastifyRequest) {
    if (!task || task.id !== req.headers["x-transfer-id"])
      throw new TransferError("迁移任务已失效", 409);
    return task;
  }
  function begin(req: FastifyRequest) {
    check(dataDir, "未配置夕星数据目录");
    if (task || existsSync(journal) || other.size) conflict();
    const id = req.headers["x-transfer-id"];
    check(typeof id === "string" && /^[a-f0-9-]{36}$/i.test(id), "迁移任务编号无效");
    if (existsSync(work)) throw new TransferError("临时目录尚未清理，请重新打开夕星");
    mkdirSync(work, { mode: 0o700 });
    const t: Task = { id, controller: new AbortController(), text: "", running: true };
    task = t;
    return t;
  }
  app.register(async (api) => {
    api.setErrorHandler((err: Error, _req, reply) => {
      const code = (err as NodeJS.ErrnoException).code;
      const message =
        err instanceof TransferError
          ? err.message
          : code === "ENOSPC"
            ? "磁盘空间不足"
            : code === "EACCES" || code === "EPERM"
              ? "文件夹不可读写"
              : err.name === "AbortError"
                ? "已取消"
                : "迁移失败，请检查迁移文件和文件夹";
      reply.code(err instanceof TransferError ? err.status : 400).send({ error: message });
    });
    api.addHook("onRequest", async (req, reply) => {
      reply.header("cache-control", "no-store");
      // 在任何可能缓冲整个请求体的解析器之前拒绝其他格式。
      if (req.routeOptions.url === "/api/transfer/preview") {
        check(req.headers["content-type"] === "application/octet-stream", "请选择迁移文件");
        sizeLimit(Number(req.headers["content-length"]));
      }
    });
    api.get("/api/transfer/options", async () => ({
      vault: !!(await settings.get("notes.vaultPath")),
    }));
    api.get("/api/transfer/progress", async (req) => ({ text: current(req).text }));
    api.delete("/api/transfer", async (req) => {
      const t = current(req);
      if (existsSync(journal)) conflict("已准备好迁移，请重新打开夕星");
      t.controller.abort();
      if (!t.running) release(t);
      return { ok: true };
    });
    api.post<{ Body: Parameters<typeof pack>[2] }>(
      "/api/transfer/export",
      { bodyLimit: 24 * 1024 * 1024 },
      async (req, reply) => {
        const t = begin(req);
        try {
          flush();
          await pack(
            ctx,
            work,
            req.body ?? {},
            opts.release?.current ?? desktop.version,
            paths,
            t.controller.signal,
            (text) => {
              t.text = text;
            },
          );
          t.controller.signal.throwIfAborted();
          t.filename = filename();
          // 原生下载不能附加自定义请求头，只授予单个文件短时、一次性的下载权限。
          t.cookie = `vesper-transfer=${randomUUID()}`;
          reply.header(
            "set-cookie",
            `${t.cookie}; HttpOnly; SameSite=Strict; Max-Age=300; Path=/api/transfer/download/${t.id}`,
          );
          t.expiry = setTimeout(() => {
            if (!t.running) release(t);
          }, 300000);
          t.expiry.unref();
          t.running = false;
          return { filename: t.filename };
        } catch (e) {
          release(t);
          throw e;
        }
      },
    );
    api.get<{ Params: { id: string } }>("/api/transfer/download/:id", async (req, reply) => {
      const t = task;
      check(t && t.id === req.params.id && t.filename && !t.running, "迁移文件已失效");
      const path = join(work, "export.vesper");
      const stream = createReadStream(path, { signal: t.controller.signal });
      t.running = true;
      stream.once("end", () => release(t));
      stream.once("close", () => release(t));
      return reply
        .type("application/octet-stream")
        .header("content-length", statSync(path).size)
        .header(
          "content-disposition",
          `attachment; filename="vesper.vesper"; filename*=UTF-8''${encodeURIComponent(t.filename)}`,
        )
        .send(stream);
    });
    // 只在迁移路由中替换文本上传使用的整块解析器。
    api.removeContentTypeParser("application/octet-stream");
    api.addContentTypeParser("application/octet-stream", (_req, payload, done) =>
      done(null, payload),
    );
    api.post<{ Body: Readable }>("/api/transfer/preview", async (req) => {
      const t = begin(req);
      try {
        const length = Number(req.headers["content-length"]);
        check(length > 0, "请选择迁移文件");
        space(work, length);
        let bytes = 0;
        const meter = new Transform({
          transform(chunk: Buffer, _enc, cb) {
            bytes += chunk.length;
            if (bytes > length) return cb(new TransferError("上传大小不符"));
            t.text = `正在上传 · ${Math.floor((bytes * 100) / length)}%`;
            cb(null, chunk);
          },
        });
        const file = join(work, "import.vesper");
        await pipeline(req.body, meter, createWriteStream(file, { flags: "wx", mode: 0o600 }), {
          signal: t.controller.signal,
        });
        check(bytes === length, "上传文件不完整");
        const m = await unpack(work, t.controller.signal, (text) => {
          t.text = text;
        });
        rmSync(file);
        t.controller.signal.throwIfAborted();
        check(dataDir);
        t.manifest = m;
        t.target = m.notes
          ? destination(
              join(paths.documentsDir ?? join(homedir(), "Documents"), "夕星笔记"),
              dataDir,
              paths,
            )
          : null;
        t.running = false;
        return {
          appVersion: m.appVersion,
          exportedAt: m.exportedAt,
          counts: m.counts,
          current: counts(ctx.database.sqlite),
          target: t.target,
          secrets: m.files.some((f) => f.path === "secrets.enc"),
        } satisfies TransferPreview;
      } catch (e) {
        release(t);
        throw e;
      }
    });
    api.post<{ Body: { path: string } }>("/api/transfer/target", async (req) => {
      const t = current(req);
      check(t.target && !t.running && dataDir);
      t.target = destination(req.body?.path, dataDir, paths);
      return { target: t.target };
    });
    api.post<{ Body: { password?: string; skipSecrets?: boolean } }>(
      "/api/transfer/confirm",
      async (req, reply) => {
        const t = current(req);
        if (t.running) conflict();
        check(t.manifest, "请先选择迁移文件");
        available();
        t.running = true;
        try {
          await prepare(
            ctx,
            work,
            t.manifest,
            { ...req.body, target: t.target ?? "" },
            paths,
            t.controller.signal,
            (text) => {
              t.text = text;
            },
            available,
          );
          if (opts.relaunch) reply.raw.once("finish", opts.relaunch);
          return { manual: !opts.relaunch };
        } catch (e) {
          t.running = false;
          if (
            t.controller.signal.aborted ||
            !(
              e instanceof TransferError &&
              (e.message === "密码不对" || e.message === "请输入密码" || e.status === 409)
            )
          )
            release(t);
          throw e;
        }
      },
    );
    api.post("/api/transfer/notice", async () => {
      if (!dataDir || !existsSync(noticePath(dataDir))) return null;
      const result = JSON.parse(readFileSync(noticePath(dataDir), "utf8"));
      rmSync(noticePath(dataDir));
      const main = (await settings.get<SlotConfig>("models.slots"))?.main;
      const configured =
        main && (await models.listProviders()).some((p) => p.id === main.provider && p.configured);
      return {
        ...result,
        openModels:
          !result.error && (!configured || !(await models.isUsable(main).catch(() => false))),
      };
    });
  });
  return (req: FastifyRequest) =>
    !!(
      task?.cookie &&
      !task.running &&
      req.method === "GET" &&
      req.routeOptions.url === "/api/transfer/download/:id" &&
      (req.params as { id: string }).id === task.id &&
      req.headers.cookie?.split(/;\s*/).includes(task.cookie)
    );
}
