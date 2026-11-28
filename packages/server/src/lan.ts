import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Socket } from "node:net";
import { hostname, networkInterfaces } from "node:os";
import type { FastifyInstance } from "fastify";

export function lanNetwork() {
  const addresses = Object.values(networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .filter((entry) => entry.family === "IPv4" && !entry.internal)
    .map((entry) => entry.address);
  const name = hostname().toLowerCase().replace(/\.$/, "");
  return { addresses, localName: name.endsWith(".local") ? name : undefined };
}

export function allowedLanHost(host: string | undefined, port: number, network = lanNetwork()) {
  const authority = host?.toLowerCase();
  return (
    network.addresses.some((address) => authority === `${address}:${port}`) ||
    (network.localName !== undefined && authority === `${network.localName}:${port}`)
  );
}

/** 第二个 HTTP 监听入口。通过实际接收请求的监听器标记来源。 */
export class LanListener {
  private server: Server | undefined;
  private readonly requests = new WeakSet<IncomingMessage>();
  private readonly sockets = new Set<Socket>();

  constructor(private readonly app: FastifyInstance) {}

  get port() {
    const address = this.server?.address();
    return address && typeof address === "object" ? address.port : undefined;
  }

  get network() {
    return lanNetwork();
  }

  isRequest(request: IncomingMessage) {
    return this.requests.has(request);
  }

  async listen(port: number) {
    const server = createServer((request, response) => {
      this.requests.add(request);
      this.app.routing(request, response);
    });
    server.on("upgrade", (request, socket, head) => {
      this.requests.add(request);
      this.app.server.emit("upgrade", request, socket, head);
    });
    server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.once("close", () => this.sockets.delete(socket));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "0.0.0.0", () => {
        server.removeListener("error", reject);
        server.on("error", (err) => this.app.log.warn({ err }, "局域网监听出错"));
        this.server = server;
        resolve();
      });
    });
    const boundPort = this.port;
    if (boundPort === undefined) throw new Error("没有取得局域网监听端口");
    return boundPort;
  }

  async close() {
    const server = this.server;
    this.server = undefined;
    if (!server) return;
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
      // closeAllConnections 不会关闭已经升级的 WebSocket。
      for (const socket of this.sockets) socket.destroy();
    });
  }
}
