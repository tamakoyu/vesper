import type { BankIndex, BankQuestionRow } from "@vesper/agent";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { BankPage } from "./pages/bank.tsx";

let current: "review" | "typo";
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useState: (initial: unknown) => {
    if (initial === "browse") return ["todo", vi.fn()];
    if (initial === "review") return [current, vi.fn()];
    return [typeof initial === "function" ? initial() : initial, vi.fn()];
  },
}));
vi.mock("./api.ts", () => ({ isLanClient: false, socket: { on: vi.fn(), onConnection: vi.fn() } }));
vi.mock("./settings-dialog.tsx", () => ({ openSettings: vi.fn() }));
vi.mock("./data.ts", () => ({
  SUBJECTS: [{ id: "数学", label: "数学" }],
  useBank: () => ({ data: bank }),
  useAiFixes: () => ({ data: [] }),
}));

const row: BankQuestionRow = {
  id: "q",
  source: "习题",
  type: "多选",
  paper: null,
  book: null,
  number: null,
  year: null,
  score: null,
  tested: [],
  methods: [],
  patterns: [],
  count: 0,
  last: null,
  lastAt: null,
  mistake: false,
  due: false,
  review: true,
  typo: true,
};
const bank: BankIndex = {
  subject: "数学",
  points: [],
  patterns: [],
  counts: { review: 4, typo: 4 },
  questions: [
    { ...row, id: "q1", source: "真题", paper: "合成真题" },
    { ...row, id: "q2", number: "2", paper: "合成卷名" },
    { ...row, id: "q3" },
    { ...row, id: "q4", book: "合成习题册" },
  ],
};

it.each([
  ["review", "需复核", "复核"],
  ["typo", "笔误", "勘误"],
] as const)("%s 分页恢复原题名拼法", (mode, tab, action) => {
  current = mode;
  const html = renderToStaticMarkup(<BankPage />);
  expect(html).toContain(`aria-pressed="true">${tab} <span`);
  expect(html.match(new RegExp(`<em>${action} ›</em>`, "g"))).toHaveLength(4);
  expect(Array.from(html.matchAll(/<b>(.*?)<\/b>/g), ([, title]) => title)).toEqual([
    "合成真题 第 null 题",
    " 2",
    " ",
    "合成习题册 ",
  ]);
});
