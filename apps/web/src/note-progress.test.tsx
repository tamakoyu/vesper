import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { Conversation } from "./conversation.ts";
import { Thread } from "./pages/timeline.tsx";
import { applyEvent, type Live, startNote } from "./session-model.ts";

vi.mock("./api.ts", () => ({ isLanClient: false, socket: { on: vi.fn(), onConnection: vi.fn() } }));
vi.mock("./settings-dialog.tsx", () => ({ openSettings: vi.fn() }));

function render(live: Live) {
  const conv = {
    readOnly: false,
    command: vi.fn(),
    retry: vi.fn(),
    dismissNoteError: vi.fn(),
    live,
    phase: "settle",
    history: [],
    widgets: new Map(Object.entries(live.widgets)),
    act: { canAnswer: false } as Conversation["act"],
    busy: !live.done && !live.error,
  } satisfies ComponentProps<typeof Thread>["conv"];
  return renderToStaticMarkup(<Thread conv={conv} extras={{ onViewAnswer: vi.fn() }} />);
}

it("发起整理即显示进度，按服务端阶段前进，草稿到达换成预览", () => {
  let live = startNote("r", "s", 1);
  expect(render(live)).toContain("<progress");
  expect(render(live)).toContain("准备整理笔记");
  for (const [id, label, completed] of [
    ["notes-read", "读取对话和笔记规范", 0],
    ["notes-plan", "规划要更新哪些笔记", 1],
    ["notes-write", "写笔记 · 2 篇", 2],
    ["notes-write", "补写漏掉的 1 篇", 2],
  ] as const) {
    live = applyEvent(
      live,
      { type: "tool", name: "notes", id, summary: label, status: "running" },
      null,
    );
    const html = render(live);
    expect(html).toContain(label);
    expect(html).toContain(`value="${completed}"`);
  }
  live = applyEvent(
    live,
    { type: "tool", name: "notes", id: "notes-write", summary: "写好了", status: "done" },
    null,
  );
  expect(render(live)).toContain("保存草稿");
  expect(render(live)).toContain('max="4" value="3"');
  live = applyEvent(
    live,
    {
      type: "widget",
      widget: {
        id: "n",
        messageId: "m",
        kind: "note",
        status: "open",
        eventId: null,
        questionId: null,
        state: null,
        payload: {
          stem: "合成会话",
          notes: [
            {
              path: "数学/合成.md",
              kind: "章节",
              reason: "整理例题",
              action: "create",
              originalHash: null,
              content: "草稿正文",
              warn: "",
            },
          ],
        },
      },
    },
    null,
  );
  const preview = render(live);
  expect(preview).toContain("数学/合成");
  expect(preview).toContain("写入笔记库");
  expect(preview).not.toContain("<progress");
});

it("整理失败显示错误、重试和关闭，结束进度显示", () => {
  const live = applyEvent(
    startNote("r", "s", 0),
    { type: "error", message: "没有设置笔记库" },
    null,
  );
  const html = render(live);
  expect(html).toContain('role="alert"');
  for (const text of ["没有设置笔记库", "重试", "关闭"]) expect(html).toContain(text);
  expect(html).not.toContain("<progress");
});
