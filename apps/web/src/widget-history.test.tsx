import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { fixture } from "./arrangement-fixture.ts";
import type { WidgetActions } from "./pages/widgets/types.ts";
import { Widget } from "./pages/widgets/widget.tsx";
import type { WidgetView } from "./session-model.ts";

const mocks = vi.hoisted(() => ({ ipad: false, useQuestion: vi.fn() }));
vi.mock("./api.ts", () => ({
  get isLanClient() {
    return mocks.ipad;
  },
  socket: { on: vi.fn(), onConnection: vi.fn() },
}));
vi.mock("./data.ts", () => ({ useQuestion: mocks.useQuestion }));
vi.mock("./paper-channel.ts", () => ({ useWidgetPaper: () => undefined }));
vi.mock("./rich-text.tsx", () => ({
  RichText: ({ text }: { text: string }) => <p>{text}</p>,
  InlineRich: ({
    text,
    questionId,
    field,
  }: {
    text?: string;
    questionId?: string;
    field?: string;
  }) => (
    <span data-question-id={questionId} data-typo-field={field}>
      {text}
    </span>
  ),
}));

const question: WidgetView = {
  id: "w",
  messageId: "m",
  kind: "choice",
  questionId: "bank-q",
  status: "open",
  eventId: null,
  state: null,
  payload: {
    stem: "出题时题干",
    options: [
      { key: "A", text: "出题时选项 A" },
      { key: "B", text: "出题时选项 B" },
    ],
  },
};

function render(w: WidgetView, settings: Partial<WidgetActions> = {}) {
  const act = {
    canAnswer: true,
    busy: false,
    canExplainWithFigure: true,
    ...settings,
  } as WidgetActions;
  return renderToStaticMarkup(<Widget w={w} act={act} onViewAnswer={vi.fn()} />);
}

beforeEach(() => {
  mocks.ipad = false;
  mocks.useQuestion.mockReset();
  mocks.useQuestion.mockImplementation((id) => ({
    data: id ? { stem: "纠错后的题干", options: [{ key: "A", text: "纠错后的选项" }] } : undefined,
  }));
});

it("未交的题随题库更新，交过的题始终显示题面快照与原来的对错", () => {
  expect(render(question)).toContain("纠错后的选项");
  const answered: WidgetView = {
    ...question,
    status: "answered",
    eventId: "event",
    state: { choice: ["B"], correct: ["A"], result: "wrong" },
  };
  const html = render(answered);
  expect(html).toContain("出题时题干");
  expect(html).toContain('data-question-id="bank-q" data-typo-field="options.B">出题时选项 B');
  expect(html).toContain("✗ 你的答案");
  expect(html).toContain("✓ 正确答案");
  expect(html).not.toContain("纠错后");
  expect(mocks.useQuestion).toHaveBeenLastCalledWith(null);
});

it("已跳过、待判分、旧会话已判分和过期题都沿用快照", () => {
  for (const override of [
    { status: "answered", state: { skipped: true } },
    { status: "open", state: { pending: true } },
    { status: "open", state: { result: "correct" } },
    { status: "expired", state: null },
  ] as const) {
    const html = render({ ...question, ...override }, { canAnswer: false });
    expect(html).toContain('data-question-id="bank-q" data-typo-field="stem">出题时题干');
    expect(html).not.toContain("纠错后");
    expect(mocks.useQuestion).toHaveBeenLastCalledWith(null);
  }
});

it.each([false, true])(
  "两端的单步卡有次要补讲按钮，存档和已回答卡不显示按钮（iPad %s）",
  (ipad) => {
    mocks.ipad = ipad;
    const step = { ...question, payload: { ...question.payload, step: true as const } };
    const html = render(step);
    expect(html).toMatch(/class="btn sec sm"[^>]*>这一步没懂<\/button>/);
    expect(html).toMatch(/class="btn sec sm"[^>]*>画图讲一下<\/button>/);
    expect(render(step, { canExplainWithFigure: false })).not.toContain("画图讲一下");
    expect(render(step, { canAnswer: false })).not.toContain("这一步没懂");
    const answered = render({ ...step, status: "answered", state: { stepAction: "explain" } });
    expect(answered).toContain("<span>这一步没懂</span>");
    expect(answered).not.toContain("这一步没懂</button>");
    expect(answered).not.toContain("画图讲一下");
  },
);

it("学习路线没有测底确认，诊断与旧范围保留原来的确认", () => {
  const scope: WidgetView = {
    ...question,
    kind: "scope",
    questionId: null,
    payload: {
      stem: "就测这些吗？",
      title: "行列式",
      scope: [{ role: "core", name: "定义", leaf: "a", points: [{ id: "a", name: "行列式定义" }] }],
    },
    state: {
      scope: {
        marks: {},
        route: {
          kind: "chapter-study",
          minutes: 120,
          depth: "intro",
          now: ["a"],
          later: [],
          pins: {},
          details: {
            budget: 120,
            totalMinutes: 6,
            queue: ["a"],
            done: [],
            completed: [],
            share: 0,
            sessionsLeft: 0,
            thisMinutes: 6,
            laterMinutes: 0,
            teachingMinutes: 6,
          },
        },
      },
    },
  };
  for (const ipad of [true, false]) {
    mocks.ipad = ipad;
    const learning = render({
      ...scope,
      status: "answered",
      payload: { ...scope.payload, purpose: "learning" },
    });
    expect(learning).toContain("学习路线");
    expect(learning).toContain("行列式定义");
    expect(learning).not.toMatch(/测底|就测这些|已确认|直接问/);
    expect(render(scope)).toContain("就测这些");
    expect(render({ ...scope, payload: { ...scope.payload, purpose: "diagnosis" } })).toContain(
      "就测这些",
    );
  }
});

it("讲完未出题时只显示一个继续选项，不显示自由输入", () => {
  const html = render({
    ...question,
    kind: "confirm",
    questionId: null,
    payload: { stem: "接着学", continueStudy: true, options: [{ key: "A", text: "继续" }] },
  });
  expect(html).toContain("继续");
  expect(html).not.toContain("textarea");
  expect(html.match(/<button/g)).toHaveLength(1);
});

it("无知识点的路线只列用时，连用时也没有就隐藏整张卡", () => {
  const route = (minutes: number) =>
    render({
      ...question,
      kind: "scope",
      questionId: null,
      status: "answered",
      payload: { stem: "学习路线", title: "题目讲解", purpose: "learning", scope: [] },
      state: {
        scope: {
          marks: {},
          route: {
            kind: "topic",
            depth: "solid",
            minutes,
            now: [],
            later: [],
            pins: {},
            details: {
              budget: minutes,
              queue: [],
              completed: [],
              done: [],
              totalMinutes: minutes,
              thisMinutes: minutes,
              laterMinutes: 0,
              teachingMinutes: minutes,
              share: 0,
              sessionsLeft: 0,
            },
          },
        },
      },
    });
  expect(route(25)).toContain("25 分钟");
  expect(route(25)).not.toMatch(/0 个点|0 个知识点|rt-bar/);
  expect(route(147)).toContain("2 小时 25 分");
  expect(route(27)).toContain("27 分钟");
  expect(route(0)).toBe("");
});

it.each([false, true])("插卷中原题保留并禁用，接回后原选项恢复可答（iPad %s）", (ipad) => {
  mocks.ipad = ipad;
  const a = { ...fixture(), confirmed: true };
  const original = { ...question, payload: { ...question.payload, arrangementId: a.id } };
  const option = (current: typeof a) => {
    const html = render(original, {
      arrangement: {
        current,
        busy: false,
        saving: false,
        sessionId: "s",
        progress: null,
        submit: vi.fn(),
        refresh: vi.fn(),
        choose: vi.fn(),
      },
    });
    const first = html.match(/<button [^>]*class="opt"[^>]*>/)?.[0];
    expect(first).toBeTruthy();
    return first;
  };
  expect(
    option({ ...a, paused: { phase: "teach", setup: { version: 2 }, timer: null } }),
  ).toContain('aria-disabled="true"');
  expect(
    option({ ...fixture("paper-review"), id: "paper", confirmed: true, previousId: a.id }),
  ).toContain('aria-disabled="true"');
  expect(option(a)).not.toContain('aria-disabled="true"');
});

it.each([false, true])("解答题小步沿用文字、照片或纸面作答入口（iPad %s）", (ipad) => {
  mocks.ipad = ipad;
  const html = render({ ...question, kind: "essay", payload: { step: true, stem: "写出展开式" } });
  expect(html).toContain("你来一步");
  expect(html).toContain("这一步没懂");
  expect(html).not.toContain("已经会了，下一个");
  if (ipad) {
    expect(html).toContain('capture="environment"');
    expect(html).toContain("拍照");
    expect(html).toContain("选照片");
  } else {
    expect(html).toContain('aria-label="解答"');
    expect(html).toContain("照片");
    expect(html).toContain("提交答案");
  }
});

vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  useNavigate: () => vi.fn(),
}));
it("只在本档收尾的结算卡提供下一步，保留确认和笔记按钮", () => {
  const card: WidgetView = {
    ...question,
    kind: "settle",
    questionId: null,
    payload: { stem: "小结", settle: { items: [], coversUpTo: 1 } },
  };
  const arrangement: NonNullable<WidgetActions["arrangement"]> = {
    current: fixture(),
    progress: null,
    sessionId: "old",
    busy: false,
    saving: false,
    submit: vi.fn(),
    refresh: vi.fn(),
    choose: vi.fn(),
  };
  const show = (w = card) => render(w, { arrangement, organize: vi.fn() });
  expect(show()).not.toContain("接着提高");
  const link = {
    sessionId: "old",
    subject: "数学",
    depth: "intro" as const,
    title: "定积分",
    at: 1,
    pointIds: ["p"],
  };
  arrangement.completed = {
    link: { ...link, next: "solid" },
    settleId: card.id,
    independent: ["求面积"],
    taught: ["分段积分"],
    hint: "利用对称性。",
  };
  const html = show();
  for (const label of [
    "能独立做的",
    "求面积",
    "只讲过，还没单独做对题",
    "分段积分",
    "利用对称性",
    "接着提高 · 扎实",
    "复习查漏",
    "确认结算",
    "整理到笔记",
    "拾星",
  ])
    expect(html).toContain(label);
  expect(show({ ...card, id: "earlier" })).not.toContain("接着提高");
  arrangement.completed.link = { ...link, depth: "advanced" };
  expect(show()).toContain("综合训练");
  expect(show()).not.toContain("接着提高");
});

it.each(["blank", "essay"] as const)("%s 交了没判完：回合在跑才转圈，断了给重新判分", (kind) => {
  const w: WidgetView = {
    ...question,
    kind,
    status: "answered",
    payload: { stem: "题干" },
    state: { text: "三", pending: true },
  };
  expect(render(w, { busy: true, regrade: vi.fn() })).toContain("夕星在判分");
  const stopped = render(w, { regrade: vi.fn() });
  expect(stopped).not.toContain("夕星在判分");
  expect(stopped).toContain("判分中断了，你的答案还在");
  expect(stopped).toMatch(/>重新判分<\/button>/);
  const archived = render(w);
  expect(archived).toContain("这道题没有判分");
  expect(archived).not.toContain("重新判分");
});
