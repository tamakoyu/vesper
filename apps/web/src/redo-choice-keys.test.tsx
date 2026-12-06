import type { ReactElement, RefCallback } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { RedoChoiceKeys } from "./pages/mistakes.tsx";
import { selectedQuestion } from "./question-selection.ts";

vi.mock("./api.ts", () => ({ isLanClient: false, socket: { on: vi.fn(), onConnection: vi.fn() } }));
vi.mock("./settings-dialog.tsx", () => ({ openSettings: vi.fn() }));

it("多选答案逐项显示，选择单枚或跨两枚都定位到完整原文", () => {
  const baseline = " ab ";
  const tree = RedoChoiceKeys({ correct: "AB", answer: baseline, questionId: "q" });
  expect(renderToStaticMarkup(tree)).toContain(
    '<span data-from="1" data-to="2">A</span><span data-from="2" data-to="3">B</span>',
  );

  const props = tree.props as {
    children: ReactElement<{ "data-from": number; "data-to": number }>[];
    ref: RefCallback<HTMLDivElement>;
    "data-question-id": string;
    "data-typo-field": string;
  };
  const pieces = props.children.map(({ props }) => ({
    dataset: { from: props["data-from"], to: props["data-to"] },
    firstChild: {},
    hasAttribute: () => false,
  }));
  const host = {
    nodeType: 1,
    dataset: { questionId: props["data-question-id"], typoField: props["data-typo-field"] },
    closest: (selector: string) => (selector === "[data-typo-field]" ? host : null),
    querySelectorAll: () => pieces,
  } as unknown as HTMLDivElement;
  const release = props.ref(host);
  function select(first: number, last: number) {
    const range = {
      collapsed: false,
      commonAncestorContainer: host,
      startContainer: pieces[first]?.firstChild,
      startOffset: 0,
      endContainer: pieces[last]?.firstChild,
      endOffset: 1,
      intersectsNode: (piece: (typeof pieces)[number]) =>
        pieces.slice(first, last + 1).includes(piece),
    };
    return selectedQuestion(range as unknown as Range)?.input;
  }

  expect(select(1, 1)).toEqual({ field: "answer", baseline, start: 2, end: 3, selected: "b" });
  expect(select(0, 1)).toEqual({ field: "answer", baseline, start: 1, end: 3, selected: "ab" });
  release?.();
  expect(select(0, 1)).toBeUndefined();
});

it.each([
  { answer: "AB", questionId: null },
  { answer: "答案：AB", questionId: "q" },
])("没有对应原答案的汇总字母照常逐项显示", (props) => {
  expect(renderToStaticMarkup(<RedoChoiceKeys correct="AB" {...props} />)).toBe(
    '<div class="redo-keys"><span>A</span><span>B</span></div>',
  );
});
