import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemorySecretStore } from "@vesper/models";
import QRCode from "qrcode";
import { expect, it, vi } from "vitest";
import type { IpadStatus } from "./ipad.ts";
import { startServer } from "./start.ts";

// 需要能绑定 TCP 的运行环境。沙箱内执行 ipad.test.ts 的注入测试。
it.skipIf(process.env.VESPER_TEST_LAN !== "1")(
  "真实局域网监听转发 HTTP 和 WebSocket，关闭立即断连，重启恢复固定端口",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "vesper-lan-"));
    const webRoot = join(root, "web");
    mkdirSync(webRoot);
    writeFileSync(join(webRoot, "index.html"), "<h1>配对测试</h1>");
    const qr = vi.spyOn(QRCode, "toString");
    const headers = { "x-vesper-token": "desktop-token", "content-type": "application/json" };
    const opts = {
      dataDir: join(root, "data"),
      webRoot,
      secrets: new MemorySecretStore(),
      token: "desktop-token",
    };
    let server: Awaited<ReturnType<typeof startServer>> | undefined;
    let socket: WebSocket | undefined;
    try {
      server = await startServer(opts);
      const local = () => `http://127.0.0.1:${server?.port}`;
      const status = async () => {
        const res = await fetch(`${local()}/api/ipad`, { headers });
        return (await res.json()) as IpadStatus;
      };
      const toggle = async (enabled: boolean) => {
        const res = await fetch(`${local()}/api/ipad`, {
          method: "PUT",
          headers,
          body: JSON.stringify({ enabled }),
        });
        expect(res.status).toBe(200);
        return (await res.json()) as IpadStatus;
      };
      expect(await status()).toMatchObject({ enabled: false, address: null });
      const active = await toggle(true);
      expect(active.address, "真端口测试需要一个非回环 IPv4 地址").toBeTruthy();
      const lan = String(active.address);
      expect(new URL(lan).port).not.toBe(String(server.port));
      expect(await (await fetch(`${lan}/pair`)).text()).toBe("<h1>配对测试</h1>");
      expect((await fetch(`${lan}/api/today`, { headers })).status).toBe(401);
      const code = new URLSearchParams(new URL(String(qr.mock.lastCall?.[0])).hash.slice(1)).get(
        "code",
      );
      const pair = await fetch(`${lan}/api/ipad/pair`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: lan },
        body: JSON.stringify({ code }),
      });
      expect(pair.status).toBe(200);
      const cookie = pair.headers.get("set-cookie")?.split(";")[0];
      expect(cookie).toMatch(/^vesper-ipad-token=/);
      const { token } = (await pair.json()) as { token: string };
      const deviceHeaders = { cookie: cookie ?? "" };
      const getToday = () => fetch(`${lan}/api/today`, { headers: deviceHeaders });
      expect((await getToday()).status).toBe(200);
      socket = new WebSocket(`${lan.replace(/^http:/, "ws:")}/api/ws?token=${token}`);
      await once(socket, "open");
      const closed = once(socket, "close");
      await toggle(false);
      await closed;
      await expect(getToday()).rejects.toThrow();
      expect((await fetch(`${local()}/api/health`, { headers })).status).toBe(200);
      expect((await toggle(true)).address).toBe(lan);
      await server.close();
      server = undefined;
      server = await startServer(opts);
      expect(await status()).toMatchObject({ enabled: true, address: lan });
      expect((await getToday()).status).toBe(200);
    } finally {
      socket?.close();
      await server?.close();
      qr.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  },
  15_000,
);
