import type { NoteProgress } from "@vesper/agent";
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
    send: vi.fn(),
    interrupted: undefined,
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

const now = (html: string) => Number(/aria-valuenow="(\d+)"/.exec(html)?.[1]);
const step = (live: Live, id: string, status: "running" | "done") =>
  applyEvent(live, { type: "tool", name: "notes", id, summary: "阶段", status }, null);
const writing = (live: Live, progress: NoteProgress) =>
  applyEvent(live, { type: "note_progress", progress }, null);

it("发起整理即显示进度，逐篇打勾和涨字数，进度不倒退，草稿到达换成预览", () => {
  let live = startNote("r", "s", 1);
  expect(render(live)).toContain("正在读对话");
  live = step(step(live, "notes-read", "done"), "notes-plan", "running");
  expect(render(live)).toContain("正在决定写进哪几篇");
  expect(render(live)).toContain("读对话和笔记规范");
  live = step(step(live, "notes-plan", "done"), "notes-write", "running");

  const chapter = "数学/线代/01-行列式";
  const sheet = "数学/线代/公式速查/01-行列式";
  live = writing(live, {
    files: [
      { path: chapter, status: "running", chars: 0 },
      { path: sheet, status: "todo", chars: 0 },
    ],
    line: "",
  });
  let html = render(live);
  expect(html).toContain("正在想怎么写");
  expect(html).toContain("在想这一篇怎么写");
  let last = now(html);

  for (const chars of [300, 1270]) {
    live = writing(live, {
      files: [
        { path: chapter, status: "running", chars },
        { path: sheet, status: "todo", chars: 0 },
      ],
      line: "两行互换，行列式变号。",
    });
    html = render(live);
    expect(html).toContain("正在写第 1 / 2 篇");
    expect(html).toContain(`${chars.toLocaleString("zh-CN")} 字`);
    expect(html).toContain("np-line");
    expect(now(html)).toBeGreaterThan(last);
    last = now(html);
  }
  live = writing(live, {
    files: [
      { path: chapter, status: "done", chars: 1300 },
      { path: sheet, status: "running", chars: 20 },
    ],
    line: "",
  });
  html = render(live);
  expect(html).toContain("正在写第 2 / 2 篇");
  expect(html).toContain("在想这一篇怎么写");
  expect(html.match(/data-status="done"/g)).toHaveLength(1);
  expect(now(html)).toBeGreaterThan(last);
  last = now(html);

  live = writing(live, {
    files: [
      { path: chapter, status: "running", chars: 0 },
      { path: sheet, status: "done", chars: 400 },
    ],
    line: "",
    retry: true,
  });
  html = render(live);
  expect(html).toContain("正在重写");
  expect(now(html)).toBeGreaterThanOrEqual(last);

  live = step(live, "notes-write", "done");
  expect(render(live)).toContain("正在保存草稿");
  expect(now(render(live))).toBe(100);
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
  expect(preview).not.toContain("progressbar");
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
  expect(html).not.toContain("progressbar");
});
