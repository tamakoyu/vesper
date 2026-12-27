// @vitest-environment jsdom
import type { PlanEdit, WeekPlan, WeekTask } from "@vesper/agent";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WeekTable } from "./plan.tsx";

vi.mock("@tanstack/react-router", () => ({
  Link: () => null,
  useNavigate: () => vi.fn(),
  useSearch: () => ({}),
}));

const task = (line: number, text: string, date: string): WeekTask =>
  ({
    line,
    raw: `- [ ] ${text}`,
    text,
    date,
    daily: false,
    done: false,
    subject: "数学",
  }) as WeekTask;
const week = (version: string, tasks: WeekTask[]) =>
  ({
    path: "计划/a.md",
    title: "",
    start: "2030-12-16",
    end: "2030-12-22",
    groups: [],
    rest: [],
    reflection: null,
    tasks,
    version,
  }) as WeekPlan;
const days = ["2030-12-16", "2030-12-17"];
const w = week("v1", [task(1, "甲", "2030-12-16"), task(2, "乙", "2030-12-17")]);
const button = (text: string) =>
  [...document.querySelectorAll("button")].find((b) => b.textContent === text) as HTMLButtonElement;
const box = () => document.querySelector('[aria-label="任务文字"]') as HTMLTextAreaElement;
function type(el: HTMLTextAreaElement, value: string) {
  const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  set?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}
const enter = (el: HTMLElement) =>
  el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));

let root: Root;
const edit = vi.fn<(w: WeekPlan, e: PlanEdit, version?: string) => Promise<WeekPlan | undefined>>();
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  edit.mockReset();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() =>
    root.render(
      <WeekTable weeks={[w]} days={days} done={new Set()} edit={edit} toggle={vi.fn()} />,
    ),
  );
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("回车保存成功到编辑框关掉之间失焦，不会再存一次", async () => {
  let finish = (_: WeekPlan) => {};
  edit.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  act(() => button("甲").click());
  act(() => type(box(), "甲改"));
  act(() => void enter(box()));
  const el = box();
  await act(async () => {
    finish(week("v2", w.tasks));
    // 保存的后续已经跑完，React 还没把编辑框撤下。
    for (let i = 0; i < 5; i++) await Promise.resolve();
    el.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  });
  expect(edit).toHaveBeenCalledTimes(1);
  expect(box()).toBeNull();
});

it("保存完成时焦点已在别处，不抢回来", async () => {
  let finish = (_: WeekPlan) => {};
  edit.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  act(() => button("甲").click());
  act(() => type(box(), "甲改"));
  act(() => void enter(box()));
  const reflection = document.querySelector('[aria-label="完成了什么"]') as HTMLTextAreaElement;
  act(() => reflection.focus());
  await act(async () => finish(week("v2", w.tasks)));
  await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  expect(document.activeElement).toBe(reflection);
});

it("复盘保存途中再次失焦，同一份内容只存一次", async () => {
  edit.mockReturnValue(new Promise(() => {}));
  const reflection = document.querySelector('[aria-label="完成了什么"]') as HTMLTextAreaElement;
  act(() => reflection.focus());
  act(() => type(reflection, "写完一章"));
  act(() => reflection.blur());
  act(() => reflection.focus());
  act(() => reflection.blur());
  expect(edit).toHaveBeenCalledTimes(1);
});
