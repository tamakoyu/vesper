import type { PracticeDraft } from "@vesper/server";
import { describe, expect, it } from "vitest";
import {
  acknowledgeEdits,
  mergePracticeDraft,
  type PracticeEdits,
  practiceDraftPatch,
} from "./practice-draft.ts";

const paper = { width: 1000, height: 2400 };
const remote: PracticeDraft = {
  answers: { a: { text: "远端答案" }, b: { choice: "B" }, c: { choice: "C" } },
  ink: { a: [[[20, 600, 0.8]]], b: [[[50, 800, 0.6]]] },
  elapsedSec: 20,
  revision: 8,
  questionUpdatedAt: { a: 6, b: 7, c: 8 },
};

describe("双端练习草稿", () => {
  it("只发送待保存的题，保留清空答案和笔迹的请求", () => {
    const edits: PracticeEdits = {
      answers: { a: { value: {} }, c: { value: { choice: "C" }, revision: 8 } },
      ink: { b: { value: [] } },
    };
    expect(practiceDraftPatch(edits, 22, 20, paper)).toEqual({
      answers: { a: {} },
      ink: { b: [] },
      inkSize: paper,
      elapsedSec: 22,
    });
    expect(practiceDraftPatch({ answers: {}, ink: {} }, 22, 22, paper)).toEqual({});
  });

  it("合入对端的其他答案和笔迹，同时保留当前题未保存的编辑", () => {
    const writing = [[[100, 900, 0.4, 1]]];
    const edits: PracticeEdits = {
      answers: { a: { value: { text: "继续写" } } },
      ink: { a: { value: writing } },
    };
    expect(mergePracticeDraft(remote, edits, 18, paper)).toEqual({
      answers: { a: { text: "继续写" }, b: { choice: "B" }, c: { choice: "C" } },
      ink: { a: writing, b: remote.ink.b },
      elapsedSec: 20,
      inkSize: paper,
    });
  });

  it("保存返回时保留请求期间的更改，也防止较早的读取覆盖刚存好的题", () => {
    const sent: PracticeEdits["answers"] = {
      a: { value: { text: "第一版" } },
      c: { value: { choice: "A" } },
    };
    const answers = acknowledgeEdits({ ...sent, a: { value: { text: "第二版" } } }, sent, 9);
    const edits = { answers, ink: {} };
    expect(practiceDraftPatch(edits, 20, 20, paper)).toEqual({
      answers: { a: { text: "第二版" } },
    });
    expect(mergePracticeDraft(remote, edits, 20, paper).answers.c).toEqual({ choice: "A" });
    const newer = { ...remote, revision: 10 };
    expect(mergePracticeDraft(newer, edits, 20, paper).answers).toEqual({
      a: { text: "第二版" },
      b: { choice: "B" },
      c: { choice: "C" },
    });
  });
});
