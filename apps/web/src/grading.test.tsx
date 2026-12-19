import type { WidgetView } from "@vesper/agent";
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { Grading } from "./pages/widgets/grading.tsx";
import type { WidgetActions } from "./pages/widgets/types.ts";
import { Rejudge } from "./pages/widgets/verdict.tsx";

vi.mock("./rich-text.tsx", () => ({
  InlineRich: ({ text }: { text: string }) => <span>{text}</span>,
}));
vi.mock("./pages/question-card.tsx", () => ({ ViewAnswerButton: vi.fn() }));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useState: (v: unknown) => [v, vi.fn()],
  useRef: (v: unknown) => ({ current: v }),
  useEffect: vi.fn(),
}));
function table(arranged = true) {
  const w: WidgetView = {
    id: "g",
    messageId: "m",
    questionId: null,
    eventId: null,
    status: "open",
    kind: "grading",
    payload: {
      stem: "小测",
      rows: ["1", "2", "3"].map((no) => ({
        no,
        point: "对称性",
        answer: "很长的答案 $x^2$",
        correct: "2",
        note: "漏负号",
        maxScore: 5,
        questionId: no,
      })),
    },
    state: {
      rows: [
        { result: "correct", score: 5, eventId: "1" },
        { result: "partial", score: null, eventId: "2" },
        { result: "wrong", score: 0, eventId: "3" },
      ],
      ...(arranged ? { gradingSummary: { known: 5, total: 15, unknown: 1, causes: {} } } : {}),
    },
  };
  const choose = vi.fn();
  const answer = vi.fn();
  const act = {
    canAnswer: true,
    answer,
    ...(arranged ? { arrangement: { current: { gradingId: "g" }, choose } } : {}),
  } as unknown as WidgetActions;
  return { w, act, choose, answer, render: () => Grading({ w, act }) };
}
type Props = {
  children?: ReactNode;
  onClick?: () => void;
  onSubmit?: (e: { preventDefault: () => void }) => void;
  ref?: { current: unknown };
};
function nodes(tree: ReactNode): ReactElement<Props>[] {
  return Children.toArray(tree).flatMap((n) => {
    if (!isValidElement<Props>(n)) return [];
    if (typeof n.type === "function") return nodes((n.type as (p: Props) => ReactNode)(n.props));
    return [n, ...nodes(n.props.children)];
  });
}
function click(tree: ReactNode, label: string) {
  const button = nodes(tree).find(
    (n) => n.type === "button" && renderToStaticMarkup(n.props.children) === label,
  );
  if (!button) throw new Error(label);
  button.props.onClick?.();
}
it("用摘要展示未知分，讲这道与从此题讲起只选题", () => {
  const ui = table();
  const tree = ui.render();
  const html = renderToStaticMarkup(tree);
  expect(html).toContain("5 分");
  expect(html).toContain("已确定得分 + 1 题未定");
  expect(html).not.toContain("5 / 15");
  expect(html).toContain("你的答案");
  expect(html).toContain("很长的答案");
  click(tree, "讲这道");
  click(tree, "从第 2 题讲起");
  expect(ui.choose.mock.calls).toEqual([[["2"]], [["2", "3"]]]);
  expect(ui.answer).not.toHaveBeenCalled();
});
it("旧会话保留原汇总、纠正行和直接讲题", () => {
  const ui = table(false);
  const tree = ui.render();
  expect(renderToStaticMarkup(tree)).toContain("5 / 15");
  click(tree, "讲这道");
  expect(ui.answer).toHaveBeenCalledWith(ui.w, { choice: ["2"] });
  const old = Rejudge({ current: "partial", onPick: vi.fn(), onClose: vi.fn() });
  expect(renderToStaticMarkup(old)).not.toContain("补分");
});
it("原纠正行补半分或保留未知，回车提交", () => {
  const onPick = vi.fn();
  const onClose = vi.fn();
  const tree = Rejudge({ current: "partial", points: { score: null, max: 5 }, onPick, onClose });
  const elements = nodes(tree);
  const field = elements.find((n) => n.type === "input")?.props.ref;
  if (!field) throw new Error("缺少得分输入框");
  field.current = { valueAsNumber: 2.5 };
  elements.find((n) => n.type === "form")?.props.onSubmit?.({ preventDefault: vi.fn() });
  expect(onPick).toHaveBeenCalledWith("partial", 2.5);
  click(Rejudge({ current: "wrong", points: { score: 0, max: 5 }, onPick, onClose }), "部分对");
  expect(onPick).toHaveBeenCalledWith("partial");
  expect(onClose).toHaveBeenCalledTimes(2);
});
