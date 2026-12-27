import type { PaperJob, ServerMessage } from "@vesper/server";
import { afterEach, expect, it, vi } from "vitest";
import { lanReload } from "./api.ts";
import {
  getWidgetPaper,
  recoveredPaperDraft,
  refreshPaper,
  rememberPaperInk,
} from "./paper-channel.ts";

const mock = vi.hoisted(() => ({
  api: vi.fn(),
  reload: vi.fn(),
  listeners: [] as ((message: ServerMessage) => void)[],
}));

vi.mock("./api.ts", async () => {
  const { createReloadGate } = await import("./reload-gate.ts");
  return {
    api: mock.api,
    isLanClient: true,
    lanReload: createReloadGate(mock.reload),
    socket: {
      on(listener: (message: ServerMessage) => void) {
        mock.listeners.push(listener);
      },
      onConnection: vi.fn(),
    },
  };
});

afterEach(() => vi.useRealTimers());

it("重连后纸面任务丢失时，本地最新笔迹留在题卡，交掉才刷新", async () => {
  vi.useFakeTimers();
  const job: PaperJob = {
    id: "paper",
    widgetId: "w",
    sessionId: "s",
    kind: "blank",
    stem: "合成题",
    ink: { width: 1000, height: 2400, strokes: [], redStrokes: [] },
    choice: [],
    options: [],
    figures: [],
    source: "合成会话",
    revision: 0,
  };
  const unsaved = { strokes: [[[10, 20, 0.5]]], redStrokes: [] };
  mock.api.mockResolvedValueOnce(job).mockResolvedValueOnce(null);
  await refreshPaper();
  rememberPaperInk(job.id, unsaved.strokes, []);
  await refreshPaper();

  expect(getWidgetPaper("w")).toMatchObject({ active: false, job: { ink: unsaved } });
  expect(recoveredPaperDraft("w")?.ink.strokes).toEqual(unsaved.strokes);
  lanReload.request("/new.js");
  expect(mock.reload).not.toHaveBeenCalled();

  const submitted: ServerMessage = {
    type: "session.event",
    requestId: "answer",
    event: {
      type: "widget",
      widget: {
        id: "w",
        kind: "blank",
        status: "answered",
        messageId: "m",
        questionId: null,
        eventId: null,
        payload: { stem: "合成题" },
        state: { text: "答案" },
      },
    },
  };
  for (const receive of mock.listeners) receive(submitted);
  vi.runAllTimers();
  expect(getWidgetPaper("w")).toBeUndefined();
  expect(mock.reload).toHaveBeenCalledExactlyOnceWith("/new.js");
});
