import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.resetModules();
});

it.each(["localhost", "192.168.1.2"])("%s 初次订阅和断线重连都声明安排能力", async (hostname) => {
  vi.useFakeTimers();
  const connections: Transport[] = [];
  class Transport {
    static OPEN = 1;
    static CLOSED = 3;
    readyState = 0;
    sent: unknown[] = [];
    onopen!: () => void;
    onclose!: (event: { code: number }) => void;
    onmessage!: (event: { data: string }) => void;
    constructor() {
      connections.push(this);
    }
    hello() {
      this.readyState = Transport.OPEN;
      this.onopen();
      this.onmessage({ data: JSON.stringify({ type: "hello", clientId: "browser" }) });
    }
    send(data: string) {
      this.sent.push(JSON.parse(data));
    }
  }
  vi.stubGlobal("location", { hostname, host: hostname, protocol: "http:", hash: "" });
  vi.stubGlobal("window", {});
  vi.stubGlobal("document", { hidden: false, querySelector: () => null });
  vi.stubGlobal("WebSocket", Transport);
  vi.stubGlobal("fetch", async () => Response.json({}));
  const { socket, watchSession } = await import("./api.ts");
  socket.start();
  const first = connections[0];
  if (!first) throw new Error("未连接");
  first.hello();
  const unwatch = watchSession("s");
  const expected = [
    {
      type: "session.watch",
      sessionId: "s",
      watching: true,
      supportsArrangement: true,
      visible: true,
    },
  ];
  expect(first.sent).toEqual(expected);
  first.readyState = Transport.CLOSED;
  first.onclose({ code: 1006 });
  expect(socket.isConnected()).toBe(false);
  socket.reconnect();
  const second = connections[1];
  if (!second) throw new Error("未重连");
  second.hello();
  expect(second.sent).toEqual(expected);
  vi.advanceTimersByTime(5000);
  expect(connections).toHaveLength(2);
  unwatch();
  expect(second.sent.at(-1)).toMatchObject({ watching: false });
});
