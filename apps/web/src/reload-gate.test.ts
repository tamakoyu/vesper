import { afterEach, expect, it, vi } from "vitest";
import { createReloadGate } from "./reload-gate.ts";

afterEach(() => vi.useRealTimers());

it("检测到新入口且没有草稿时立即刷新", () => {
  const reload = vi.fn();
  createReloadGate(reload).request("/new.js");
  expect(reload).toHaveBeenCalledExactlyOnceWith("/new.js");
});

it("有未发文字、上传或未交纸面笔迹时延迟，最后一项清空后只刷一次", () => {
  vi.useFakeTimers();
  const reload = vi.fn();
  const gate = createReloadGate(reload);
  const clearText = gate.blockWhile(() => true);
  const finishUpload = gate.blockWhile(() => true);
  let ink = true;
  gate.blockWhile(() => ink);
  gate.request("/new.js");
  clearText();
  finishUpload();
  vi.runAllTimers();
  expect(reload).not.toHaveBeenCalled();

  gate.request("/newer.js");
  ink = false;
  gate.changed();
  vi.runAllTimers();
  gate.changed();
  vi.runAllTimers();
  expect(reload).toHaveBeenCalledExactlyOnceWith("/newer.js");
});

it("全屏纸面退出交接草稿时继续延迟，同一版本重新上线后取消待刷新", () => {
  vi.useFakeTimers();
  const reload = vi.fn();
  const gate = createReloadGate(reload);
  const closePaper = gate.blockWhile(() => true);
  gate.request("/new.js");
  closePaper();
  const removeDraft = gate.blockWhile(() => true);
  vi.runAllTimers();
  expect(reload).not.toHaveBeenCalled();
  gate.request(undefined);
  removeDraft();
  vi.runAllTimers();
  expect(reload).not.toHaveBeenCalled();
});
