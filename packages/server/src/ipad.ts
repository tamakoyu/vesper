import { createHash, randomBytes, randomInt } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { newId } from "@vesper/core";
import type { SettingsRepo } from "@vesper/db";
import type { FastifyInstance } from "fastify";
import QRCode from "qrcode";
import type { Hub } from "./hub.ts";
import { LanListener } from "./lan.ts";

declare module "fastify" {
  interface FastifyRequest {
    ipadDeviceId: string | null;
  }
}

const SETTING = "ipad.lan";
const CODE_LIFETIME = 10 * 60_000;
const DEVICE_COOKIE = "vesper-ipad-token";
const COOKIE_LIFETIME = 400 * 24 * 60 * 60;
export const LAN_REQUEST_HEADER = "x-vesper-lan";

export function ipadCookie(token: string) {
  return `${DEVICE_COOKIE}=${token}; Max-Age=${COOKIE_LIFETIME}; Path=/; SameSite=Strict; HttpOnly`;
}

export function cookieToken(header: string | undefined) {
  return header
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${DEVICE_COOKIE}=`))
    ?.slice(DEVICE_COOKIE.length + 1);
}

export const PAIR_PATH = "/api/ipad/pair";

// 按 Fastify 匹配到的路由模板列出权限，避免题库包等接口被同名前缀放行。
const IPAD_ROUTES = new Map<string, ReadonlySet<string>>([
  [
    "GET",
    new Set([
      "/api/appearance",
      "/api/today",
      "/api/weekly",
      "/api/weekly/:weekStart/words",
      "/api/weekly/:weekStart/review",
      "/api/effort",
      "/api/effort/today",
      "/api/practice",
      "/api/practice/papers",
      "/api/practice/:id",
      "/api/paper",
      "/api/sessions",
      "/api/study-setup",
      "/api/routes",
      "/api/lessons",
      "/api/study-timer",
      "/api/study-time",
      "/api/sessions/:id/timer",
      "/api/sessions/:id",
      "/api/sessions/:id/messages",
      "/api/sessions/:id/arrangement",
      "/api/sessions/:id/footprint",
      "/api/usage/session/:id",
      "/api/usage/session/:id/summary",
      "/api/mistakes",
      "/api/mistakes/:id/intervals",
      "/api/mistakes/:id/answer",
      "/api/bank",
      "/api/bank/points",
      "/api/questions/:id",
      "/api/questions/ai-fixes",
      "/api/questions/:id/solution",
      "/api/specialty",
      "/api/english",
      "/api/files/*",
      "/api/ws",
    ]),
  ],
  ["HEAD", new Set(["/api/files/*"])],
  [
    "POST",
    new Set([
      "/api/today/daily",
      "/api/weekly/start",
      "/api/weekly/:weekStart/words",
      "/api/study-logs",
      "/api/study-logs/:id/finish",
      "/api/kickoff",
      "/api/practice",
      "/api/practice/plan",
      "/api/practice/:id/submit",
      "/api/practice/:id/correct",
      "/api/practice/:id/abandon",
      "/api/practice/:id/resume",
      "/api/paper",
      "/api/paper/trace",
      "/api/diagnostics/error",
      "/api/paper/:id/submit",
      "/api/sessions/:id/merge",
      "/api/sessions/:id/arrangement",
      "/api/sessions/:id/arrangement/preview",
      "/api/sessions/:id/follow",
      "/api/sessions/:id/marks",
      "/api/widgets/:id/correct",
      "/api/widgets/:id/retest",
      "/api/widgets/:id/route",
      "/api/sessions/:id/timer",
      "/api/widgets/:id/settle-preview",
      "/api/widgets/:id/settle",
      "/api/mistakes/:id/check",
      "/api/mistakes/:id/correct",
      "/api/mistakes/:id/rate",
      "/api/mistakes/:id/rate/undo",
      "/api/questions/:id/solution",
      "/api/questions/:id/ai-fix",
      "/api/specialty/:kind/start",
      "/api/specialty/:kind/answer",
      "/api/english/review/:setId",
      "/api/english/drill",
      "/api/files",
    ]),
  ],
  ["PUT", new Set(["/api/practice/:id/draft", "/api/paper/:id/ink"])],
  ["PATCH", new Set(["/api/sessions/:id", "/api/marks/:id"])],
  [
    "DELETE",
    new Set([
      "/api/questions/:id/typo",
      "/api/specialty/mistakes/:eventId",
      "/api/study-logs/:id",
      "/api/paper/:id",
      "/api/merges/:messageId",
      "/api/marks/:id",
      "/api/sessions/:id",
    ]),
  ],
]);

export function allowedIpadRoute(method: string, route: string | undefined) {
  return route !== undefined && IPAD_ROUTES.get(method)?.has(route) === true;
}

interface Config {
  enabled: boolean;
  port: number;
}

export interface IpadDevice {
  id: string;
  name: string;
  pairedAt: number;
  lastSeenAt: number;
}

export interface IpadStatus {
  enabled: boolean;
  address: string | null;
  qrSvg: string | null;
  pairingCode: string | null;
  error: string | null;
  devices: IpadDevice[];
}

const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");

export class IpadConnections {
  readonly lan: LanListener;
  private config: Config = { enabled: false, port: 0 };
  private code: { value: string; digits: string; attempts: number; expiresAt: number } | undefined;
  private listenError: string | null = null;
  private operation = Promise.resolve();

  constructor(
    private readonly app: FastifyInstance,
    private readonly sqlite: DatabaseSync,
    private readonly settings: SettingsRepo,
  ) {
    this.lan = new LanListener(app);
  }

  private serialize(action: () => Promise<void>) {
    const result = this.operation.then(action);
    this.operation = result.catch(() => {});
    return result;
  }

  restore() {
    return this.serialize(async () => {
      this.config = await this.settings.get(SETTING, this.config);
      if (!this.config.enabled) return;
      try {
        await this.enable();
      } catch (err) {
        this.app.log.warn({ err }, "无法恢复 iPad 局域网监听");
      }
    });
  }

  private async enable() {
    try {
      const port = this.lan.port ?? (await this.lan.listen(this.config.port));
      const next = { enabled: true, port };
      if (!this.config.enabled || this.config.port !== port) await this.settings.set(SETTING, next);
      this.config = next;
      this.listenError = null;
      this.rotateCode();
    } catch (err) {
      await this.lan.close();
      this.code = undefined;
      this.listenError =
        (err as NodeJS.ErrnoException).code === "EADDRINUSE"
          ? "iPad 连接端口已被占用"
          : "无法开启 iPad 连接";
      throw new Error(this.listenError, { cause: err });
    }
  }

  setEnabled(enabled: boolean) {
    return this.serialize(async () => {
      if (enabled) {
        if (this.lan.port === undefined) await this.enable();
        return;
      }
      const next = { ...this.config, enabled: false };
      await this.settings.set(SETTING, next);
      this.config = next;
      this.listenError = null;
      this.code = undefined;
      await this.lan.close();
    });
  }

  close() {
    return this.serialize(async () => {
      this.code = undefined;
      await this.lan.close();
    });
  }

  rotateCode() {
    if (this.lan.port === undefined) return false;
    const previous = this.code?.digits;
    let digits: string;
    do {
      digits = randomInt(1_000_000).toString().padStart(6, "0");
    } while (digits === previous);
    this.code = {
      digits,
      attempts: 0,
      value: randomBytes(24).toString("base64url"),
      expiresAt: Date.now() + CODE_LIFETIME,
    };
    return true;
  }

  async status(): Promise<IpadStatus> {
    const port = this.lan.port;
    const addressIp = port === undefined ? undefined : this.lan.network.addresses[0];
    const address = addressIp ? `http://${addressIp}:${port}` : null;
    const code = this.code;
    const qrSvg =
      address && code && Date.now() < code.expiresAt
        ? await QRCode.toString(`${address}/pair#code=${code.value}`, {
            type: "svg",
            width: 144,
          })
        : null;
    const devices = this.sqlite
      .prepare(
        `SELECT id, name, paired_at AS pairedAt, last_seen_at AS lastSeenAt
         FROM ipad_devices ORDER BY paired_at DESC`,
      )
      .all() as unknown as IpadDevice[];
    const active = !!qrSvg && code && this.code === code && Date.now() < code.expiresAt;
    return {
      enabled: this.config.enabled,
      address,
      qrSvg: active ? qrSvg : null,
      pairingCode: active ? code.digits : null,
      error:
        this.listenError ?? (port !== undefined && !address ? "没有可用的局域网 IPv4 地址" : null),
      devices,
    };
  }

  exchange(value: unknown, userAgent: string) {
    const code = this.code;
    const now = Date.now();
    if (!this.lan.port || !code || now >= code.expiresAt) return undefined;
    if (value !== code.value && value !== code.digits) {
      if (typeof value === "string" && /^\d{6}$/.test(value) && ++code.attempts >= 5)
        this.code = undefined;
      return undefined;
    }
    const token = randomBytes(32).toString("base64url");
    const label = ["iPad", "iPhone", "Mac"].find((name) => userAgent.includes(name)) ?? "设备";
    const name = `${label} · ${new Date(now).toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    })}`;
    // 同步写库并消费口令，同一个口令只能为一个请求成功写入。
    this.sqlite
      .prepare(
        "INSERT INTO ipad_devices (id, name, token_hash, paired_at, last_seen_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(newId(now), name, tokenHash(token), now, now);
    this.code = undefined;
    return token;
  }

  authenticate(token: unknown) {
    if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) return undefined;
    return this.sqlite
      .prepare("SELECT id FROM ipad_devices WHERE token_hash = ?")
      .get(tokenHash(token))?.id as string | undefined;
  }

  markSeen(id: string) {
    this.sqlite
      .prepare("UPDATE ipad_devices SET last_seen_at = ? WHERE id = ?")
      .run(Date.now(), id);
  }

  activeDevice(id: string) {
    return !!this.sqlite.prepare("SELECT 1 FROM ipad_devices WHERE id = ?").get(id);
  }
}

export function ipadRoutes(
  app: FastifyInstance,
  ipad: IpadConnections,
  sqlite: DatabaseSync,
  hub: Hub,
) {
  app.get("/api/ipad", async (_req, reply) =>
    reply.header("cache-control", "no-store").send(await ipad.status()),
  );
  app.put<{ Body: { enabled?: boolean } }>("/api/ipad", async (req, reply) => {
    if (typeof req.body?.enabled !== "boolean")
      return reply.code(400).send({ error: "缺少开关状态" });
    try {
      await ipad.setEnabled(req.body.enabled);
    } catch (err) {
      return reply.code(503).send({ error: (err as Error).message });
    }
    hub.publishIpadPresence();
    return reply.header("cache-control", "no-store").send(await ipad.status());
  });
  app.post("/api/ipad/code", async (_req, reply) => {
    if (!ipad.rotateCode()) return reply.code(409).send({ error: "iPad 连接还没开启" });
    return reply.header("cache-control", "no-store").send(await ipad.status());
  });
  app.post<{ Body: { code?: string } }>(PAIR_PATH, { bodyLimit: 1024 }, async (req, reply) => {
    if (!ipad.lan.isRequest(req.raw)) return reply.code(403).send({ error: "请从局域网地址配对" });
    const token = ipad.exchange(req.body?.code, req.headers["user-agent"] ?? "");
    if (!token) return reply.code(401).send({ error: "配对码错误或已失效。" });
    return reply.header("set-cookie", ipadCookie(token)).send({ token });
  });
  app.patch<{ Params: { id: string }; Body: { name?: string } }>(
    "/api/ipad/devices/:id",
    async (req, reply) => {
      const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
      if (!name || name.length > 80)
        return reply.code(400).send({ error: "设备名须为 1–80 个字符" });
      const result = sqlite
        .prepare("UPDATE ipad_devices SET name = ? WHERE id = ?")
        .run(name, req.params.id);
      if (!result.changes) return reply.code(404).send({ error: "找不到这台设备" });
      return { ok: true };
    },
  );
  app.delete<{ Params: { id: string } }>("/api/ipad/devices/:id", async (req) => {
    sqlite.prepare("DELETE FROM ipad_devices WHERE id = ?").run(req.params.id);
    hub.disconnectDevice(req.params.id);
    return { ok: true };
  });
}
